use super::*;

struct DirectoryConnection {
    session: Session,
    sftp: Sftp,
    identity_cache: RemoteIdentityCache,
}

impl DirectoryConnection {
    fn open(auth: &SshAuthConfig, cancelled: &AtomicBool) -> Result<(Self, String), String> {
        let (session, fingerprint) = connect_authenticated_session(auth, cancelled)?;
        let sftp = session
            .sftp()
            .map_err(|error| format!("无法建立 SFTP 会话：{error}"))?;
        Ok((
            Self {
                session,
                sftp,
                identity_cache: RemoteIdentityCache::default(),
            },
            fingerprint,
        ))
    }

    fn is_healthy(&self) -> bool {
        // A server may expire just the SFTP channel while SSH keepalives still succeed.
        probe_sftp_channel(&self.session, &self.sftp)
    }

    fn execute(&mut self, command: SftpCommand) {
        let Self {
            session,
            sftp,
            identity_cache,
        } = self;
        match command {
            SftpCommand::List { path, reply } => {
                let _ = reply.send(list_directory(session, sftp, &path, identity_cache));
            }
            SftpCommand::CreateDirectory { path, reply } => {
                let result = normalize_remote_operation_path(&path).and_then(|path| {
                    if path == "/" {
                        return Err("禁止将远程根目录作为新建目录".to_string());
                    }
                    sftp.mkdir(Path::new(&path), 0o755)
                        .map_err(|error| format!("新建远程目录失败：{error}"))
                });
                let _ = reply.send(result);
            }
            SftpCommand::EnsureUploadDirectories {
                base_path,
                relative_paths,
                reply,
            } => {
                let _ = reply.send(ensure_upload_directories(sftp, &base_path, &relative_paths));
            }
            SftpCommand::CreateFile { path, reply } => {
                let _ = reply.send(create_empty_file(sftp, &path));
            }
            SftpCommand::Rename {
                source_path,
                target_path,
                overwrite,
                reply,
            } => {
                let _ = reply.send(move_remote_entry(
                    sftp,
                    &source_path,
                    &target_path,
                    overwrite,
                ));
            }
            SftpCommand::Copy {
                source_path,
                target_path,
                overwrite,
                reply,
            } => {
                let _ = reply.send(copy_remote_entry(
                    sftp,
                    &source_path,
                    &target_path,
                    overwrite,
                ));
            }
            SftpCommand::Delete { path, reply } => {
                let result = sftp
                    .lstat(Path::new(&path))
                    .map_err(|error| format!("无法读取远程项目信息：{error}"))
                    .and_then(|stat| {
                        if stat.is_dir() {
                            sftp.rmdir(Path::new(&path))
                                .map_err(|error| format!("删除远程目录失败：{error}"))
                        } else {
                            sftp.unlink(Path::new(&path))
                                .map_err(|error| format!("删除远程文件失败：{error}"))
                        }
                    });
                let _ = reply.send(result);
            }
            SftpCommand::FastDelete { paths, reply } => {
                let _ = reply.send(fast_delete(session, &paths));
            }
            SftpCommand::SetPermissions {
                path,
                permissions,
                reply,
            } => {
                let _ = reply.send(set_permissions(sftp, &path, permissions));
            }
            SftpCommand::SetOwner {
                path,
                owner,
                group,
                reply,
            } => {
                let _ = reply.send(set_owner(
                    session,
                    sftp,
                    &path,
                    owner.as_deref(),
                    group.as_deref(),
                    identity_cache,
                ));
            }
            SftpCommand::ReadTextFile { path, reply } => {
                let _ = reply.send(read_remote_text_file(sftp, &path));
            }
            SftpCommand::WriteTextFile {
                path,
                content,
                original_content,
                overwrite,
                reply,
            } => {
                let _ = reply.send(write_remote_text_file(
                    sftp,
                    &path,
                    content,
                    &original_content,
                    overwrite,
                ));
            }
            SftpCommand::ApplyAiFileOperation { request, reply } => {
                let _ = reply.send(apply_ai_sftp_file_operation(sftp, request));
            }
        }
    }
}

impl Drop for DirectoryConnection {
    fn drop(&mut self) {
        // Do not wait for the full SSH connection timeout on a dead socket.
        self.session.set_timeout(CONNECTION_SHUTDOWN_TIMEOUT_MS);
        let _ = self.sftp.shutdown();
    }
}

