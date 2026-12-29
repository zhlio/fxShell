import { afterEach, describe, expect, mock, test } from "bun:test";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { CLOUD_BACKUP_STORAGE_KEY } from "./cloud-backup";
import { CONFIGURATION_SCHEMA_VERSION } from "./config-database";
import {
  importLegacyProfile,
  readLegacyProfile,
  takeLegacyImportNotice,
} from "./legacy-migration";
import { HOST_LIST_EXPANDED_GROUPS_STORAGE_KEY } from "./host-list-expansion";
import { LEGACY_STORAGE } from "./legacy-storage";

const host = {
  id: "host-1",
  name: "Server",
  address: "server.example.com",
  port: 22,
  username: "user",
  password: "must-not-be-copied",
};
const record = {
  id: "primary",
  schemaVersion: CONFIGURATION_SCHEMA_VERSION,
  hosts: [host],
  terminalCommandHistory: [{
    id: "entry",
    hostId: host.id,
    command: "pwd",
    lastUsedAt: "2026-06-01T00:00:00Z",
    useCount: 3,
  }],
  unrelated: "must-not-be-copied",
};

function source(values: Record<string, string> = {}) {
  return { getItem: (key: string) => values[key] ?? null };
}

const profile = readLegacyProfile(record, source({
  [LEGACY_STORAGE.hosts]: "not-used",
  [LEGACY_STORAGE.expandedGroups]: '["group","group",12]',
  [LEGACY_STORAGE.cloudBackup]: JSON.stringify({
    storage: { secretKey: "must-not-be-copied" },
    retentionCount: 200,
  }),
}));

afterEach(() => {
  takeLegacyImportNotice();
  localStorage.removeItem(CLOUD_BACKUP_STORAGE_KEY);
  localStorage.removeItem(HOST_LIST_EXPANDED_GROUPS_STORAGE_KEY);
  clearMocks();
});

describe("legacy source profile", () => {
  test("keeps primary-only history and strips unrecognized fields", () => {
    expect(profile?.configuration.hosts[0].id).toBe(host.id);
    expect(profile?.configuration.terminalCommandHistory).toEqual(
      record.terminalCommandHistory,
    );
    expect(profile?.cloudBackup?.retentionCount).toBe(100);
    expect(profile?.cloudBackup?.storage.prefix).toBe(LEGACY_STORAGE.cloudPrefix);
    expect(JSON.stringify(profile)).not.toContain("must-not-be-copied");
  });

  test("uses legacy hosts only if the primary record is absent", () => {
    expect(readLegacyProfile(undefined, source())).toBeNull();
    const legacy = source({ [LEGACY_STORAGE.hosts]: JSON.stringify([host]) });
    const imported = readLegacyProfile(undefined, legacy);
    expect(imported?.configuration.hosts[0].id).toBe(host.id);
    expect(imported?.configuration.hosts[0]).not.toHaveProperty("password");
    expect(() => readLegacyProfile(null, legacy)).toThrow();
    expect(() => readLegacyProfile({
      ...record,
      schemaVersion: CONFIGURATION_SCHEMA_VERSION + 1,
    }, legacy)).toThrow();
    expect(() => readLegacyProfile(undefined, source({
      [LEGACY_STORAGE.hosts]: "invalid",
    }))).toThrow();
  });

  test("ignores corrupt cloud preferences without losing hosts or groups", () => {
    const imported = readLegacyProfile(record, source({
      [LEGACY_STORAGE.expandedGroups]: '["group"]',
      [LEGACY_STORAGE.cloudBackup]: "invalid",
    }));
    expect(imported?.configuration.hosts[0].id).toBe(host.id);
    expect(imported?.cloudBackup).toBeNull();
    expect(imported?.expandedGroups).toBe('["group"]');
  });
});

describe("first-run import", () => {
  test("does not initialize an empty database if the reader fails", async () => {
    mockIPC(() => { throw new Error("source unavailable"); });
    const create = mock(async () => true);
    await importLegacyProfile(create);
    expect(create).not.toHaveBeenCalled();
    expect(takeLegacyImportNotice()?.success).toBe(false);
    expect(takeLegacyImportNotice()).toBeUndefined();
  });

  test("initializes defaults only for a confirmed absent profile", async () => {
    mockIPC(() => ({ profile: null }));
    const create = mock(async () => true);
    await importLegacyProfile(create);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      id: "primary",
      hosts: [],
    }));
    expect(takeLegacyImportNotice()).toBeUndefined();
  });

  test("does not apply preferences when a concurrent save wins", async () => {
    mockIPC(() => ({ profile }));
    await importLegacyProfile(async () => false);
    expect(localStorage.getItem(CLOUD_BACKUP_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(HOST_LIST_EXPANDED_GROUPS_STORAGE_KEY)).toBeNull();
    expect(takeLegacyImportNotice()).toBeUndefined();
  });

  test("preserves existing preferences and warns about skipped credentials", async () => {
    localStorage.setItem(CLOUD_BACKUP_STORAGE_KEY, "existing");
    mockIPC(() => ({ profile, credentialsSkipped: true }));
    const create = mock(async () => true);
    await importLegacyProfile(create);
    expect(create).toHaveBeenCalledWith(profile?.configuration);
    expect(localStorage.getItem(CLOUD_BACKUP_STORAGE_KEY)).toBe("existing");
    expect(localStorage.getItem(HOST_LIST_EXPANDED_GROUPS_STORAGE_KEY)).toBe('["group"]');
    expect(takeLegacyImportNotice()?.message).toContain("未迁移认证资料");
  });

  test("warns on partial import and only stores a notice code", async () => {
    mockIPC(() => ({ profile, credentialFailures: 1 }));
    await importLegacyProfile(async () => true);
    expect(localStorage.getItem("fxshell.legacy-import-notice")).toBe("partial");
    expect(takeLegacyImportNotice()?.message).toContain("部分认证资料");
  });
});
