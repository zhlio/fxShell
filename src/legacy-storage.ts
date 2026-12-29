// Read-only identifiers from the previous client. New records use FXShell IDs.
export const LEGACY_STORAGE = {
  database: "fineshell.config",
  hosts: "fineshell.hosts",
  history: "fineshell.connection-history",
  expandedGroups: "fineshell.host-list-expanded-groups",
  cloudBackup: "fineshell.cloud-backup.settings",
  cloudPrefix: "FineShell",
  configFormat: "fineshell-config",
  darkTheme: "fineshellDark",
} as const;
