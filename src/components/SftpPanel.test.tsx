import { afterEach, describe, expect, jest, mock, spyOn, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { Message } from "@arco-design/web-react";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import * as database from "../config-database";
import * as mutations from "../configuration-mutations";
import { withHostDefaults } from "../host-storage";
import type { SftpListResult, TerminalSession } from "../models";
import SftpPanel from "./SftpPanel";

afterEach(() => {
  cleanup();
  clearMocks();
  Reflect.deleteProperty(globalThis, "isTauri");
  mock.restore();
});

async function renderPanel(error?: string, previousDirectoryRemoved = false) {
  Reflect.set(globalThis, "isTauri", true);
  mockWindows("main");
  const paths: string[] = [];
  const connects: unknown[] = [];
  const list = mock(
    async (_sessionId: string, path: string): Promise<SftpListResult> => ({
      path,
      entries: [],
    }),
  );
  mockIPC(
    (command, args) => {
      if (command === "sftp_connect") {
        connects.push(args);
        return { fingerprint: "SHA256:test", homeDir: "/home/test" };
      }
      if (command === "sftp_list") {
        const { sessionId, path } = args as { sessionId: string; path: string };
        paths.push(path);
        if (error && paths.length === 3) throw error;
        if (previousDirectoryRemoved && path === "/home" && connects.length > 1) {
          throw "无法读取远程目录：[SFTP(2)] No such file";
        }
        return list(sessionId, path);
      }
    },
    { shouldMockEvents: true },
  );
  const configuration = database.migrateLegacyConfiguration(null, null);
  spyOn(database, "loadConfiguration").mockResolvedValue(configuration);
  spyOn(mutations, "upsertSftpLocation").mockResolvedValue(configuration);
  spyOn(Message, "error").mockImplementation(() => () => {});
  spyOn(Message, "warning").mockImplementation(() => () => {});
  const view = (
    status: TerminalSession["status"],
    autoRefreshIntervalSeconds = 0,
    sessionId = "session-1",
  ) => (
    <SftpPanel
      autoRefreshIntervalSeconds={autoRefreshIntervalSeconds}
      confirmFileDelete
      externalEditorName=""
      externalEditorPath=""
      onCurrentPathChange={() => undefined}
      onSendFilesToAi={() => undefined}
      onSendSelectionToAi={() => undefined}
      refreshRequest={0}
      session={{
        id: sessionId,
        host: withHostDefaults({
          id: "host-1",
          name: "Test",
          address: "test.example",
          port: 22,
          username: "test",
        }),
        fingerprint: "SHA256:test",
        openedAt: "2026-01-01",
        status,
      }}
      sftpUploadRetryAttempts={0}
      showHiddenFiles={false}
    />
  );
  const { rerender, unmount } = render(view("connected"));
  const setStatus = (status: TerminalSession["status"]) =>
    act(async () => rerender(view(status)));
  await screen.findByLabelText("当前远程目录：/home/test");
  const panel = within(screen.getByRole("region", { name: "文件管理" }));
  await act(async () => {
    fireEvent.click(panel.getByLabelText("返回上级目录"));
  });
  await act(async () => {
    fireEvent.click(panel.getByLabelText("刷新目录"));
  });
  const setRefresh = (
    seconds: number,
    sessionId = "session-1",
    status: TerminalSession["status"] = "connected",
  ) => act(async () => rerender(view(status, seconds, sessionId)));
  return {
    connects,
    paths,
    panel,
    setStatus,
    setRefresh,
    list,
    unmount,
  };
}

function pendingListing() {
  let resolve!: (result: SftpListResult) => void;
  const promise = new Promise<SftpListResult>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

describe("SFTP directory auto-refresh", () => {
  afterEach(() => jest.useRealTimers());

  const advance = (ms: number) =>
    act(async () => {
      jest.advanceTimersByTime(ms);
    });

  test("follows changes to the keep-alive interval and active session", async () => {
    const { list, setRefresh } = await renderPanel();
    jest.useFakeTimers();
    list.mockClear();
    await setRefresh(15);
    await advance(14_999);
    expect(list).not.toHaveBeenCalled();
    // A parent render with the same session must not restart the countdown.
    await setRefresh(15);
    await advance(1);
    expect(list.mock.calls).toEqual([["session-1", "/home"]]);
    await setRefresh(5);
    await advance(5_000);
    expect(list).toHaveBeenCalledTimes(2);

    await setRefresh(5, "session-2");
    list.mockClear();
    await advance(5_000);
    expect(list.mock.calls).toEqual([["session-2", "/home/test"]]);
  });

  test("stops on collapse, disconnect and unmount", async () => {
    const { list, setRefresh, unmount } = await renderPanel();
    jest.useFakeTimers();
    list.mockClear();
    await setRefresh(5);
    await setRefresh(0);
    await advance(30_000);
    expect(list).not.toHaveBeenCalled();
    await setRefresh(5);
    await setRefresh(5, "session-1", "disconnected");
    await advance(30_000);
    expect(list).not.toHaveBeenCalled();
    await setRefresh(5);
    list.mockClear();
    unmount();
    await advance(30_000);
    expect(list).not.toHaveBeenCalled();
  });

  test("ignores a pending listing after collapse and resumes on expansion", async () => {
    const { list, panel, setRefresh } = await renderPanel();
    jest.useFakeTimers();
    const refresh = pendingListing();
    list.mockClear().mockReturnValueOnce(refresh.promise);
    await setRefresh(5);
    await advance(5_000);
    await setRefresh(0);
    await act(async () => {
      refresh.resolve({
        path: "/home",
        entries: [
          {
            id: "/home/old",
            name: "old",
            path: "/home/old",
            kind: "file",
            size: 1,
          },
        ],
      });
    });
    await setRefresh(5);
    expect(panel.queryByText("old")).toBeNull();
    await advance(5_000);
    expect(list).toHaveBeenCalledTimes(2);
  });

  test("reports a directory permission error only on manual refresh", async () => {
    const { list, panel, setRefresh } = await renderPanel();
    jest.useFakeTimers();
    const error = "无法读取远程目录：[SFTP(3)] Permission denied";
    list.mockRejectedValue(error);
    await setRefresh(5);
    await advance(5_000);
    expect(Message.error).not.toHaveBeenCalled();
    expect(panel.queryByRole("alert")).toBeNull();
    await act(async () => {
      fireEvent.click(panel.getByLabelText("刷新目录"));
    });
    expect(Message.error).toHaveBeenCalledWith(error);
  });

  test("stops polling a failed SFTP session and offers recovery", async () => {
    const { list, panel, setRefresh } = await renderPanel();
    jest.useFakeTimers();
    list.mockClear().mockRejectedValueOnce("SFTP 会话不存在或已关闭");
    await setRefresh(15);
    await advance(15_000);
    expect(panel.queryByRole("alert")).not.toBeNull();
    await advance(30_000);
    expect(list).toHaveBeenCalledTimes(1);
  });

  test("updates files in place without losing the selection or path being edited", async () => {
    const { list, panel, setRefresh } = await renderPanel();
    const file = (name: string) => ({
      id: name,
      name,
      kind: "file" as const,
      path: `/home/${name}`,
      size: 10,
    });
    list.mockResolvedValueOnce({ path: "/home", entries: [file("keep.txt")] });
    await act(async () => {
      fireEvent.click(panel.getByLabelText("刷新目录"));
    });
    const selected = () =>
      within(panel.getByText("keep.txt").closest("tr")!).getByRole("checkbox");
    fireEvent.click(selected());
    expect(selected()).toHaveProperty("checked", true);
    jest.useFakeTimers();
    const refresh = pendingListing();
    list.mockReturnValueOnce(refresh.promise);
    await setRefresh(15);
    await advance(15_000);
    fireEvent.click(panel.getByLabelText("编辑远程目录路径"));
    const editor = () => panel.getByRole("textbox", { name: "远程目录路径" });
    fireEvent.change(editor(), { target: { value: "/var/log" } });
    await act(async () => {
      refresh.resolve({
        path: "/home",
        entries: [file("keep.txt"), file("new.txt")],
      });
    });
    expect(panel.getByText("new.txt")).not.toBeNull();
    expect(selected()).toHaveProperty("checked", true);
    expect(editor()).toHaveProperty("value", "/var/log");
  });

  test("keeps manual navigation available and ignores a late refresh without overlapping polls", async () => {
    const { list, panel, setRefresh } = await renderPanel();
    jest.useFakeTimers();
    const refresh = pendingListing();
    list.mockClear().mockReturnValueOnce(refresh.promise);
    await setRefresh(15);
    await advance(15_000);
    await advance(30_000);
    expect(list.mock.calls).toEqual([["session-1", "/home"]]);
    await act(async () => {
      fireEvent.click(panel.getByLabelText("返回上级目录"));
    });
    expect(panel.getByLabelText("当前远程目录：/")).not.toBeNull();
    await act(async () => refresh.resolve({ path: "/home", entries: [] }));
    expect(panel.getByLabelText("当前远程目录：/")).not.toBeNull();
    await advance(15_000);
    expect(list).toHaveBeenCalledTimes(3);
    expect(list).toHaveBeenLastCalledWith("session-1", "/");
  });
});

describe("SFTP idle recovery", () => {
  for (const status of ["disconnected", "failed", "reconnecting"] as const) {
    test(`disables SFTP without an overlay while SSH is ${status}, then restores the directory`, async () => {
      const { connects, panel, setStatus, paths } = await renderPanel();
      const region = screen.getByRole("region", { name: "文件管理" });
      await setStatus(status);
      expect(region.hasAttribute("inert")).toBe(true);
      expect(region.getAttribute("aria-disabled")).toBe("true");
      expect(region.querySelector(".connection-status-overlay")).toBeNull();
      expect(region.querySelector("button:not(:disabled)")).toBeNull();
      fireEvent.click(panel.getByText("home"));
      expect(paths).toHaveLength(3);
      expect(connects).toHaveLength(1);

      await setStatus("connected");
      expect(region.hasAttribute("inert")).toBe(false);
      expect(region.hasAttribute("aria-disabled")).toBe(false);
      expect(panel.getByLabelText("刷新目录")).toHaveProperty("disabled", false);
      expect(connects).toHaveLength(2);
      expect(paths).toEqual(["/home/test", "/home", "/home", "/home"]);
    });
  }

  test("hides an existing SFTP recovery action when SSH disconnects", async () => {
    const { panel, setStatus } = await renderPanel("SFTP 会话不存在或已关闭");
    expect(panel.getByRole("button", { name: "重新连接" })).not.toBeNull();
    await setStatus("disconnected");
    expect(panel.queryAllByRole("alert").length).toBe(0);
    expect(panel.queryAllByRole("button", { name: "重新连接" }).length).toBe(0);
  });

  test("a lost listing offers SFTP-only recovery at the previous directory", async () => {
    const { connects, paths, panel } = await renderPanel(
      "SFTP 会话不存在或已关闭",
    );
    expect(paths).toEqual(["/home/test", "/home", "/home"]);
    expect(panel.queryByRole("alert")).not.toBeNull();
    await act(async () => {
      fireEvent.click(panel.getByRole("button", { name: "重新连接" }));
    });
    expect(paths).toEqual(["/home/test", "/home", "/home", "/home"]);
    expect(connects).toHaveLength(2);
    expect(connects[1]).toMatchObject({
      request: { sessionId: "session-1", expectedFingerprint: "SHA256:test" },
    });
    expect(panel.queryByRole("alert")).toBeNull();
  });

  test("a missing directory after reconnect falls back to home once", async () => {
    const { paths, panel } = await renderPanel("SFTP 重连失败：连接超时", true);
    await act(async () => {
      fireEvent.click(panel.getByRole("button", { name: "重新连接" }));
    });
    expect(paths.slice(3)).toEqual(["/home", "/home/test"]);
    expect(panel.queryByRole("alert")).toBeNull();
  });

  test("a permission error keeps the connection and current path", async () => {
    const { connects, panel } = await renderPanel(
      "无法读取远程目录：[SFTP(3)] Permission denied",
    );
    expect(connects).toHaveLength(1);
    expect(panel.queryByRole("alert")).toBeNull();
    expect(panel.queryByLabelText("当前远程目录：/home")).not.toBeNull();
  });
});
