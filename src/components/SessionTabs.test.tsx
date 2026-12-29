import { describe, expect, mock, test } from "bun:test";
import { fireEvent, render, screen } from "@testing-library/react";
import type { HostRecord, TerminalSession } from "../models";
import type { ContextMenuItem } from "./ContextMenu";
import SessionTabs from "./SessionTabs";

const HOST: HostRecord = {
  id: "host-1",
  name: "生产服务器",
  address: "server.example.com",
  port: 22,
  username: "root",
  authMethod: "password",
  connectTimeoutSeconds: 10,
  keepAliveIntervalSeconds: 15,
  autoReconnect: true,
  maxReconnectAttempts: 3,
};

const SESSION: TerminalSession = {
  id: "session-1",
  host: HOST,
  openedAt: "2026-07-24T00:00:00.000Z",
  status: "connected",
};

const SESSIONS = Array.from({ length: 5 }, (_, index) => ({
  ...SESSION,
  id: `session-${index + 1}`,
  openedAt: `2026-07-24T00:00:0${index}.000Z`,
}));

function renderTabs(
  activeSessionId: string | null,
  onActiveSessionChange = mock(() => undefined),
  aiAssistantVisible = false,
  sessions = [SESSION],
  menuItems: (session: TerminalSession) => ContextMenuItem[] = () => [],
) {
  const onToggleAiAssistant = mock(() => undefined);
  const onMoveSession = mock(() => undefined);
  const onCloseSession = mock(() => undefined);
  return {
    onActiveSessionChange,
    onCloseSession,
    onMoveSession,
    onToggleAiAssistant,
    ...render(
      <SessionTabs
        activeSessionId={activeSessionId}
        aiAssistantVisible={aiAssistantVisible}
        hasActiveSession={activeSessionId !== null}
        homeContent={<div>主机管理内容</div>}
        onActiveSessionChange={onActiveSessionChange}
        onCloseSession={onCloseSession}
        onMoveSession={onMoveSession}
        onToggleAiAssistant={onToggleAiAssistant}
        renderSession={(session) => <div>终端 {session.host.name}</div>}
        sessionContextMenuItems={menuItems}
        sessions={sessions}
      />,
    ),
  };
}

function renderDraggableTabs() {
  const view = renderTabs("session-2", undefined, false, SESSIONS);
  const tabs = Array.from(
    view.container.querySelectorAll<HTMLElement>(
      ".arco-tabs-header-title-editable",
    ),
  );
  tabs.forEach((tab, index) => {
    tab.getBoundingClientRect = () => new DOMRect(100 * index, 0, 100, 36);
  });
  return { ...view, tabs };
}

const pointer = { button: 0, pointerId: 1, clientX: 250, clientY: 16 };

