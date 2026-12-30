import {
  migrateLegacyConfiguration,
  normalizeConfiguration,
  readConfigurationRecord,
  type FXShellConfiguration,
} from "./config-database";
import {
  CLOUD_BACKUP_STORAGE_KEY,
  sanitizeCloudBackupSettings,
  saveCloudBackupSettings,
  type CloudBackupSettings,
} from "./cloud-backup";
import {
  HOST_LIST_EXPANDED_GROUPS_STORAGE_KEY,
  persistExpandedHostGroupKeys,
  readExpandedHostGroupKeys,
} from "./host-list-expansion";
import { LEGACY_STORAGE } from "./legacy-storage";
import { invokeProtocolCommand } from "./tauri-protocol";

const NOTICE_KEY = "fxshell.legacy-import-notice";

interface LegacyProfile {
  configuration: FXShellConfiguration;
  cloudBackup: CloudBackupSettings | null;
  expandedGroups: string | null;
}

interface LegacyImportResult {
  profile: LegacyProfile | null;
  credentialFailures: number;
  credentialsSkipped: boolean;
}

const NOTICES = {
  imported: "旧版客户端配置已导入 fxshell",
  skipped: "旧版客户端配置已导入 fxshell，未迁移认证资料，请在连接时重新配置。",
  partial: "旧版客户端配置已导入 fxshell，部分认证资料未能迁移，请在连接前检查。",
  preferences: "旧版客户端配置已导入 fxshell，部分本地偏好未能保存。",
  failed: "导入旧版客户端配置失败。请退出旧版客户端后重启 fxshell 重试。已保存的配置将保留。",
};

type MigrationStatus = keyof typeof NOTICES;
let pendingNotice: MigrationStatus | undefined;

function rememberNotice(status: MigrationStatus) {
  pendingNotice = status;
  try {
    // The hidden settings window may have acquired the startup lock first.
    localStorage.setItem(NOTICE_KEY, status);
  } catch {
    // The importing window can still show its own notice.
  }
}

export function takeLegacyImportNotice() {
  let status = pendingNotice;
  pendingNotice = undefined;
  try {
    const stored = localStorage.getItem(NOTICE_KEY);
    if (stored && Object.prototype.hasOwnProperty.call(NOTICES, stored)) {
      status = stored as MigrationStatus;
    }
    localStorage.removeItem(NOTICE_KEY);
  } catch {
    // No storage access.
  }
  if (!status) return;
  return { message: NOTICES[status], success: status === "imported" };
}

async function readOldRecord() {
  if (indexedDB.databases) {
    const names = await indexedDB.databases();
    if (!names.some(({ name }) => name === LEGACY_STORAGE.database)) return;
  }

  const database = await new Promise<IDBDatabase | undefined>((resolve, reject) => {
    const request = indexedDB.open(LEGACY_STORAGE.database);
    let missing = false;
    request.onupgradeneeded = () => {
      // Older WebViews may not implement databases(). Never create a source
      // database, even if it disappeared between enumeration and open.
      missing = true;
      request.transaction?.abort();
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      missing ? resolve(undefined) : reject(request.error);
    request.onblocked = () => reject(new Error("旧版客户端配置数据库被占用"));
  });
  if (!database) return;
  try {
    if (database.version !== 1) throw new Error("不支持的旧版客户端数据库版本");
    return await readConfigurationRecord(database);
  } finally {
    database.close();
  }
}

function checkedConfiguration(value: unknown) {
  if (
    !value ||
    typeof value !== "object" ||
    !("id" in value) ||
    value.id !== "primary" ||
    ("schemaVersion" in value && !Number.isSafeInteger(value.schemaVersion)) ||
    !("hosts" in value) ||
    !Array.isArray(value.hosts)
  ) {
    throw new Error("旧版客户端配置损坏");
  }
  return normalizeConfiguration(value);
}

export function readLegacyProfile(
  stored: unknown,
  storage: Pick<Storage, "getItem">,
): LegacyProfile | null {
  let configuration: FXShellConfiguration;
  if (stored !== undefined) {
    configuration = checkedConfiguration(stored);
  } else {
    const hosts = storage.getItem(LEGACY_STORAGE.hosts);
    const history = storage.getItem(LEGACY_STORAGE.history);
    if (hosts === null && history === null) return null;
    for (const raw of [hosts, history]) {
      if (raw !== null && !Array.isArray(JSON.parse(raw))) {
        throw new Error("旧版主机记录格式错误");
      }
    }
    configuration = migrateLegacyConfiguration(hosts, history);
  }

  let cloudBackup: CloudBackupSettings | null = null;
  let expandedGroups: string | null = null;
  try {
    expandedGroups = storage.getItem(LEGACY_STORAGE.expandedGroups);
    const cloud = storage.getItem(LEGACY_STORAGE.cloudBackup);
    // A missing prefix formerly referred to the original repository.
    if (cloud) {
      cloudBackup = sanitizeCloudBackupSettings(
        JSON.parse(cloud),
        LEGACY_STORAGE.cloudPrefix,
      );
    }
  } catch {
    // Damaged optional preferences must not block the primary configuration.
  }
  return { configuration, cloudBackup, expandedGroups };
}

// Executed only in the dedicated source WebView. In particular, do not call
// loadConfiguration here: it initializes a writable fxshell database.
export async function completeLegacyImport() {
  let profile: LegacyProfile | null = null;
  let failed = false;
  try {
    profile = readLegacyProfile(await readOldRecord(), localStorage);
  } catch {
    failed = true;
  }
  await invokeProtocolCommand("complete_legacy_import", { profile, failed });
}

function restorePreferences(profile: LegacyProfile) {
  if (
    profile.cloudBackup &&
    localStorage.getItem(CLOUD_BACKUP_STORAGE_KEY) === null
  ) {
    saveCloudBackupSettings(profile.cloudBackup);
  }
  if (
    profile.expandedGroups !== null &&
    localStorage.getItem(HOST_LIST_EXPANDED_GROUPS_STORAGE_KEY) === null
  ) {
    const keys = readExpandedHostGroupKeys({
      getItem: () => profile.expandedGroups,
    });
    persistExpandedHostGroupKeys(keys);
  }
}

export async function importLegacyProfile(
  createIfMissing: (configuration: FXShellConfiguration) => Promise<boolean>,
) {
  let result: LegacyImportResult;
  try {
    result = await invokeProtocolCommand<LegacyImportResult>(
      "import_legacy_profile",
    );
    if (result.profile === null) {
      await createIfMissing(migrateLegacyConfiguration(null, null));
      return;
    }
    const configuration = checkedConfiguration(result.profile.configuration);
    if (!(await createIfMissing(configuration))) return;
  } catch {
    rememberNotice("failed");
    return;
  }

  let status: MigrationStatus = "imported";
  try {
    restorePreferences(result.profile);
  } catch {
    status = "preferences";
  }
  if (result.credentialsSkipped) status = "skipped";
  if (result.credentialFailures > 0) status = "partial";
  rememberNotice(status);
}
