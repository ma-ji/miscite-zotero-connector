/**
 * What a sync tells the user and asks them. The notification, the settings
 * pane and the dialogs all take their words from here.
 */
import { getString } from "../utils/locale";
import { extractHttpStatus, isNetworkOrTimeoutError } from "./miscite-api";
import { SyncPausedError, type SyncPrompts } from "./sync-engine";
import type { LastSyncStatus } from "./sync-state";

/** The settings window while it is open, otherwise the main window. */
export function getDialogParent(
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

/** Say what is wrong and what the user can do, not which request failed. */
export function describeError(err: unknown): string {
  const status = extractHttpStatus(err);
  if (status === 401) return getString("error-token");
  if (status === 429) return getString("error-busy");
  if (status !== null && status >= 500) {
    return getString("error-server", { args: { status } });
  }
  if (status === null && isNetworkOrTimeoutError(err)) {
    return getString("error-offline");
  }
  return err instanceof Error ? err.message : String(err);
}

/** The message for a sync that did not run through. */
export function describeFailedSync(err: unknown): string {
  if (err instanceof SyncPausedError) {
    const reason = getString(`paused-${err.reason}`);
    return getString("sync-paused", { args: { reason } });
  }
  return getString("sync-failed", { args: { error: describeError(err) } });
}

/** Whether this sync found references in Zotero twice that were not before. */
export function hasNewDuplicates(
  status: LastSyncStatus,
  previous: LastSyncStatus | null,
): boolean {
  return (status.duplicates ?? 0) > (previous?.duplicates ?? 0);
}

/** The notification text for a finished sync. */
export function describeSync(
  status: LastSyncStatus,
  previous: LastSyncStatus | null,
): string {
  const { created, updated, deleted, errors, held, message } = status;
  if (message) return message;
  if (held) return getString("sync-held", { args: { count: held } });
  if (errors > 0) {
    return getString("sync-complete-with-errors", {
      args: { created, updated, deleted, errors },
    });
  }
  return hasNewDuplicates(status, previous)
    ? getString("sync-complete-with-duplicates", {
        args: { created, updated, deleted, count: status.duplicates! },
      })
    : getString("sync-complete", { args: { created, updated, deleted } });
}

/**
 * Whether a background sync has something to say. It runs every few minutes,
 * so it reports changes, but the same problem only once.
 */
export function isNews(
  status: LastSyncStatus,
  previous: LastSyncStatus | null,
): boolean {
  if (status.ok && !status.held) {
    return (
      status.created + status.updated + status.deleted > 0 ||
      hasNewDuplicates(status, previous)
    );
  }
  return (
    !previous ||
    describeSync(status, previous) !== describeSync(previous, previous)
  );
}

/** Dialogs for a sync that the user has started. */
export function createSyncPrompts(prefWin?: Window): SyncPrompts {
  return {
    async confirmDeletes(count, kind, hasUnseen) {
      const { prompt } = Services;
      const text = kind === "file" ? "confirm-file-deletes" : "confirm-deletes";
      const button = prompt.confirmEx(
        getDialogParent(prefWin),
        getString(`${text}-title`, { args: { count } }),
        getString(`${text}-message`, { args: { count } }) +
          (hasUnseen ? `\n\n${getString("confirm-deletes-unseen")}` : ""),
        prompt.BUTTON_POS_0! * prompt.BUTTON_TITLE_IS_STRING! +
          prompt.BUTTON_POS_1! * prompt.BUTTON_TITLE_IS_STRING! +
          prompt.BUTTON_POS_2! * prompt.BUTTON_TITLE_IS_STRING! +
          prompt.BUTTON_POS_1_DEFAULT!,
        getString("confirm-deletes-keep"),
        getString("confirm-deletes-later"),
        getString("confirm-deletes-delete"),
        "",
        { value: false },
      );
      // Closing the dialog counts as button 1.
      return button === 0 ? "keep" : button === 2 ? "delete" : "later";
    },

    async confirmAccountChange(email) {
      const { prompt } = Services;
      const button = prompt.confirmEx(
        getDialogParent(prefWin),
        getString("confirm-account-title"),
        getString("confirm-account-message", { args: { email } }),
        prompt.BUTTON_POS_0! * prompt.BUTTON_TITLE_IS_STRING! +
          prompt.BUTTON_POS_1! * prompt.BUTTON_TITLE_CANCEL! +
          prompt.BUTTON_POS_1_DEFAULT!,
        getString("confirm-account-switch"),
        "",
        "",
        "",
        { value: false },
      );
      return button === 0;
    },
  };
}
