import { describe, expect, mock, test } from "bun:test";
import { render, waitFor } from "@testing-library/react";
import type { HostRecord, TerminalSession } from "../models";

mock.module("@visactor/react-vchart", () => ({
  AreaChart: () => <div data-testid="area-chart" />,
  BarChart: () => <div data-testid="bar-chart" />,
}));

import ServerMonitorPanel from "./ServerMonitorPanel";

function session(status: TerminalSession["status"]): TerminalSession {
  const host: HostRecord = {
    id: "host-1",
    name: "测试主机",
    address: "192.0.2.10",
    port: 22,
    username: "tester",
    authMethod: "password",
    connectTimeoutSeconds: 10,
    keepAliveIntervalSeconds: 30,
    autoReconnect: false,
    maxReconnectAttempts: 3,
  };
  return {
    id: "session-1",
    host,
    openedAt: "2026-09-28T00:00:00.000Z",
    status,
  };
}

describe("ServerMonitorPanel", () => {
  for (const status of ["disconnected", "failed", "reconnecting"] as const) {
    test(`clears and disables the monitor without an overlay while SSH is ${status}`, () => {
      const onSnapshotChange = mock(() => undefined);
      const view = (state: TerminalSession["status"]) => (
        <ServerMonitorPanel
          onPortForwardStatusChange={() => undefined}
          onSendToAi={() => undefined}
          onSnapshotChange={onSnapshotChange}
          refreshIntervalSeconds={30}
          session={session(state)}
        />
      );
      const { container, rerender, unmount } = render(view("connected"));
      onSnapshotChange.mockClear();
      rerender(view(status));
      const monitor = container.querySelector(".server-monitor")!;
      expect(monitor.classList.contains("is-unavailable")).toBe(true);
      expect(monitor.hasAttribute("inert")).toBe(true);
      expect(monitor.getAttribute("aria-disabled")).toBe("true");
      expect(monitor.querySelector("button:not(:disabled)")).toBeNull();
      expect(monitor.querySelector(".connection-status-overlay")).toBeNull();
      expect(monitor.querySelector(".monitor-system-facts")?.textContent).toBe(
        "系统-主机名-内核-运行时间-负载-",
      );
      expect(onSnapshotChange).toHaveBeenCalledWith("session-1", null);

      rerender(view("connected"));
      expect(monitor.classList.contains("is-unavailable")).toBe(false);
      expect(monitor.hasAttribute("inert")).toBe(false);
      expect(monitor.hasAttribute("aria-disabled")).toBe(false);
      expect(monitor.querySelector('[aria-label="打开端口转发"]')).toHaveProperty(
        "disabled",
        false,
      );
      unmount();
    });
  }

  test("reports a failed collection without offering to reconnect", async () => {
    // Outside Tauri the snapshot command rejects, like a timed-out sample.
    const { container } = render(
      <ServerMonitorPanel
        onPortForwardStatusChange={() => undefined}
        onSendToAi={() => undefined}
        onSnapshotChange={() => undefined}
        refreshIntervalSeconds={30}
        session={session("connected")}
      />,
    );

    await waitFor(() =>
      expect(
        container.querySelector(".server-monitor-collection-error"),
      ).not.toBeNull(),
    );
    expect(container.querySelector(".connection-status-overlay")).toBeNull();
    expect(container.querySelector(".server-monitor.is-unavailable")).toBeNull();
  });
});
