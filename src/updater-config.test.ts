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

describe("FXShell desktop configuration", () => {
  test("uses its own application identity on each platform", () => {
    expect(packageMetadata.name).toBe("fxshell");
    expect(tauriConfig.productName).toBe("FXShell");
    expect(tauriConfig.identifier).toBe("io.github.zhlio.fxshell");
    for (const config of [tauriConfig, linuxConfig, macosConfig, windowsConfig]) {
      expect(config.app.windows.find((w) => w.label === "main")?.title).toBe(
        tauriConfig.productName,
      );
    }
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
