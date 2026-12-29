//! First-run import. The old WebView owns its IndexedDB files. Open a separate
//! local page in that profile and pass back only the normalized configuration.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{State, WebviewWindow};

use crate::protocol::{CommandError, CommandResult};

const READ: &str = "import_legacy_profile";
const COMPLETE: &str = "complete_legacy_import";

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Profile {
    configuration: Value,
    cloud_backup: Option<Value>,
    expanded_groups: Option<String>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImportResult {
    profile: Option<Profile>,
    credential_failures: usize,
    credentials_skipped: bool,
}

#[cfg(any(windows, target_os = "linux"))]
pub(crate) use desktop::ImportState;

#[cfg(not(any(windows, target_os = "linux")))]
#[derive(Default)]
pub(crate) struct ImportState;

#[tauri::command]
pub(crate) async fn import_legacy_profile(
    window: WebviewWindow,
    state: State<'_, ImportState>,
) -> CommandResult<ImportResult> {
    if !matches!(window.label(), "main" | "settings") {
        return Err(CommandError::from_message(READ, "窗口没有迁移权限"));
    }
    #[cfg(any(windows, target_os = "linux"))]
    if !cfg!(debug_assertions) {
        return desktop::import(&window, &state).await;
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    let _ = state;
    Ok(ImportResult::default())
}

#[tauri::command]
pub(crate) fn complete_legacy_import(
    window: WebviewWindow,
    state: State<'_, ImportState>,
    profile: Option<Profile>,
    failed: bool,
) -> CommandResult<()> {
    #[cfg(any(windows, target_os = "linux"))]
    return state.complete(window.label(), profile, failed);

    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = (window, state, profile, failed);
        Err(CommandError::from_message(COMPLETE, "当前平台不支持迁移"))
    }
}

#[cfg(any(windows, target_os = "linux"))]
mod desktop {
    use super::*;
    use std::{path::Path, sync::Mutex, time::Duration};
    use tauri::{webview::NewWindowResponse, Manager, WebviewUrl, WebviewWindowBuilder};
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
    use tokio::sync::oneshot;

    const READER: &str = "legacy-import";
    use crate::legacy_storage::profile;
    const READ_ERROR: &str = "无法读取旧版客户端配置，请退出旧版后重试";

    type Response = CommandResult<Option<Profile>>;

    #[derive(Default)]
    pub(crate) struct ImportState {
        // Keep the request exclusive through reader teardown and the native
        // consent dialog, even after complete() has taken the reply sender.
        running: tokio::sync::Mutex<()>,
        pending: Mutex<Option<oneshot::Sender<Response>>>,
    }

    impl ImportState {
        fn begin(&self) -> CommandResult<oneshot::Receiver<Response>> {
            let mut pending = self.pending.lock().map_err(|_| error(READ_ERROR))?;
            if pending.is_some() {
                return Err(error("已有迁移正在进行"));
            }
            let (tx, rx) = oneshot::channel();
            *pending = Some(tx);
            Ok(rx)
        }

        pub(super) fn complete(
            &self,
            label: &str,
            profile: Option<Profile>,
            failed: bool,
        ) -> CommandResult<()> {
            if label != READER {
                return Err(CommandError::from_message(COMPLETE, "窗口没有迁移权限"));
            }
            let expired = || CommandError::from_message(COMPLETE, "迁移请求已结束");
            let sender = self
                .pending
                .lock()
                .map_err(|_| expired())?
                .take()
                .ok_or_else(expired)?;
            let result = if failed {
                Err(error(READ_ERROR))
            } else {
                Ok(profile)
            };
            sender.send(result).map_err(|_| expired())
        }
    }

    fn error(message: &str) -> CommandError {
        CommandError::from_message(READ, message)
    }

    // A custom NSIS install path is not the WebView2 data directory. The
    // latter survives moving or uninstalling the executable.
    #[cfg(windows)]
    fn installed(local_data: &Path) -> bool {
        use crate::legacy_storage::installation::{BINARY, DEFAULT_PATH, REGISTRY_KEYS};
        use winreg::{
            enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE},
            RegKey,
        };
        for hive in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
            let root = RegKey::predef(hive);
            for (key, value) in REGISTRY_KEYS {
                if let Ok(location) = root
                    .open_subkey(key)
                    .and_then(|key| key.get_value::<String, _>(value))
                {
                    let location = location.trim_matches('"');
                    let directory = Path::new(location);
                    if directory.is_absolute() && directory.join(BINARY).is_file() {
                        return true;
                    }
                }
            }
        }
        local_data.join(DEFAULT_PATH).is_file()
            || std::env::var_os("ProgramFiles")
                .is_some_and(|dir| Path::new(&dir).join(DEFAULT_PATH).is_file())
    }

    fn profile_exists(root: &Path) -> CommandResult<bool> {
        let metadata = match root.symlink_metadata() {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(_) => return Err(error(READ_ERROR)),
        };
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if metadata.file_attributes() & 0x400 != 0 {
                return Err(error(READ_ERROR));
            }
        }
        Ok(metadata.is_dir() && !metadata.is_symlink())
    }

    async fn read_profile(window: &WebviewWindow, root: &Path, state: &ImportState) -> Response {
        let receiver = state.begin()?;
        let reader = WebviewWindowBuilder::new(
            window.app_handle(),
            READER,
            WebviewUrl::App("index.html#view=legacy-import".into()),
        )
        .data_directory(root.to_owned())
        .visible(false)
        .focused(false)
        .skip_taskbar(true)
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_navigation(|url| {
            matches!(
                (url.scheme(), url.host_str()),
                ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost"))
            )
        })
        .build();

        let result = match reader {
            Ok(reader) => {
                let response = tokio::time::timeout(Duration::from_secs(15), receiver).await;
                let _ = reader.destroy();
                match response {
                    Ok(Ok(result)) => result,
                    _ => Err(error(READ_ERROR)),
                }
            }
            Err(_) => Err(error(READ_ERROR)),
        };
        state.pending.lock().map_err(|_| error(READ_ERROR))?.take();
        result
    }

    pub(super) async fn import(
        window: &WebviewWindow,
        state: &ImportState,
    ) -> CommandResult<ImportResult> {
        let _request = state
            .running
            .try_lock()
            .map_err(|_| error("已有迁移正在进行"))?;
        let local_data = window
            .path()
            .local_data_dir()
            .map_err(|_| error(READ_ERROR))?;
        let root = local_data.join(profile::ID);
        #[cfg(windows)]
        let found_installation = installed(&local_data);
        if !profile_exists(&root)? {
            return Ok(ImportResult::default());
        }

        let Some(profile) = read_profile(window, &root, state).await? else {
            return Ok(ImportResult::default());
        };

        let mut result = ImportResult::default();
        if crate::legacy_ssh::has_authentication(&profile.configuration) {
            let main = window
                .get_webview_window("main")
                .ok_or_else(|| error(READ_ERROR))?;
            #[cfg(windows)]
            let source = if found_installation {
                "检测到已安装的旧版客户端"
            } else {
                "检测到旧版客户端保留的本地配置"
            };
            #[cfg(not(windows))]
            let source = "检测到旧版客户端的本地配置";
            let (answer, response) = oneshot::channel();
            window.dialog()
                .message(format!("{source}。将导入主机、连接记录和设置。\n\n是否同时复制这些连接使用的 SSH 密码、私钥口令、托管私钥及代理密码？资料仅在本机复制，保留原版数据和 FXShell 已有凭据。"))
                .title("将旧版配置迁移到 FXShell")
                .parent(&main)
                .buttons(MessageDialogButtons::OkCancelCustom("同时复制认证资料".into(), "仅导入配置".into()))
                .show(move |yes| { let _ = answer.send(yes); });
            if response.await.unwrap_or(false) {
                return tauri::async_runtime::spawn_blocking(move || {
                    let credential_failures =
                        crate::legacy_ssh::migrate(&root, &profile.configuration);
                    ImportResult {
                        profile: Some(profile),
                        credential_failures,
                        credentials_skipped: false,
                    }
                })
                .await
                .map_err(|_| error("本机 SSH 认证资料迁移失败"));
            }
            result.credentials_skipped = true;
        }
        result.profile = Some(profile);
        Ok(result)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn only_the_reader_can_complete_a_pending_import_once() {
            let state = ImportState::default();
            assert!(state.complete(READER, None, false).is_err());
            let mut reply = state.begin().unwrap();
            assert!(state.begin().is_err());
            assert!(state.complete("main", None, false).is_err());
            state.complete(READER, None, false).unwrap();
            assert!(reply.try_recv().unwrap().unwrap().is_none());
            assert!(state.complete(READER, None, false).is_err());
        }

        #[test]
        fn blocked_source_is_distinct_from_a_missing_profile() {
            let state = ImportState::default();
            let mut reply = state.begin().unwrap();
            state.complete(READER, None, true).unwrap();
            assert!(reply.try_recv().unwrap().is_err());
            assert!(
                !profile_exists(&std::env::temp_dir().join("fxshell-test-no-such-profile"))
                    .unwrap()
            );
        }
    }
}
