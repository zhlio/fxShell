import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act, renderHook } from "@testing-library/react";
import { Message } from "@arco-design/web-react";
import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import * as actions from "../app-window-actions";
import * as database from "../config-database";
import * as mutations from "../configuration-mutations";
import * as diagnostics from "../diagnostics";
import { withHostDefaults } from "../host-storage";
import { upsertKnownHostRecord } from "../known-hosts";
import type { SshConnectResult } from "../tauri-protocol";
import { useTerminalSessions } from "./useTerminalSessions";

const host = withHostDefaults({
  id: "host-1",
  name: "Test",
  address: "test.example",
  port: 22,
  username: "tester",
});
const configuration = {
  ...database.migrateLegacyConfiguration(null, null),
  knownHosts: upsertKnownHostRecord([], host, "SHA256:old"),
};
const changed: SshConnectResult = {
  status: "hostKeyVerificationRequired",
  fingerprint: "SHA256:new",
  expectedFingerprint: "SHA256:old",
  portForwards: [],
};
const connected: SshConnectResult = {
  ...changed,
  status: "connected",
  expectedFingerprint: null,
};

afterEach(() => mock.restore());

function pendingConfiguration() {
  let finish!: (value: typeof configuration) => void;
  const pending = new Promise<typeof configuration>((resolve) => {
    finish = resolve;
  });
  spyOn(database, "loadConfiguration")
    .mockReturnValueOnce(pending)
    .mockResolvedValue(configuration);
  return () => finish(configuration);
}

