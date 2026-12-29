use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::OnceLock,
    time::{SystemTime, UNIX_EPOCH},
};

use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::protocol::{CommandError, CommandResult};

const MANAGED_KEY_PREFIX: &str = "managed://";
const MAX_PRIVATE_KEY_BYTES: usize = 64 * 1024;
const MANAGED_KEY_DIRECTORY: &str = "ssh-keys";

static MANAGED_KEY_ROOT: OnceLock<PathBuf> = OnceLock::new();

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManagedSshKeyImportResult {
    reference: String,
    key_type: String,
}

pub(crate) fn initialize(app: &AppHandle) -> Result<(), String> {
    let root = app
        .path()
        .app_local_data_dir()
        .map_err(|error| format!("无法定位应用数据目录：{error}"))?
        .join(MANAGED_KEY_DIRECTORY);

    if let Some(existing) = MANAGED_KEY_ROOT.get() {
        if existing != &root {
            return Err("托管密钥目录已经初始化为其他路径".to_string());
        }
        return Ok(());
    }
    MANAGED_KEY_ROOT
        .set(root)
        .map_err(|_| "无法初始化托管密钥目录".to_string())
}

#[tauri::command]
pub(crate) fn managed_ssh_key_import(
    key_id: String,
    private_key: String,
) -> CommandResult<ManagedSshKeyImportResult> {
    let root = managed_key_root()
        .map_err(|error| CommandError::from_message("managed_ssh_key_import", error))?;
    import_private_key(root, &key_id, &private_key)
        .map(|key_type| ManagedSshKeyImportResult {
            reference: format!("{MANAGED_KEY_PREFIX}{key_id}"),
            key_type,
        })
        .map_err(|error| CommandError::from_message("managed_ssh_key_import", error))
}

#[tauri::command]
pub(crate) fn managed_ssh_key_delete(key_id: String) -> CommandResult<()> {
    let root = managed_key_root()
        .map_err(|error| CommandError::from_message("managed_ssh_key_delete", error))?;
    delete_private_key(root, &key_id)
        .map_err(|error| CommandError::from_message("managed_ssh_key_delete", error))
}

pub(crate) fn resolve_reference(reference: &str) -> Result<Option<PathBuf>, String> {
    let Some(key_id) = reference.strip_prefix(MANAGED_KEY_PREFIX) else {
        return Ok(None);
    };
    validate_key_id(key_id)?;
    Ok(Some(key_path(managed_key_root()?, key_id)))
}

fn managed_key_root() -> Result<&'static Path, String> {
    MANAGED_KEY_ROOT
        .get()
        .map(PathBuf::as_path)
        .ok_or_else(|| "托管密钥目录尚未初始化".to_string())
}

pub(crate) fn validate_key_id(key_id: &str) -> Result<(), String> {
    if key_id.is_empty()
        || key_id.len() > 160
        || !key_id
            .bytes()
            .all(|value| value.is_ascii_alphanumeric() || value == b'-' || value == b'_')
    {
        return Err("托管密钥标识无效".to_string());
    }
    Ok(())
}

fn key_path(root: &Path, key_id: &str) -> PathBuf {
    root.join(format!("{key_id}.key"))
}

#[cfg(any(target_os = "windows", target_os = "linux"))]
pub(crate) fn migrate_legacy_key(legacy_root: &Path, key_id: &str) -> Result<bool, String> {
    copy_legacy_key(legacy_root, managed_key_root()?, key_id)
}

#[cfg(any(target_os = "windows", target_os = "linux"))]
fn copy_legacy_key(legacy_root: &Path, target_root: &Path, key_id: &str) -> Result<bool, String> {
    use std::io::Read;

    fn checked_metadata(path: &Path) -> std::io::Result<fs::Metadata> {
        let metadata = fs::symlink_metadata(path)?;
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
            if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return Err(std::io::ErrorKind::InvalidInput.into());
            }
        }
        if metadata.is_symlink() {
            return Err(std::io::ErrorKind::InvalidInput.into());
        }
        Ok(metadata)
    }

    validate_key_id(key_id)?;
    let invalid = || "托管密钥迁移路径无效".to_string();
    let app_root = target_root.parent().ok_or_else(invalid)?;
    let local_data = app_root.parent().ok_or_else(invalid)?;
    if legacy_root != local_data.join(crate::legacy_storage::profile::ID) {
        return Err(invalid());
    }
    let source_root = legacy_root.join(MANAGED_KEY_DIRECTORY);
    for root in [legacy_root, &source_root] {
        if !checked_metadata(root).is_ok_and(|meta| meta.is_dir()) {
            return Err(invalid());
        }
    }
    // A first launch can precede creation of the application's data directory.
    for root in [app_root, target_root] {
        match checked_metadata(root) {
            Ok(meta) if meta.is_dir() => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            _ => return Err(invalid()),
        }
    }
    match checked_metadata(&key_path(target_root, key_id)) {
        Ok(meta) if meta.is_file() => return Ok(false),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        _ => return Err(invalid()),
    }
    let source = key_path(&source_root, key_id);
    let info = checked_metadata(&source).map_err(|_| invalid())?;
    if !info.is_file() || info.len() > MAX_PRIVATE_KEY_BYTES as u64 {
        return Err(invalid());
    }
    let file = fs::File::open(&source).map_err(|_| invalid())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let opened = file.metadata().map_err(|_| invalid())?;
        if opened.nlink() != 1 || opened.ino() != info.ino() || opened.dev() != info.dev() {
            return Err(invalid());
        }
    }
    let mut contents = String::new();
    file.take(MAX_PRIVATE_KEY_BYTES as u64 + 1)
        .read_to_string(&mut contents)
        .map_err(|_| "读取原托管密钥失败".to_string())?;
    import_private_key(target_root, key_id, &contents).map(|_| true)
}