describe("SessionTabs", () => {
  test("menu clicks stay on the selected action without starting a tab drag", async () => {
    const action = mock((_id: string) => undefined);
    const { container, onActiveSessionChange, onMoveSession } = renderTabs(
      "session-2",
      undefined,
      false,
      SESSIONS,
      (session) => [
        {
          key: "duplicate",
          label: "复制会话",
          onClick: () => action(session.id),
        },
      ],
    );
    const tab = container.querySelector<HTMLElement>(
      '[data-session-tab="session-3"]',
    )!;
    const capture = mock(() => undefined);
    tab.setPointerCapture = capture;
    fireEvent.contextMenu(tab.querySelector(".terminal-tab-name")!, {
      button: 2,
    });
    expect(onActiveSessionChange).toHaveBeenCalledWith("session-3");
    const item = await screen.findByText("复制会话");
    fireEvent.pointerDown(item, pointer);
    expect(capture).not.toHaveBeenCalled();
    fireEvent.pointerUp(item, pointer);
    fireEvent.click(item, { detail: 1 });
    expect(action).toHaveBeenCalledTimes(1);
    expect(action).toHaveBeenCalledWith("session-3");
    expect(onActiveSessionChange).toHaveBeenCalledTimes(1);
    expect(onMoveSession).not.toHaveBeenCalled();
  });

  test("previews the drop and moves the third tab after the fifth without activating it", () => {
    const { tabs, onMoveSession, onActiveSessionChange } = renderDraggableTabs();
    const third = tabs[2];
    fireEvent.pointerDown(third, pointer);
    fireEvent.pointerMove(third, { ...pointer, clientX: 430 });
    expect(tabs[4].dataset.dropSide).toBe("after");
    expect(onMoveSession).not.toHaveBeenCalled();
    fireEvent.pointerUp(third, { ...pointer, clientX: 430 });
    fireEvent.click(third, { detail: 1 });
    expect(onMoveSession).toHaveBeenCalledWith("session-3", "session-5");
    expect(onActiveSessionChange).not.toHaveBeenCalled();
    expect(tabs[4].dataset.dropSide).toBeUndefined();
  });

  test("can move left and keeps repeated host labels attached to their session", () => {
    const { tabs, onMoveSession, unmount } = renderDraggableTabs();
    fireEvent.pointerDown(tabs[2], pointer);
    fireEvent.pointerMove(tabs[2], { ...pointer, clientX: 70 });
    expect(tabs[0].dataset.dropSide).toBe("before");
    fireEvent.pointerUp(tabs[2], { ...pointer, clientX: 70 });
    expect(onMoveSession).toHaveBeenCalledWith("session-3", "session-1");
    unmount();
    const { container } = renderTabs("session-3", undefined, false, [
      SESSIONS[2],
      SESSIONS[0],
      SESSIONS[1],
    ]);
    expect(
      container.querySelector(".arco-tabs-header-title-active")?.textContent,
    ).toBe("生产服务器 (3)");
  });

  test("cancels on Escape, pointer loss or dropping outside the strip", () => {
    const { tabs, onMoveSession } = renderDraggableTabs();
    for (const reason of ["escape", "cancel", "outside", "blur"]) {
      fireEvent.pointerDown(tabs[2], pointer);
      fireEvent.pointerMove(tabs[2], { ...pointer, clientX: 470 });
      if (reason === "escape") {
        expect(fireEvent.keyDown(tabs[2], { key: "Escape" })).toBe(false);
      }
      if (reason === "cancel") fireEvent.pointerCancel(tabs[2], pointer);
      if (reason === "blur") fireEvent.blur(window);
      fireEvent.pointerUp(tabs[2], {
        ...pointer,
        clientX: 470,
        clientY: reason === "outside" ? 100 : 16,
      });
      expect(tabs[4].dataset.dropSide).toBeUndefined();
    }
    expect(onMoveSession).not.toHaveBeenCalled();
  });

  test("preserves ordinary clicks and ignores the close button and right button", () => {
    const { tabs, onMoveSession, onCloseSession, onActiveSessionChange } =
      renderDraggableTabs();
    const close = tabs[2].querySelector(".arco-tabs-close-icon")!;
    fireEvent.pointerDown(tabs[2], pointer);
    fireEvent.pointerMove(tabs[2], { ...pointer, clientX: 252 });
    fireEvent.pointerUp(tabs[2], { ...pointer, clientX: 252 });
    fireEvent.click(tabs[2], { detail: 1 });
    expect(onActiveSessionChange).toHaveBeenCalledWith("session-3");
    fireEvent.pointerDown(tabs[2], { ...pointer, button: 2 });
    fireEvent.pointerMove(tabs[2], { ...pointer, clientX: 470 });
    fireEvent.pointerUp(tabs[2], { ...pointer, clientX: 470 });
    fireEvent.pointerDown(close, pointer);
    fireEvent.pointerMove(close, { ...pointer, clientX: 470 });
    fireEvent.pointerUp(close, { ...pointer, clientX: 470 });
    fireEvent.click(close, { detail: 1 });
    expect(onCloseSession).toHaveBeenCalledWith("session-3");
    expect(onMoveSession).not.toHaveBeenCalled();
  });

  test("keeps the fixed home entry outside the scrollable tabs", () => {
    const { container } = renderTabs(null);
    const fixedHome = container.querySelector(".terminal-home-tab");
    const tabContainer = container.querySelector(".terminal-tabs");

    expect(fixedHome).not.toBeNull();
    expect(fixedHome?.getAttribute("aria-selected")).toBe("true");
    expect(tabContainer?.contains(fixedHome)).toBe(false);
  });

  test("switches between a session and the fixed home entry", () => {
    const onChange = mock(() => undefined);
    const { container } = renderTabs(null, onChange);

    fireEvent.click(screen.getByText("生产服务器"));
    expect(onChange).toHaveBeenCalledWith("session-1");

    fireEvent.click(container.querySelector(".terminal-home-tab")!);
    expect(onChange).toHaveBeenCalledWith(null);
  });

  test("keeps the AI toggle fixed outside the scrollable tabs", () => {
    const { container, onToggleAiAssistant } = renderTabs(
      "session-1",
      undefined,
      true,
    );
    const button = screen.getByRole("button", { name: "关闭 AI 助手" });

    expect(container.querySelector(".terminal-tabs")?.contains(button)).toBe(
      false,
    );
    expect(button.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(button);
    expect(onToggleAiAssistant).toHaveBeenCalledTimes(1);
  });

  test("disables the AI toggle on the fixed home page", () => {
    renderTabs(null);
    expect(
      (
        screen.getByRole("button", {
          name: "打开 AI 助手",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });
});
