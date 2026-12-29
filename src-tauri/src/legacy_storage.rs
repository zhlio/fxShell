//! External identifiers used only to find or read existing data.
//! Every new FXShell profile, backup and credential uses its own namespace.

pub(crate) const REPOSITORY_FORMAT: &str = "fineshell-cloud-backup-repository";
pub(crate) const SNAPSHOT_FORMAT: &str = "fineshell-cloud-backup-snapshot";

#[cfg(any(windows, target_os = "linux"))]
pub(crate) mod profile {
    pub(crate) const ID: &str = "com.fineshell.app";
    pub(crate) const SSH_PASSWORD_SERVICE: &str = "com.fineshell.app.ssh";
    pub(crate) const SSH_PASSPHRASE_SERVICE: &str = "com.fineshell.app.ssh-key-passphrase";
    pub(crate) const PROXY_PASSWORD_SERVICE: &str = "com.fineshell.app.proxy";
}

#[cfg(windows)]
pub(crate) mod installation {
    pub(crate) const REGISTRY_KEYS: [(&str, &str); 2] = [
        (
            r"Software\Microsoft\Windows\CurrentVersion\Uninstall\FineShell",
            "InstallLocation",
        ),
        (r"Software\fineshell\FineShell", ""),
    ];
    pub(crate) const BINARY: &str = "fineshell.exe";
    pub(crate) const DEFAULT_PATH: &str = "FineShell/fineshell.exe";
}
