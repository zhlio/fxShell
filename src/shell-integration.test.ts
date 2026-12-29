import { describe, expect, test } from "bun:test";
import {
  FXSHELL_OSC_ID,
  MAX_SHELL_COMMAND_RESULT_CHARS,
  boundedShellCommandOutput,
  buildShellIntegrationInstallCommand,
  buildShellIntegrationUninstallCommand,
  createShellIntegrationEchoFilter,
  filterShellIntegrationEcho,
  parseShellIntegrationMessage,
} from "./shell-integration";

describe("shell integration", () => {
  test("accepts only scoped OSC lifecycle messages", () => {
    expect(
      parseShellIntegrationMessage("FXShell;nonce;ready;bash", "nonce"),
    ).toEqual({ kind: "ready", shell: "bash" });
    expect(
      parseShellIntegrationMessage("FXShell;nonce;ready;fish", "nonce"),
    ).toEqual({ kind: "ready", shell: "fish" });
    expect(
      parseShellIntegrationMessage("FXShell;nonce;end;17", "nonce"),
    ).toEqual({ kind: "end", exitCode: 17 });
    expect(
      parseShellIntegrationMessage(
        "FXShell;nonce;unavailable;unsupported-shell",
        "nonce",
      ),
    ).toEqual({ kind: "unavailable", reason: "unsupported-shell" });
    expect(
      parseShellIntegrationMessage("FXShell;nonce;disabled;tty", "nonce"),
    ).toEqual({ kind: "disabled" });
    expect(
      parseShellIntegrationMessage(
        "FXShell;nonce;cwd;/srv/apps;preview",
        "nonce",
      ),
    ).toEqual({ kind: "cwd", path: "/srv/apps;preview" });
    expect(
      parseShellIntegrationMessage("FXShell;nonce;cwd;relative", "nonce"),
    ).toBeNull();
    expect(
      parseShellIntegrationMessage("FXShell;nonce;cwd;/tmp\nunsafe", "nonce"),
    ).toBeNull();
    expect(
      parseShellIntegrationMessage("FXShell;other;end;0", "nonce"),
    ).toBeNull();
    expect(
      parseShellIntegrationMessage("FXShell;nonce;end;999", "nonce"),
    ).toBeNull();
  });

  test("builds session-only bash, zsh and fish hooks with a removable marker", () => {
    const install = buildShellIntegrationInstallCommand("safe-nonce");
    expect(install).toContain(`]${FXSHELL_OSC_ID};FXShell;`);
    expect(install).toContain("BASH_VERSION");
    expect(install).toContain("ZSH_VERSION");
    expect(install).toContain("PROMPT_COMMAND");
    expect(install).toContain("add-zsh-hook");
    expect(install).toContain("cwd;%s");
    expect(install).toContain('"$PWD"');
    expect(install).toContain("history -d");
    expect(install.endsWith("\r")).toBe(true);

    const uninstall = buildShellIntegrationUninstallCommand("safe-nonce");
    expect(uninstall).toContain("__fxshell_pc_decl");
    expect(uninstall).toContain("add-zsh-hook -d");
    expect(uninstall).toContain("disabled;tty");
  });

  test("dispatches to a fish branch without foreign if/then syntax", () => {
    const install = buildShellIntegrationInstallCommand("safe-nonce");
    expect(install).toContain('ready;fish');
    expect(install).toContain("functions -c fish_prompt");
    expect(install).toContain("__fxshell_original_fish_prompt");
    expect(install).toContain('test -n "$version"');
    expect(install).toContain("eval");
    // The bash/zsh-only `if ... then ... fi` guard must no longer be the outer
    // construct, otherwise a fish login shell fails to parse the whole line.
    expect(install).not.toContain('if [ -n "${BASH_VERSION-}" ]; then');

    // The cwd guard inside `function fish_prompt ... end` must use fish's own
    // `string match`; the POSIX `case ... esac` form only parses inside fish's
    // `switch`, so it would break the prompt hook.
    const fishBranch = install.slice(
      install.indexOf("__fxshell_original_fish_prompt"),
    );
    expect(fishBranch).toContain("if string match -q");
    expect(fishBranch).not.toContain("esac");

    const uninstall = buildShellIntegrationUninstallCommand("safe-nonce");
    expect(uninstall).toContain("functions -e fish_prompt");
    expect(uninstall).toContain("set -e __fxshell_nonce");
  });

  test("releases the echo filter on a fish ready marker", () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const marker = `\r\u001b[2K\u001b]${FXSHELL_OSC_ID};FXShell;fish-nonce;ready;fish\u0007`;
    const filter = createShellIntegrationEchoFilter("fish-nonce", "install");
    const result = filterShellIntegrationEcho(
      filter,
      encoder.encode(`typed install command${marker}prompt`),
    );
    expect(decoder.decode(result.data)).toBe(`${marker}prompt`);
    expect(result.filter).toBeUndefined();
  });

  test("gates redrawn installation input until the authenticated result arrives", () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const marker = `\r\u001b[2K\u001b]${FXSHELL_OSC_ID};FXShell;stream-nonce;ready;zsh\u0007`;
    const redrawnEcho =
      "ubuntu@server:~$ stty -ec\r<server:~$ stty -echo\b\b\b\b\b";
    const combined = encoder.encode(`${redrawnEcho}\r\n${marker}next prompt`);
    const splitAt = redrawnEcho.length + Math.floor(marker.length / 2);
    let filter = createShellIntegrationEchoFilter("stream-nonce", "install");

    const first = filterShellIntegrationEcho(
      filter,
      combined.slice(0, splitAt),
    );
    expect(first.data).toHaveLength(0);
    expect(first.filter).toBeDefined();
    filter = first.filter!;

    const second = filterShellIntegrationEcho(filter, combined.slice(splitAt));
    expect(decoder.decode(second.data)).toBe(`${marker}next prompt`);
    expect(second.filter).toBeUndefined();
  });

  test("does not accept a marker created for another session", () => {
    const encoder = new TextEncoder();
    const filter = createShellIntegrationEchoFilter(
      "expected-nonce",
      "install",
    );
    const result = filterShellIntegrationEcho(
      filter,
      encoder.encode(
        `\r\u001b[2K\u001b]${FXSHELL_OSC_ID};FXShell;other-nonce;ready;bash\u0007`,
      ),
    );
    expect(result.data).toHaveLength(0);
    expect(result.filter).toBeDefined();
  });

  test("gates uninstallation output until its disabled marker", () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const marker = `\r\u001b[2K\u001b]${FXSHELL_OSC_ID};FXShell;disable-nonce;disabled;tty\u0007`;
    const filter = createShellIntegrationEchoFilter(
      "disable-nonce",
      "uninstall",
    );
    const result = filterShellIntegrationEcho(
      filter,
      encoder.encode(`internal uninstall command${marker}prompt`),
    );
    expect(decoder.decode(result.data)).toBe(`${marker}prompt`);
    expect(result.filter).toBeUndefined();
  });

  test("keeps only the bounded tail of a command result", () => {
    expect(boundedShellCommandOutput("ok\r\n")).toEqual({
      output: "ok",
      truncated: false,
    });
    const result = boundedShellCommandOutput(
      `prefix${"x".repeat(MAX_SHELL_COMMAND_RESULT_CHARS)}`,
    );
    expect(result.output).toHaveLength(MAX_SHELL_COMMAND_RESULT_CHARS);
    expect(result.output.startsWith("x")).toBe(true);
    expect(result.truncated).toBe(true);
  });
});
