import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";

export function followOnScrollbackClear(terminal: Terminal) {
  return terminal.parser.registerCsiHandler({ final: "J" }, ([mode]) => {
    // xterm 6 keeps its user-scroll lock after CSI 3 J deletes the history.
    // Release it while the old buffer still has a bottom to scroll to.
    const buffer = terminal.buffer.active;
    if (
      mode === 3 &&
      buffer.type === "normal" &&
      buffer.viewportY < buffer.baseY
    ) {
      terminal.scrollToBottom();
    }
    return false;
  });
}

export function fitTerminalViewport(
  terminal: Terminal,
  fitAddon: Pick<FitAddon, "proposeDimensions" | "fit">,
) {
  const dimensions = fitAddon.proposeDimensions();
  // FitAddon clamps collapsed panes to 2x1, reflowing the whole history.
  if (!dimensions || dimensions.cols <= 2 || dimensions.rows <= 1) return false;
  if (dimensions.cols === terminal.cols && dimensions.rows === terminal.rows) {
    return true;
  }
  const buffer = terminal.buffer.active;
  const anchor =
    buffer.type === "normal" && buffer.viewportY < buffer.baseY
      ? terminal.registerMarker(buffer.viewportY - buffer.baseY - buffer.cursorY)
      : undefined;
  try {
    fitAddon.fit();
    if (anchor && !anchor.isDisposed) {
      const target = Math.min(anchor.line, buffer.baseY);
      terminal.scrollToLine(target);
      // xterm 6 may still use the old pixel offset on the first scroll after
      // resizing. Correct any remaining drift before the next paint.
      if (buffer.viewportY !== target) terminal.scrollToLine(target);
    }
  } finally {
    anchor?.dispose();
  }
  return true;
}
