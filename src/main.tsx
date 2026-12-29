import React from "react";
import ReactDOM from "react-dom/client";
import "@arco-design/web-react/dist/css/arco.css";
import "./App.css";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import ApplicationErrorBoundary from "./components/ApplicationErrorBoundary";
import { ensureInitialized } from "./config-database";
import { installGlobalDiagnostics } from "./diagnostics";
import { installSelectAllShortcuts } from "./select-all-shortcut";
import { windowViewFromContext } from "./window-view";
import { initializeAppearance } from "./appearance";

async function startApplication() {
  const windowLabel = isTauri() ? getCurrentWindow().label : null;
  if (windowLabel === "legacy-import") {
    if (import.meta.env.PROD) {
      const { completeLegacyImport } = await import("./legacy-migration");
      await completeLegacyImport();
    }
    return;
  }

  initializeAppearance();
  installGlobalDiagnostics();
  installSelectAllShortcuts();

  if (isTauri()) {
    document.addEventListener("contextmenu", (event) => event.preventDefault());
  }

  const view = windowViewFromContext({ windowLabel });
  if (
    import.meta.env.PROD &&
    (windowLabel === "main" || windowLabel === "settings")
  ) {
    // Initial state in the workspace reads group expansion and cloud settings
    // synchronously, so finish the first-run import before mounting either view.
    await ensureInitialized().catch(() => {
      // The regular configuration readers report database errors in the UI.
    });
  }

  const RootView = React.lazy(
    view === "settings"
      ? () => import("./components/SettingsWindow")
      : view === "shortcuts"
        ? () => import("./components/ShortcutGuideWindow")
        : () => import("./App"),
  );

  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <ApplicationErrorBoundary>
        <React.Suspense fallback={null}>
          <RootView />
        </React.Suspense>
      </ApplicationErrorBoundary>
    </React.StrictMode>,
  );
}

void startApplication();