fn prepare_directory(root: &Path) -> Result<(), String> {
    fs::create_dir_all(root).map_err(|error| format!("无法创建托管密钥目录：{error}"))?;
    set_directory_permissions(root)?;
    Ok(())
}

#[cfg(unix)]
fn set_directory_permissions(root: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;

    fs::set_permissions(root, fs::Permissions::from_mode(0o700))
        .map_err(|error| format!("无法设置托管密钥目录权限：{error}"))
}

#[cfg(not(unix))]
fn set_directory_permissions(_root: &Path) -> Result<(), String> {
    Ok(())
}

fn validate_private_key(private_key: &str) -> Result<(String, &'static str), String> {
    if private_key.len() > MAX_PRIVATE_KEY_BYTES {
        return Err("SSH 私钥内容无效：超过 64 KB 限制".to_string());
    }
    if private_key.contains('\0') {
        return Err("SSH 私钥内容无效".to_string());
    }

    let normalized_line_endings = private_key.replace("\r\n", "\n").replace('\r', "\n");
    let trimmed = normalized_line_endings
        .trim_start_matches('\u{feff}')
        .trim();
    if trimmed.is_empty() {
        return Err("SSH 私钥内容不能为空".to_string());
    }

    const FORMATS: [(&str, &str, &str); 6] = [
        (
            "-----BEGIN OPENSSH PRIVATE KEY-----",
            "-----END OPENSSH PRIVATE KEY-----",
            "OpenSSH",
        ),
        (
            "-----BEGIN RSA PRIVATE KEY-----",
            "-----END RSA PRIVATE KEY-----",
            "RSA",
        ),
        (
            "-----BEGIN EC PRIVATE KEY-----",
            "-----END EC PRIVATE KEY-----",
            "EC",
        ),
        (
            "-----BEGIN DSA PRIVATE KEY-----",
            "-----END DSA PRIVATE KEY-----",
            "DSA",
        ),
        (
            "-----BEGIN ENCRYPTED PRIVATE KEY-----",
            "-----END ENCRYPTED PRIVATE KEY-----",
            "PKCS#8（加密）",
        ),
        (
            "-----BEGIN PRIVATE KEY-----",
            "-----END PRIVATE KEY-----",
            "PKCS#8",
        ),
    ];

    for (header, footer, key_type) in FORMATS {
        if !trimmed.starts_with(header) {
            continue;
        }
        if !trimmed.ends_with(footer) {
            return Err("SSH 私钥内容无效：头部和尾部不匹配".to_string());
        }
        let body = trimmed[header.len()..trimmed.len() - footer.len()].trim();
        if body.is_empty() || body.contains("-----BEGIN ") || body.contains("-----END ") {
            return Err("SSH 私钥内容无效".to_string());
        }
        return Ok((format!("{trimmed}\n"), key_type));
    }

    Err("SSH 私钥内容无效：无法识别格式，请粘贴完整的私钥".to_string())
}

fn import_private_key(root: &Path, key_id: &str, private_key: &str) -> Result<String, String> {
    validate_key_id(key_id)?;
    let (normalized, key_type) = validate_private_key(private_key)?;
    prepare_directory(root)?;

    let target = key_path(root, key_id);
    if target.exists() {
        return Err("同名托管密钥已经存在".to_string());
    }

    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let temporary = root.join(format!(".{key_id}-{}-{unique}.tmp", std::process::id()));
    let result = (|| {
        let mut options = OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options
            .open(&temporary)
            .map_err(|error| format!("无法创建托管密钥临时文件：{error}"))?;
        file.write_all(normalized.as_bytes())
            .map_err(|error| format!("无法写入托管密钥：{error}"))?;
        file.sync_all()
            .map_err(|error| format!("无法同步托管密钥：{error}"))?;
        drop(file);

        if target.exists() {
            return Err("同名托管密钥已经存在".to_string());
        }
        fs::hard_link(&temporary, &target).map_err(|error| format!("无法保存托管密钥：{error}"))?;
        if let Err(error) = fs::remove_file(&temporary) {
            let _ = fs::remove_file(&target);
            return Err(format!("无法清理托管密钥临时文件：{error}"));
        }
        Ok(key_type.to_string())
    })();

    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

fn delete_private_key(root: &Path, key_id: &str) -> Result<(), String> {
    validate_key_id(key_id)?;
    match fs::remove_file(key_path(root, key_id)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("无法删除托管密钥：{error}")),
    }
}

