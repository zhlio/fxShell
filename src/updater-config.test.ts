import { describe, expect, test } from "bun:test";
import packageMetadata from "../package.json";
import tauriConfig from "../src-tauri/tauri.conf.json";
import linuxConfig from "../src-tauri/tauri.linux.conf.json";
import macosConfig from "../src-tauri/tauri.macos.conf.json";
import windowsConfig from "../src-tauri/tauri.windows.conf.json";
import {
  applicationUpdater,
  checkForApplicationUpdateOnStartup,
} from "./app-updater";

describe("fxshell desktop configuration", () => {
  test("uses its own application identity on each platform", () => {
    expect(packageMetadata.name).toBe("fxshell");
    expect(tauriConfig.productName).toBe(packageMetadata.name);
    expect(tauriConfig.identifier).toBe("io.github.zhlio.fxshell");
    for (const config of [tauriConfig, linuxConfig, macosConfig, windowsConfig]) {
      expect(config.app.windows.find((w) => w.label === "main")?.title).toBe(
        tauriConfig.productName,
      );
    }
  });

  test("declares the previous Debian package as a conflicting replacement", () => {
    const deb = tauriConfig.bundle.linux.deb;
    expect(deb.conflicts).toContain("fx-shell");
    expect(deb.replaces).toContain("fx-shell");
  });

  test("includes the NSIS migration for the previous default install directory", async () => {
    const hooks = windowsConfig.bundle.windows.nsis.installerHooks;
    const script = await Bun.file(`src-tauri/${hooks}`).text();
    expect(script).toContain(`$LOCALAPPDATA\\${tauriConfig.productName}`);
    expect(script).toContain("MUI_CUSTOMFUNCTION_GUIINIT");
  });

  test("ships without an update channel or signing artifacts", async () => {
    expect(tauriConfig.plugins).not.toHaveProperty("updater");
    expect(tauriConfig.bundle.createUpdaterArtifacts).toBe(false);
    expect(applicationUpdater.canInstallUpdates).toBe(false);
    expect(applicationUpdater.canTestRoutes).toBe(false);
    expect(await checkForApplicationUpdateOnStartup()).toBeNull();
    await expect(applicationUpdater.checkForUpdate()).rejects.toThrow("已停用");
    await expect(applicationUpdater.testRoute({ route: "auto" })).rejects.toThrow(
      "已停用",
    );
  });
});
