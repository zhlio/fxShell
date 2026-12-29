//! One-time, opt-in migration of authentication records linked to the old configuration.
//! No secret or file contents cross the IPC boundary.

use std::{collections::BTreeSet, path::Path};

use serde_json::Value;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

use crate::{credentials, legacy_storage::profile, managed_keys};

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Kind {
    Password,
    Passphrase,
    Proxy,
}

impl Kind {
    fn services(self) -> (&'static str, &'static str) {
        match self {
            Self::Password => (
                profile::SSH_PASSWORD_SERVICE,
                credentials::SSH_PASSWORD_SERVICE,
            ),
            Self::Passphrase => (
                profile::SSH_PASSPHRASE_SERVICE,
                credentials::SSH_PRIVATE_KEY_PASSPHRASE_SERVICE,
            ),
            Self::Proxy => (
                profile::PROXY_PASSWORD_SERVICE,
                credentials::PROXY_PASSWORD_SERVICE,
            ),
        }
    }
}

#[derive(Default)]
struct Candidates {
    credentials: BTreeSet<(Kind, String)>,
    managed: BTreeSet<String>,
}

fn text<'a>(record: &'a Value, field: &str) -> Option<&'a str> {
    record
        .get(field)?
        .as_str()
        .filter(|value| !value.trim().is_empty() && !value.chars().any(char::is_control))
}

fn quick_owner(record: &Value) -> Option<String> {
    let port = u16::try_from(record.get("port")?.as_u64()?).ok()?;
    Some(format!(
        "quick-{}@{}:{}#{}#{}",
        text(record, "username")?,
        text(record, "address")?,
        port,
        text(record, "proxyId").unwrap_or("direct"),
        text(record, "jumpHostId").unwrap_or("no-jump"),
    ))
}

impl Candidates {
    fn host(&mut self, host: &Value, owner: String) {
        match text(host, "authMethod") {
            Some("password") => {
                self.credentials.insert((Kind::Password, owner));
            }
            Some("privateKey") if text(host, "sshKeyId").is_none() => {
                self.credentials.insert((Kind::Passphrase, owner));
            }
            _ => {}
        }
    }

    fn from_configuration(config: &Value) -> Self {
        // Mirror buildCredentialCandidates. An index entry or an old backup alone
        // must never authorize probing a credential in the original application.
        let mut candidates = Self::default();
        let records = |field: &str| config[field].as_array().into_iter().flatten();
        let now = OffsetDateTime::now_utc();
        let retained = records("trash").filter_map(|item| {
            let expires = OffsetDateTime::parse(text(item, "expiresAt")?, &Rfc3339).ok()?;
            (expires > now).then(|| &item["host"])
        });
        for host in records("hosts").chain(retained) {
            if let Some(id) = text(host, "id") {
                candidates.host(host, id.to_owned());
            }
        }
        for record in records("history").filter(|item| text(item, "hostId").is_none()) {
            if let Some(id) = quick_owner(record) {
                candidates.host(record, id);
            }
        }
        for key in records("sshKeys") {
            let (Some(id), Some(path)) = (text(key, "id"), text(key, "privateKeyPath")) else {
                continue;
            };
            if path.starts_with("managed://") || text(key, "source") == Some("managed") {
                if path.strip_prefix("managed://") != Some(id)
                    || managed_keys::validate_key_id(id).is_err()
                {
                    continue;
                }
                candidates.managed.insert(id.to_owned());
            }
            candidates
                .credentials
                .insert((Kind::Passphrase, id.to_owned()));
        }
        for proxy in records("proxies") {
            if let (Some(id), Some(_)) = (text(proxy, "id"), text(proxy, "username")) {
                candidates.credentials.insert((Kind::Proxy, id.to_owned()));
            }
        }
        candidates
    }

    fn copy(
        self,
        mut copy_credential: impl FnMut(Kind, &str) -> keyring::Result<()>,
        mut copy_key: impl FnMut(&str) -> Result<bool, String>,
    ) -> usize {
        let mut failures = 0;
        for (kind, id) in self.credentials {
            if kind == Kind::Passphrase && self.managed.contains(&id) {
                match copy_key(&id) {
                    Ok(true) => {}
                    // A different destination key may already use this id.
                    Ok(false) => continue,
                    Err(_) => {
                        failures += 1;
                        continue;
                    }
                }
            }
            if copy_credential(kind, &id).is_err() {
                failures += 1;
            }
        }
        failures
    }
}

fn copy_if_missing(
    kind: Kind,
    mut read: impl FnMut(&str) -> keyring::Result<String>,
    write: impl FnOnce(&str, &str) -> keyring::Result<()>,
) -> keyring::Result<()> {
    let (source, target) = kind.services();
    match read(target) {
        Ok(_) => return Ok(()),
        Err(keyring::Error::NoEntry) => {}
        Err(error) => return Err(error),
    }
    let value = match read(source) {
        Ok(value) => value,
        // Passwords and passphrases are not always saved.
        Err(keyring::Error::NoEntry) => return Ok(()),
        Err(error) => return Err(error),
    };
    // Access to the old keyring can wait on a system prompt. Recheck the
    // destination before writing so a newly saved credential takes precedence.
    match read(target) {
        Ok(_) => Ok(()),
        Err(keyring::Error::NoEntry) => write(target, &value),
        Err(error) => Err(error),
    }
}

pub(crate) fn has_authentication(configuration: &Value) -> bool {
    !Candidates::from_configuration(configuration)
        .credentials
        .is_empty()
}