#[cfg(test)]
mod tests {
    use std::{fs, time::SystemTime};

    use super::{
        delete_private_key, import_private_key, key_path, validate_key_id, validate_private_key,
    };

    const OPENSSH_KEY: &str = concat!(
        "-----BEGIN OPENSSH PRIVATE KEY-----\r\n",
        "b3BlbnNzaC1rZXktdjEAAAAA\r\n",
        "-----END OPENSSH PRIVATE KEY-----"
    );

    fn temporary_directory(name: &str) -> std::path::PathBuf {
        let unique = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!(
            "fxshell-managed-key-{name}-{}-{unique}",
            std::process::id()
        ))
    }

    #[test]
    fn accepts_supported_private_key_and_normalizes_line_endings() {
        let (normalized, key_type) = validate_private_key(OPENSSH_KEY).unwrap();
        assert_eq!(key_type, "OpenSSH");
        assert!(!normalized.contains('\r'));
        assert!(normalized.ends_with('\n'));
    }

    #[test]
    fn rejects_public_keys_and_mismatched_pem_boundaries() {
        assert!(validate_private_key("ssh-ed25519 AAAAC3Nza demo@example.com").is_err());
        assert!(validate_private_key(concat!(
            "-----BEGIN RSA PRIVATE KEY-----\n",
            "AAAA\n",
            "-----END PRIVATE KEY-----"
        ))
        .is_err());
        assert!(validate_private_key(&"x".repeat(64 * 1024 + 1)).is_err());
    }

    #[test]
    fn rejects_unsafe_key_identifiers() {
        for key_id in ["", "../escape", "nested/key", "key.key", "密钥"] {
            assert!(validate_key_id(key_id).is_err(), "accepted {key_id}");
        }
        assert!(validate_key_id("ssh-key_2026-07").is_ok());
    }

    #[cfg(any(target_os = "windows", target_os = "linux"))]
    #[test]
    fn copies_valid_legacy_keys_only_once_without_modifying_the_source() {
        let root = temporary_directory("legacy-copy");
        let legacy = root.join(crate::legacy_storage::profile::ID);
        let old = legacy.join("ssh-keys");
        let current = root.join("io.github.zhlio.fxshell");
        let target = current.join("ssh-keys");
        fs::create_dir_all(&old).unwrap();
        fs::write(key_path(&old, "example"), OPENSSH_KEY).unwrap();

        assert!(super::copy_legacy_key(&legacy, &target, "example").unwrap());
        assert_eq!(
            fs::read_to_string(key_path(&old, "example")).unwrap(),
            OPENSSH_KEY
        );
        assert_eq!(
            fs::read_to_string(key_path(&target, "example")).unwrap(),
            OPENSSH_KEY.replace("\r\n", "\n") + "\n"
        );
        fs::write(key_path(&target, "example"), "existing").unwrap();
        assert!(!super::copy_legacy_key(&legacy, &target, "example").unwrap());
        assert_eq!(
            fs::read_to_string(key_path(&target, "example")).unwrap(),
            "existing"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(any(target_os = "windows", target_os = "linux"))]
    #[test]
    fn legacy_import_rejects_unexpected_paths_and_malformed_keys() {
        let root = temporary_directory("legacy-path");
        let legacy = root.join(crate::legacy_storage::profile::ID);
        let old = legacy.join("ssh-keys");
        let target = root.join("io.github.zhlio.fxshell/ssh-keys");
        fs::create_dir_all(&old).unwrap();
        fs::create_dir_all(&target).unwrap();
        fs::write(key_path(&old, "bad"), "not a key").unwrap();
        fs::write(key_path(&old, "large"), "x".repeat(65537)).unwrap();
        for id in ["bad", "large", "missing", "../outside"] {
            assert!(super::copy_legacy_key(&legacy, &target, id).is_err());
        }
        assert!(super::copy_legacy_key(&root, &target, "key").is_err());
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let other = root.join("other");
            fs::write(&other, OPENSSH_KEY).unwrap();
            symlink(&other, key_path(&old, "linked")).unwrap();
            assert!(super::copy_legacy_key(&legacy, &target, "linked").is_err());
            fs::hard_link(&other, key_path(&old, "alias")).unwrap();
            assert!(super::copy_legacy_key(&legacy, &target, "alias").is_err());
        }
        assert_eq!(fs::read_dir(&target).unwrap().count(), 0);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn imports_with_restricted_permissions_and_deletes_idempotently() {
        let root = temporary_directory("round-trip");
        let key_id = "ssh-key-test";
        assert_eq!(
            import_private_key(&root, key_id, OPENSSH_KEY).unwrap(),
            "OpenSSH"
        );
        let path = key_path(&root, key_id);
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            OPENSSH_KEY.replace("\r\n", "\n") + "\n"
        );
        assert!(import_private_key(&root, key_id, OPENSSH_KEY).is_err());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }

        delete_private_key(&root, key_id).unwrap();
        delete_private_key(&root, key_id).unwrap();
        assert!(!path.exists());
        fs::remove_dir_all(root).unwrap();
    }
}