impl SftpCommand {
    fn fail(self, error: String) {
        match self {
            Self::List { reply, .. } => {
                let _ = reply.send(Err(error));
            }
            Self::ReadTextFile { reply, .. } | Self::WriteTextFile { reply, .. } => {
                let _ = reply.send(Err(error));
            }
            Self::ApplyAiFileOperation { reply, .. } => {
                let _ = reply.send(Err(error));
            }
            Self::CreateDirectory { reply, .. }
            | Self::EnsureUploadDirectories { reply, .. }
            | Self::CreateFile { reply, .. }
            | Self::Rename { reply, .. }
            | Self::Copy { reply, .. }
            | Self::Delete { reply, .. }
            | Self::FastDelete { reply, .. }
            | Self::SetPermissions { reply, .. }
            | Self::SetOwner { reply, .. } => {
                let _ = reply.send(Err(error));
            }
        }
    }
}

// Keep an idle channel alive, but never retry authentication in the background.
// Reconnect only before dispatch. A write that has reached the server must not be replayed.
pub(super) fn run_session<C>(
    receiver: Receiver<SftpCommand>,
    initial: C,
    cancelled: &AtomicBool,
    keep_alive: Option<Duration>,
    is_healthy: impl Fn(&C) -> bool,
    reopen: impl Fn() -> Result<C, String>,
    execute: impl Fn(&mut C, SftpCommand),
) {
    let mut connection = Some(initial);
    while !cancelled.load(Ordering::Acquire) {
        let idle_since = Instant::now();
        let command = match keep_alive.filter(|_| connection.is_some()) {
            Some(interval) => match receiver.recv_timeout(interval) {
                Ok(command) => command,
                Err(RecvTimeoutError::Timeout) => {
                    if !connection.as_ref().is_some_and(&is_healthy) {
                        connection = None;
                    }
                    continue;
                }
                Err(RecvTimeoutError::Disconnected) => break,
            },
            None => match receiver.recv() {
                Ok(command) => command,
                Err(_) => break,
            },
        };
        if cancelled.load(Ordering::Acquire) {
            break;
        }
        if idle_since.elapsed() > CONNECTION_HEALTH_GRACE
            && !connection.as_ref().is_some_and(&is_healthy)
        {
            connection = None;
        }
        if cancelled.load(Ordering::Acquire) {
            break;
        }
        let active = match &mut connection {
            Some(active) => active,
            None => match reopen() {
                Ok(active) => connection.insert(active),
                Err(error) => {
                    command.fail(format!("SFTP 重连失败：{error}"));
                    continue;
                }
            },
        };
        if cancelled.load(Ordering::Acquire) {
            break;
        }
        execute(active, command);
    }
}

pub(super) fn connect_session(
    manager: SftpSessionManager,
    request: SftpConnectRequest,
    cancelled: Arc<AtomicBool>,
) -> Result<SftpConnectResult, String> {
    let mut auth = SshAuthConfig {
        host_id: request.host_id,
        address: request.address,
        port: request.port,
        username: request.username,
        auth_method: request.auth_method,
        private_key_path: request.private_key_path,
        connect_timeout_seconds: request.connect_timeout_seconds,
        keep_alive_interval_seconds: request.keep_alive_interval_seconds,
        expected_fingerprint: request.expected_fingerprint,
        proxy: request.proxy,
        jump_host: request.jump_host,
    };

    let (connection, fingerprint) = DirectoryConnection::open(&auth, &cancelled)?;
    let home_dir = connection
        .sftp
        .realpath(Path::new("."))
        .map_err(|error| format!("无法读取远程主目录：{error}"))?;
    if cancelled.load(Ordering::Acquire) {
        return Err("SFTP 连接已取消".to_string());
    }

    auth.expected_fingerprint = Some(fingerprint.clone());
    let keep_alive = (auth.keep_alive_interval_seconds > 0)
        .then(|| Duration::from_secs(u64::from(auth.keep_alive_interval_seconds.clamp(5, 300))));
    let (sender, receiver) = mpsc::channel();
    let worker_cancelled = cancelled.clone();
    let worker_auth = auth.clone();
    thread::Builder::new()
        .name(format!("sftp-{}", request.session_id))
        .spawn(move || {
            run_session(
                receiver,
                connection,
                &worker_cancelled,
                keep_alive,
                DirectoryConnection::is_healthy,
                || {
                    DirectoryConnection::open(&worker_auth, &worker_cancelled)
                        .map(|(active, _)| active)
                },
                DirectoryConnection::execute,
            )
        })
        .map_err(|error| format!("无法启动 SFTP 会话线程：{error}"))?;
    manager.activate(&request.session_id, &cancelled, sender, auth)?;

    Ok(SftpConnectResult {
        fingerprint,
        home_dir: remote_path_text(&home_dir),
    })
}
