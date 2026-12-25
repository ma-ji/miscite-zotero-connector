import { MisciteApiClient } from "./miscite-api";
import { describeError, getDialogParent } from "./sync-messages";
import { getLastSyncStatus, getPref } from "./sync-state";
import {
  getSyncedItemCount,
  isSyncInProgress,
  subscribeSyncState,
} from "../hooks";
import { getString } from "../utils/locale";
import { config } from "../../package.json";

const ACCOUNT_URL = "https://miscite.review/account#api-tokens";
const ATTENTION_STYLE = "color: #b91c1c; font-weight: 600;";

export function registerPrefsScripts(_win: Window): void {
  const doc = _win.document;
  const prefix = `zotero-prefpane-${config.addonRef}`;

  doc
    .getElementById(`${prefix}-open-account`)
    ?.addEventListener("command", () => Zotero.launchURL(ACCOUNT_URL));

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
      addon.hooks.onPrefsEvent("sync", { window: _win });
    });
  }

  const fullSyncBtn = doc.getElementById(`${prefix}-full-resync`) as
    | (HTMLElement & { disabled?: boolean })
    | null;
  if (fullSyncBtn) {
    fullSyncBtn.addEventListener("command", () => {
      addon.hooks.onPrefsEvent("fullSync", { window: _win });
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
        const count = getSyncedItemCount();
        statusEl.textContent =
          count > 0
            ? getString("status-syncing-count", { args: { count } })
            : getString("status-syncing");
        statusEl.removeAttribute("style");
      } else if (!status) {
        statusEl.textContent = "";
        statusEl.removeAttribute("style");
      } else if (status.message) {
        statusEl.textContent = getString("status-message", {
          args: { message: status.message },
        });
        statusEl.setAttribute("style", ATTENTION_STYLE);
      } else if (status.held) {
        statusEl.textContent = getString("status-held", {
          args: { count: status.held },
        });
        statusEl.setAttribute("style", ATTENTION_STYLE);
      } else if (status.ok && status.awaited) {
        statusEl.textContent = getString("status-awaited", {
          args: { count: status.awaited },
        });
        statusEl.removeAttribute("style");
      } else if (status.ok && status.awaitedDeletes) {
        statusEl.textContent = getString("status-awaited-deletes", {
          args: { count: status.awaitedDeletes },
        });
        statusEl.removeAttribute("style");
      } else if (status.ok && status.duplicates) {
        statusEl.textContent = getString("status-duplicates", {
          args: {
            count: status.duplicates,
            titles: status.duplicateTitles?.join("; ") ?? "",
          },
        });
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
      } else {
        const { errors, failedTitles } = status;
        statusEl.textContent = failedTitles?.length
          ? getString("status-errors-titles", {
              args: { errors, titles: failedTitles.join("; ") },
            })
          : getString("status-errors", { args: { errors } });
        statusEl.setAttribute("style", ATTENTION_STYLE);
      }
    }
  };

  renderStatus();
  const unsubscribe = subscribeSyncState(renderStatus);
  _win.addEventListener("unload", unsubscribe, { once: true });
}

async function onTestConnection(prefWin?: Window): Promise<void> {
  const token = ((getPref("apiToken") as string) || "").trim();
  if (!token) {
    Services.prompt.alert(
      getDialogParent(prefWin),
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
      getDialogParent(prefWin),
      getString("connection-success-title"),
      getString("connection-success-message", {
        args: { email: result.email },
      }),
    );
  } catch (err) {
    ztoolkit.log(`Connection test failed: ${err}`);

    Services.prompt.alert(
      getDialogParent(prefWin),
      getString("connection-failed-title"),
      describeError(err),
    );
  }
}