describe("useTerminalSessions", () => {
  test("preserves the reason for a shell exit or network loss until reconnecting", async () => {
    Reflect.set(globalThis, "isTauri", true);
    mockIPC(() => undefined, { shouldMockEvents: true });
    spyOn(database, "loadConfiguration").mockResolvedValue(configuration);
    spyOn(actions, "persistHostFingerprint").mockResolvedValue(undefined);
    spyOn(diagnostics, "diagnosticInvoke").mockResolvedValue(connected);
    const { result, unmount } = renderHook(() => useTerminalSessions());
    try {
      await act(async () =>
        result.current.openSession({ ...host, autoReconnect: false }),
      );
      const sessionId = result.current.activeSessionId!;
      const disconnect = (recoverable: boolean) =>
        act(async () => {
          await emit("ssh-status", {
            sessionId,
            status: "disconnected",
            recoverable,
            error: recoverable ? "connection lost" : "shell exited",
          });
        });
      await disconnect(false);
      expect(result.current.activeSession).toMatchObject({
        status: "disconnected",
        error: "shell exited",
      });
      await act(async () =>
        result.current.reconnectSession(result.current.activeSession!),
      );
      expect(result.current.activeSession?.status).toBe("connected");
      expect(result.current.activeSession?.error).toBeUndefined();
      await disconnect(true);
      expect(result.current.activeSession?.status).toBe("disconnected");
      expect(result.current.activeSession?.error).toBe("connection lost");
      await act(async () =>
        result.current.reconnectSession(result.current.activeSession!),
      );
      act(() => result.current.disconnectSession(sessionId));
      await disconnect(true);
      expect(result.current.activeSession?.status).toBe("disconnected");
      expect(result.current.activeSession?.error).toBeUndefined();
    } finally {
      unmount();
      clearMocks();
      Reflect.deleteProperty(globalThis, "isTauri");
    }
  });

  test("moves open tabs by id without interrupting connections or changing the active session", async () => {
    spyOn(database, "loadConfiguration").mockResolvedValue(configuration);
    spyOn(actions, "persistHostFingerprint").mockResolvedValue(undefined);
    const invoke = spyOn(diagnostics, "diagnosticInvoke").mockResolvedValue(connected);
    const { result } = renderHook(() => useTerminalSessions());
    await act(async () => {
      for (let i = 0; i < 5; i++) result.current.openSession(host);
    });
    const [one, two, three, four, five] = result.current.sessions;
    const calls = invoke.mock.calls.length;
    act(() => result.current.moveSession(three.id, five.id));
    expect(result.current.sessions).toEqual([one, two, four, five, three]);
    expect(result.current.activeSession).toBe(five);
    act(() => result.current.moveSession(three.id, one.id));
    expect(result.current.sessions).toEqual([three, one, two, four, five]);
    expect(invoke.mock.calls).toHaveLength(calls);

    act(() => result.current.closeSession(five.id));
    expect(result.current.activeSession).toBe(four);
    act(() => result.current.moveSession(one.id, five.id));
    expect(result.current.sessions).toEqual([three, one, two, four]);
  });

  for (const cancel of ["close", "disconnect", "unmount"]) {
    test(`${cancel} while loading known hosts prevents SSH from starting`, async () => {
      const finish = pendingConfiguration();
      const invoke = spyOn(diagnostics, "diagnosticInvoke")
        .mockResolvedValue(connected);
      const { result, unmount } = renderHook(() => useTerminalSessions());
      act(() => result.current.openSession(host));
      const id = result.current.activeSessionId!;
      act(() => {
        if (cancel === "close") result.current.closeSession(id);
        else if (cancel === "disconnect") result.current.disconnectSession(id);
        else unmount();
      });
      await act(async () => finish());
      expect(invoke.mock.calls.map(([command]) => command)).not.toContain(
        "ssh_connect",
      );
    });
  }

  test("a quick reconnect supersedes an older load for the same session", async () => {
    const finish = pendingConfiguration();
    const invoke = spyOn(diagnostics, "diagnosticInvoke")
      .mockResolvedValue({ ...connected, fingerprint: "SHA256:old" });
    const save = spyOn(actions, "persistHostFingerprint")
      .mockResolvedValue(undefined);
    const { result } = renderHook(() => useTerminalSessions());
    act(() => result.current.openSession(host));
    act(() => result.current.disconnectSession(result.current.activeSessionId!));
    await act(async () => result.current.reconnectSession(result.current.activeSession!));
    expect(result.current.activeSession?.status).toBe("connected");
    await act(async () => finish());
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "ssh_connect")).toHaveLength(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(result.current.activeSession?.status).toBe("connected");
  });

  test("closing during confirmation prevents retry and persistence", async () => {
    spyOn(database, "loadConfiguration").mockResolvedValue(configuration);
    const invoke = spyOn(diagnostics, "diagnosticInvoke")
      .mockResolvedValueOnce(changed)
      .mockResolvedValue(connected);
    const save = spyOn(actions, "persistHostFingerprint")
      .mockResolvedValue(undefined);
    let accept!: (value: boolean) => void;
    const confirmation = new Promise<boolean>((resolve) => {
      accept = resolve;
    });
    const confirm = spyOn(actions, "confirmHostFingerprint")
      .mockReturnValue(confirmation);
    const { result } = renderHook(() => useTerminalSessions());
    await act(async () => result.current.openSession(host));
    expect(confirm).toHaveBeenCalledTimes(1);
    act(() => result.current.closeSession(result.current.activeSessionId!));
    await act(async () => accept(true));
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "ssh_connect")).toHaveLength(1);
    expect(save).not.toHaveBeenCalled();
    expect(result.current.activeSession).toBeNull();
  });

  test("a failed save cannot make a confirmed key fall back to stale trust", async () => {
    spyOn(database, "loadConfiguration").mockResolvedValue(configuration);
    const confirm = spyOn(actions, "confirmHostFingerprint")
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);
    const save = spyOn(mutations, "updateStoredHostFingerprint")
      .mockRejectedValue(new Error("read only"));
    const warning = spyOn(Message, "warning").mockImplementation(() => () => {});
    const invoke = spyOn(diagnostics, "diagnosticInvoke")
      .mockResolvedValueOnce(changed)
      .mockResolvedValue(connected);
    const { result } = renderHook(() => useTerminalSessions());
    await act(async () => result.current.openSession(host));
    expect(
      invoke.mock.calls.map(
        ([, args]) => (args?.request as { expectedFingerprint: string }).expectedFingerprint,
      ),
    ).toEqual(["SHA256:old", "SHA256:new"]);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledTimes(1);
    expect(result.current.activeSession?.status).toBe("connected");
    expect(result.current.activeSession?.host.hostFingerprint).toBe("SHA256:new");
  });

  test("a second key change during confirmation fails without saving either key", async () => {
    spyOn(database, "loadConfiguration").mockResolvedValue(configuration);
    const confirm = spyOn(actions, "confirmHostFingerprint")
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);
    const save = spyOn(actions, "persistHostFingerprint").mockResolvedValue(undefined);
    spyOn(diagnostics, "diagnosticInvoke")
      .mockResolvedValueOnce(changed)
      .mockResolvedValue({ ...changed, fingerprint: "SHA256:other" });
    const { result } = renderHook(() => useTerminalSessions());
    await act(async () => result.current.openSession(host));
    expect(result.current.activeSession?.status).toBe("failed");
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(save).not.toHaveBeenCalled();
  });
});
