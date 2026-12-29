import { describe, expect, test } from "bun:test";
import { Terminal } from "@xterm/xterm";
import {
  fitTerminalViewport,
  followOnScrollbackClear,
} from "./terminal-viewport";

function write(terminal: Terminal, data: string) {
  return new Promise<void>((resolve) => terminal.write(data, resolve));
}

async function readingHistory() {
  const terminal = new Terminal({
    allowProposedApi: true,
    cols: 80,
    rows: 10,
    scrollback: 100,
  });
  followOnScrollbackClear(terminal);
  await write(terminal, "previous\r\n".repeat(60));
  terminal.scrollLines(-20);
  return terminal;
}

describe("terminal viewport", () => {
  test("keeps a reader's first visible line through a resize after a tab switch", async () => {
    const terminal = await readingHistory();
    try {
      terminal.scrollToLine(3);
      const resize = (rows: number) =>
        fitTerminalViewport(terminal, {
          proposeDimensions: () => ({ cols: 80, rows }),
          fit: () => terminal.resize(80, rows),
        });
      expect(resize(1)).toBe(false);
      expect(terminal.rows).toBe(10);
      expect(resize(20)).toBe(true);
      expect(terminal.buffer.active.viewportY).toBe(3);
      await write(terminal, "new\r\n".repeat(4));
      resize(10);
      expect(terminal.buffer.active.viewportY).toBe(3);
      expect(terminal.markers).toHaveLength(0);
      terminal.scrollToBottom();
      resize(20);
      await write(terminal, "new\r\n".repeat(200));
      expect(terminal.buffer.active.viewportY).toBe(100);
    } finally {
      terminal.dispose();
    }
  });

  test("resumes following output after a TUI clears the history being read", async () => {
    const terminal = await readingHistory();
    try {
      await write(terminal, "\x1b[?2026h\x1b[H\x1b[2J\x1b[3");
      await write(terminal, "J" + "reply\r\n".repeat(80) + "\x1b[?2026l");
      const buffer = terminal.buffer.active;
      expect(buffer.baseY).toBe(71);
      expect(buffer.viewportY).toBe(buffer.baseY);
      await write(terminal, "stream\r\n".repeat(120));
      expect(buffer.viewportY).toBe(100);
    } finally {
      terminal.dispose();
    }
  });

  test("preserves history through ordinary output, screen redraws and alternate screens", async () => {
    const terminal = await readingHistory();
    try {
      const position = terminal.buffer.active.viewportY;
      await write(terminal, "\x1b[2J" + "reply\r\n".repeat(10));
      await write(terminal, "\x1b[?1049h\x1b[3Jalternate\x1b[?1049l");
      expect(terminal.buffer.active.viewportY).toBe(position);
      expect(terminal.buffer.active.viewportY).toBeLessThan(
        terminal.buffer.active.baseY,
      );
    } finally {
      terminal.dispose();
    }
  });
});
