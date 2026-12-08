import { MisciteApiClient } from "./miscite-api";
import { getLastSyncStatus, getPref } from "./sync-state";
import { isSyncInProgress, subscribeSyncState } from "../hooks";
import { getString } from "../utils/locale";
import { config } from "../../package.json";

export function registerPrefsScripts(_win: Window): void {
  const doc = _win.document;
  const prefix = `zotero-prefpane-${config.addonRef}`;

  const testBtn = doc.getElementById(`${prefix}-test-connection`);
  if (testBtn) {
    testBtn.addEventListener("command", () => {
      onTestConnection(_win);
    });
  }

  const syncBtn = doc.getElementById(`${prefix}-sync-now`) as
    | (HTMLElement & { disabled?: boolean })
    | null;
  if (syncBtn) {
    syncBtn.addEventListener("command", () => {
      addon.hooks.onPrefsEvent("sync", {});
    });
  }

  const fullSyncBtn = doc.getElementById(`${prefix}-full-resync`) as
    | (HTMLElement & { disabled?: boolean })
    | null;
  if (fullSyncBtn) {
    fullSyncBtn.addEventListener("command", () => {
      addon.hooks.onPrefsEvent("fullSync", {});
    });
  }

  const lastSyncEl = doc.getElementById(`${prefix}-last-sync`);
  const statusEl = doc.getElementById(`${prefix}-sync-status`);

  const renderStatus = (): void => {
    const busy = isSyncInProgress();
    if (syncBtn) syncBtn.disabled = busy;
    if (fullSyncBtn) fullSyncBtn.disabled = busy;

    const status = getLastSyncStatus();
    if (lastSyncEl) {
      if (status?.at) {
        const parsed = new Date(status.at);
        const formatted = isNaN(parsed.getTime())
          ? status.at
          : parsed.toLocaleString();
        lastSyncEl.textContent = getString("status-last-sync", {
          args: { time: formatted },
        });
      } else {
        lastSyncEl.textContent = getString("status-never-synced");
      }
    }

    if (statusEl) {
      if (busy) {
        statusEl.textContent = getString("status-syncing");
        statusEl.removeAttribute("style");
      } else if (!status) {
        statusEl.textContent = "";
        statusEl.removeAttribute("style");
      } else if (status.ok) {
        statusEl.textContent = getString("status-ok", {
          args: {
            created: status.created,
            updated: status.updated,
            deleted: status.deleted,
          },
        });
        statusEl.removeAttribute("style");
      } else if (status.message) {
        statusEl.textContent = getString("status-failed", {
          args: { error: status.message },
        });
        statusEl.setAttribute("style", "color: #b91c1c; font-weight: 600;");
      } else {
        statusEl.textContent = getString("status-errors", {
          args: { errors: status.errors },
        });
        statusEl.setAttribute("style", "color: #b91c1c; font-weight: 600;");
      }
    }
  };

  renderStatus();
  const unsubscribe = subscribeSyncState(renderStatus);
  _win.addEventListener("unload", unsubscribe, { once: true });
}

function _getAlertParentWindow(
  prefWin?: Window,
): Parameters<typeof Services.prompt.alert>[0] {
  if (prefWin && !(prefWin as Window & { closed?: boolean }).closed) {
    return prefWin as unknown as Parameters<typeof Services.prompt.alert>[0];
  }
  if (
    typeof Zotero !== "undefined" &&
    typeof Zotero.getMainWindow === "function"
  ) {
    const mainWin = Zotero.getMainWindow();
    if (mainWin) {
      return mainWin as unknown as Parameters<typeof Services.prompt.alert>[0];
    }
  }
  return Services.wm.getMostRecentWindow("navigator:browser");
}

async function onTestConnection(prefWin?: Window): Promise<void> {
  const token = ((getPref("apiToken") as string) || "").trim();
  if (!token) {
    Services.prompt.alert(
      _getAlertParentWindow(prefWin),
      getString("connection-failed-title"),
      getString("connection-no-token"),
    );
    return;
  }

  try {
    const api = new MisciteApiClient();
    const result = await api.testConnection();
    ztoolkit.log(`Connection successful: ${result.email}`);

    Services.prompt.alert(
      _getAlertParentWindow(prefWin),
      getString("connection-success-title"),
      getString("connection-success-message", {
        args: { email: result.email },
      }),
    );
  } catch (err) {
    ztoolkit.log(`Connection test failed: ${err}`);

    Services.prompt.alert(
      _getAlertParentWindow(prefWin),
      getString("connection-failed-title"),
      getString("connection-failed-message", {
        args: { error: err instanceof Error ? err.message : String(err) },
      }),
    );
  }
}