pub(crate) fn migrate(legacy_root: &Path, configuration: &Value) -> usize {
    Candidates::from_configuration(configuration).copy(
        |kind, id| {
            copy_if_missing(
                kind,
                |service| keyring::Entry::new(service, id)?.get_password(),
                |service, value| keyring::Entry::new(service, id)?.set_password(value),
            )
        },
        |id| managed_keys::migrate_legacy_key(legacy_root, id),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn considers_only_current_credential_owners_and_managed_references() {
        let configuration = json!({
            "hosts": [
                {"id":"server","authMethod":"password"},
                {"id":"agent","authMethod":"agent"},
                {"id":"shared","authMethod":"privateKey","sshKeyId":"key"},
                {"id":"local","authMethod":"privateKey","privateKeyPath":"/external/file"},
            ],
            "sshKeys": [
                {"id":"key","privateKeyPath":"managed://key","source":"managed"},
                {"id":"key","privateKeyPath":"managed://key","source":"managed"},
                {"id":"external","privateKeyPath":"/external/file"},
                {"id":"invalid","privateKeyPath":"managed://other"},
                {"id":"../escape","privateKeyPath":"managed://../escape"},
            ],
            "history": [
                {"hostId":"server","username":"user","address":"ignored","port":22,"authMethod":"password"},
                {"username":"me","address":"target","port":22,"proxyId":"office","authMethod":"password"}
            ],
            "proxies": [{"id":"office","username":"member"},{"id":"anonymous"}],
            "trash": [
                {"host":{"id":"kept","authMethod":"password"},"expiresAt":"2999-01-01T00:00:00Z"},
                {"host":{"id":"expired","authMethod":"password"},"expiresAt":"2000-01-01T00:00:00Z"}
            ],
            "credentialReferences":[{"kind":"hostPassword","ownerId":"orphan"}],
            "backups":[{"hosts":[{"id":"removed","authMethod":"password"}]}]
        });
        assert!(has_authentication(&configuration));
        let candidates = Candidates::from_configuration(&configuration);
        assert_eq!(candidates.managed, BTreeSet::from(["key".to_string()]));
        assert_eq!(
            candidates.credentials,
            BTreeSet::from([
                (Kind::Password, "server".into()),
                (Kind::Password, "kept".into()),
                (Kind::Password, "quick-me@target:22#office#no-jump".into()),
                (Kind::Passphrase, "key".into()),
                (Kind::Passphrase, "external".into()),
                (Kind::Passphrase, "local".into()),
                (Kind::Proxy, "office".into()),
            ])
        );
    }

    #[test]
    fn ignores_unlinked_credential_index_and_agent_only_hosts() {
        assert!(!has_authentication(&json!({
            "hosts":[{"id":"host","authMethod":"agent"}],
            "credentialReferences":[{"kind":"hostPassword","ownerId":"orphan"}],
            "settings":{"aiProvider":"test"},
            "cloudBackup":{"storage":{"profileId":"default"}}
        })));
    }

    #[test]
    fn failed_key_import_does_not_copy_its_passphrase_or_stop_other_hosts() {
        let candidates = Candidates::from_configuration(&json!({
            "hosts":[{"id":"server","authMethod":"password"}],
            "sshKeys":[{"id":"key","privateKeyPath":"managed://key"}]
        }));
        let mut copied = Vec::new();
        let failures = candidates.copy(
            |kind, id| {
                copied.push((kind, id.to_owned()));
                Ok(())
            },
            |_| Err("missing file".to_string()),
        );
        assert_eq!(failures, 1);
        assert_eq!(copied, vec![(Kind::Password, "server".to_string())]);
    }

    #[test]
    fn copies_only_into_an_empty_destination_and_preserves_original_namespace() {
        for kind in [Kind::Password, Kind::Passphrase, Kind::Proxy] {
            let (old, new) = kind.services();
            assert!(old.starts_with(profile::ID));
            assert!(new.starts_with("io.github.zhlio.fxshell."));
            let mut written = false;
            copy_if_missing(
                kind,
                |service| {
                    if service == old {
                        Ok("example".into())
                    } else {
                        Err(keyring::Error::NoEntry)
                    }
                },
                |service, value| {
                    assert_eq!(service, new);
                    assert_eq!(value, "example");
                    written = true;
                    Ok(())
                },
            )
            .unwrap();
            assert!(written);
            copy_if_missing(
                kind,
                |service| {
                    assert_eq!(service, new);
                    Ok("existing".into())
                },
                |_, _| panic!("overwrote an existing credential"),
            )
            .unwrap();
        }
    }

    #[test]
    fn missing_optional_values_and_keyring_errors_never_trigger_writes() {
        copy_if_missing(
            Kind::Passphrase,
            |_| Err(keyring::Error::NoEntry),
            |_, _| panic!("no passphrase exists"),
        )
        .unwrap();
        assert!(copy_if_missing(
            Kind::Password,
            |_| Err(keyring::Error::NoDefaultStore),
            |_, _| panic!("unknown target state")
        )
        .is_err());
        let mut reads = [
            Err(keyring::Error::NoEntry),
            Ok("old".into()),
            Ok("new".into()),
        ]
        .into_iter();
        copy_if_missing(
            Kind::Proxy,
            |_| reads.next().unwrap(),
            |_, _| panic!("destination changed during the prompt"),
        )
        .unwrap();
    }
}
