import { config } from "../package.json";
import type { CancellableTimer } from "./addon";
import { extractHttpStatus } from "./modules/miscite-api";
import { isZoteroSyncRunning, SyncEngine } from "./modules/sync-engine";
import {
  createSyncPrompts,
  describeFailedSync,
  describeSync,
  hasNewDuplicates,
  isNews,
} from "./modules/sync-messages";
import {
  flushSyncState,
  getLastSyncStatus,
  handleDeleteNotification,
  initSyncState,
  setLastSyncStatus,
  type LastSyncStatus,
} from "./modules/sync-state";
import { getPref } from "./utils/prefs";
import { initLocale, getString } from "./utils/locale";
import { createZToolkit } from "./utils/ztoolkit";
import { registerPrefsScripts } from "./modules/preferences";

/** Long enough to finish typing or pasting an API token. */
const NEW_TOKEN_SYNC_DELAY_MS = 10_000;

interface SyncRequest {
  /** The user started this sync: always report back, and ask if need be. */
  forceNotify?: boolean;
  fullResync?: boolean;
  deferCount?: number;
  /** Settings window that the user clicked in. */
  window?: Window;
}

let syncEngine: SyncEngine | null = null;
let notifierID: string | false = false;
let prefObserverIDs: symbol[] = [];
let syncInProgress = false;
let syncedItemCount = 0;
let consecutiveAuthFailures = 0;

type SyncStateListener = () => void;
const syncStateListeners = new Set<SyncStateListener>();

export function isSyncInProgress(): boolean {
  return syncInProgress;
}

/** Number of references that the running sync has handled so far. */
export function getSyncedItemCount(): number {
  return syncedItemCount;
}

export function subscribeSyncState(listener: SyncStateListener): () => void {
  syncStateListeners.add(listener);
  return () => {
    syncStateListeners.delete(listener);
  };
}

function notifySyncStateListeners(): void {
  for (const listener of Array.from(syncStateListeners)) {
    try {
      listener();
    } catch {
      // Ignore listener errors from closed preference windows
    }
  }
}

export function cancelTimer(
  timer: CancellableTimer | number | null,
  isInterval: boolean,
): void {
  if (!timer) return;
  if (typeof timer === "object" && typeof timer.cancel === "function") {
    try {
      timer.cancel();
    } catch {
      // Ignore timer cancellation errors
    }
    return;
  }
  if (typeof timer === "number") {
    const win = Zotero.getMainWindow();
    if (isInterval) {
      win?.clearInterval(timer);
    } else {
      win?.clearTimeout(timer);
    }
  }
}

export function createBackgroundTimer(
  callback: () => void,
  delayMs: number,
  repeating: boolean,
): CancellableTimer | number | null {
  // Prefer XPCOM nsITimer so auto-sync survives closing all Zotero windows on
  // macOS (where the app keeps running without an open main window).
  try {
    const timerClass = (
      Components?.classes as Record<string, any> | undefined
    )?.["@mozilla.org/timer;1"];
    const timerIface = (
      Components?.interfaces as Record<string, any> | undefined
    )?.nsITimer;
    if (timerClass && timerIface) {
      const timer = timerClass.createInstance(timerIface);
      const timerType = repeating
        ? timerIface.TYPE_REPEATING_SLACK
        : timerIface.TYPE_ONE_SHOT;
      timer.initWithCallback({ notify: callback }, delayMs, timerType);
      return timer as CancellableTimer;
    }
  } catch {
    // Fall back to window timer below
  }

  const win = Zotero.getMainWindow();
  if (!win) return null;
  return repeating
    ? win.setInterval(callback, delayMs)
    : win.setTimeout(callback, delayMs);
}

async function onStartup() {
  await Promise.all([
    Zotero.initializationPromise,
    Zotero.unlockPromise,
    Zotero.uiReadyPromise,
  ]);

  initLocale();

  // Initialize external JSON sync-state file in the Zotero profile directory
  // (performing one-time migration from legacy Zotero.Prefs if needed) before
  // registering Notifier observers or starting auto-sync timers.
  await initSyncState();

  // Register preferences pane in Zotero Settings
  await Zotero.PreferencePanes.register({
    pluginID: config.addonID,
    src: rootURI + "content/preferences.xhtml",
    label: getString("prefs-title"),
  });

  syncEngine = new SyncEngine();

  // Register notifier to track deletions, trashing, and collection-item moves
  notifierID = Zotero.Notifier.registerObserver(
    {
      notify(
        event: string,
        type: string,
        ids: (string | number)[],
        extraData: Record<string, unknown>,
      ) {
        handleDeleteNotification(event, type, ids, extraData);
      },
    },
    ["item", "collection", "collection-item"],
    "miscite-connector",
  );

  _setupAutoSync();

  // Watch for auto-sync pref changes so toggling, interval edits, or entering
  // an API token take effect immediately without restarting Zotero.
  prefObserverIDs.push(
    Zotero.Prefs.registerObserver(
      `${config.prefsPrefix}.autoSyncEnabled`,
      () => _setupAutoSync(),
      true,
    ),
    Zotero.Prefs.registerObserver(
      `${config.prefsPrefix}.autoSyncInterval`,
      () => _setupAutoSync(),
      true,
    ),
    Zotero.Prefs.registerObserver(
      `${config.prefsPrefix}.apiToken`,
      () => {
        _setupAutoSync();
        // Do not keep a new user waiting for the first interval to pass.
        if (getPref("autoSyncEnabled") && _getTrimmedToken()) {
          _scheduleSync(NEW_TOKEN_SYNC_DELAY_MS);
        }
      },
      true,
    ),
  );

  await Promise.all(
    Zotero.getMainWindows().map((win) => onMainWindowLoad(win)),
  );

  addon.data.initialized = true;

  // Run an initial sync shortly after startup (if auto-sync is enabled
  // and an API token is configured).
  if (getPref("autoSyncEnabled") && _getTrimmedToken()) {
    _scheduleSync(5000);
  }
}

async function onMainWindowLoad(win: _ZoteroTypes.MainWindow): Promise<void> {
  if (!addon.data.ztoolkit) {
    addon.data.ztoolkit = createZToolkit();
  }

  win?.MozXULElement?.insertFTLIfNeeded?.(`${config.addonRef}-addon.ftl`);

  // Ensure auto-sync timer is active when reopening a window (e.g. on macOS)
  if (
    getPref("autoSyncEnabled") &&
    _getTrimmedToken() &&
    !addon.data.syncTimer
  ) {
    _setupAutoSync();
  }
}

async function onMainWindowUnload(_win: Window): Promise<void> {
  // Only unregister global toolkit helpers when the last main window closes,
  // not when closing a secondary window while another stays open.
  const remainingWindows =
    typeof Zotero.getMainWindows === "function"
      ? Zotero.getMainWindows().filter((w) => w !== _win)
      : [];
  if (remainingWindows.length === 0) {
    ztoolkit.unregisterAll();
  }
}

async function onFlushState(): Promise<void> {
  try {
    await flushSyncState();
  } catch (err) {
    ztoolkit.log(`Failed flushing sync state on shutdown: ${err}`);
  }
}

async function onShutdown(): Promise<void> {
  ztoolkit.unregisterAll();
  syncStateListeners.clear();

  if (notifierID) {
    Zotero.Notifier.unregisterObserver(notifierID);
    notifierID = false;
  }

  for (const sym of prefObserverIDs) {
    Zotero.Prefs.unregisterObserver(sym);
  }
  prefObserverIDs = [];

  cancelTimer(addon.data.startupTimer, false);
  addon.data.startupTimer = null;

  cancelTimer(addon.data.syncTimer, true);
  addon.data.syncTimer = null;

  await onFlushState();

  syncEngine = null;
  addon.data.alive = false;
  // @ts-expect-error - Plugin instance is not typed
  delete Zotero[config.addonInstance];
}

async function onPrefsEvent(type: string, data: { [key: string]: any }) {
  switch (type) {
    case "load":
      registerPrefsScripts(data.window);
      break;
    case "sync":
      await _triggerSync({ forceNotify: true, window: data.window });
      break;
    case "fullSync":
      await _resetAndSync(data.window);
      break;
    default:
      return;
  }
}

function _getTrimmedToken(): string {
  return ((getPref("apiToken") as string) || "").trim();
}

function _setupAutoSync(): void {
  cancelTimer(addon.data.syncTimer, true);
  addon.data.syncTimer = null;

  const enabled = Boolean(getPref("autoSyncEnabled"));
  const intervalMin = Number(getPref("autoSyncInterval")) || 15;

  if (!enabled) return;

  // Reset auth-failure counter whenever settings change so the user gets
  // a full 3 retry attempts after fixing their token.
  consecutiveAuthFailures = 0;
  if (!_getTrimmedToken()) return; // Safe no-op until API token is configured

  addon.data.syncTimer = createBackgroundTimer(
    () => {
      _triggerSync();
    },
    intervalMin * 60 * 1000,
    true,
  );
  if (addon.data.syncTimer) {
    ztoolkit.log(`Auto sync enabled: every ${intervalMin} minutes`);
  }
}

/** Run one sync after a delay. A later call replaces an earlier one. */
function _scheduleSync(delayMs: number, request: SyncRequest = {}): void {
  cancelTimer(addon.data.startupTimer, false);
  addon.data.startupTimer = createBackgroundTimer(
    () => {
      addon.data.startupTimer = null;
      _triggerSync(request);
    },
    delayMs,
    false,
  );
}

async function _resetAndSync(window?: Window): Promise<void> {
  if (syncInProgress) {
    ztoolkit.log("Sync already in progress; skipping Full Re-sync.");
    _showToast(getString("sync-already-running"), 4000);
    return;
  }
  if (!_getTrimmedToken()) {
    _showToast(getString("sync-no-token"), 5000);
    return;
  }
  ztoolkit.log(
    "Starting safe Full Re-sync (preserving keymaps, 3-way snapshots & pending local deletes)...",
  );
  await flushSyncState();
  await _triggerSync({ forceNotify: true, fullResync: true, window });
  await flushSyncState();
}

export function showToast(text: string, closeMs: number): boolean {
  // Skip toast when no main window is open (e.g. background nsITimer sync on
  // macOS with all windows closed) so ProgressWindow never throws.
  if (typeof Zotero.getMainWindow === "function" && !Zotero.getMainWindow()) {
    return false;
  }
  try {
    const progressWin = new ztoolkit.ProgressWindow(config.addonName, {
      closeOnClick: true,
      closeTime: closeMs,
    });
    progressWin.createLine({ text, type: "default" }).show(closeMs);
    return true;
  } catch (err) {
    ztoolkit.log(`Failed to display sync notification toast: ${err}`);
    return false;
  }
}

function _showToast(text: string, closeMs: number): void {
  showToast(text, closeMs);
}

async function _triggerSync(opts: SyncRequest = {}): Promise<void> {
  if (!syncEngine) return;
  if (!_getTrimmedToken()) {
    ztoolkit.log("API token is not configured; skipping sync.");
    if (opts.forceNotify) {
      _showToast(getString("sync-no-token"), 5000);
    }
    return;
  }
  if (syncInProgress) {
    ztoolkit.log("Sync already in progress, skipping.");
    if (opts.forceNotify) {
      _showToast(getString("sync-already-running"), 4000);
    }
    return;
  }
  // Avoid racing with Zotero's built-in Sync on background/startup triggers
  // (defer up to 4 times x 15s = 60s so Zotero Sync settles first).
  const deferCount = opts.deferCount ?? 0;
  if (!opts.forceNotify && isZoteroSyncRunning() && deferCount < 4) {
    ztoolkit.log(
      `Zotero Sync in progress; deferring miscite sync by 15s` +
        ` (attempt ${deferCount + 1}/4)`,
    );
    _scheduleSync(15_000, { ...opts, deferCount: deferCount + 1 });
    return;
  }
  syncInProgress = true;
  syncedItemCount = 0;
  notifySyncStateListeners();
  const previous = getLastSyncStatus();
  let status: LastSyncStatus;
  try {
    ztoolkit.log(
      opts.fullResync ? "Starting safe Full Re-sync..." : "Starting sync...",
    );
    const result = await syncEngine.sync(undefined, {
      fullResync: Boolean(opts.fullResync),
      prompts: opts.forceNotify ? createSyncPrompts(opts.window) : undefined,
      onProgress: (count) => {
        syncedItemCount = count;
        notifySyncStateListeners();
      },
    });
    consecutiveAuthFailures = 0; // reset on success
    // Auto-sync may have stopped on a rejected token that works again.
    if (syncEngine && !addon.data.syncTimer) _setupAutoSync();
    status = {
      at: new Date().toISOString(),
      ok: result.errors === 0,
      created: result.created,
      updated: result.updated,
      deleted: result.deleted,
      errors: result.errors,
      failedTitles: result.failedTitles.slice(0, 3),
      held: result.heldDeletes,
      awaited: result.awaitedItems,
      awaitedDeletes: result.awaitedDeletes,
      duplicates: result.duplicateTitles.length,
      duplicateTitles: result.duplicateTitles.slice(0, 3),
    };
    ztoolkit.log(
      `Sync complete: ${result.created} created, ` +
        `${result.updated} updated, ` +
        `${result.deleted} deleted` +
        (result.errors > 0 ? `, ${result.errors} errors` : ""),
    );
  } catch (err: any) {
    Zotero.logError(err instanceof Error ? err : new Error(String(err)));
    status = {
      at: previous?.at ?? "",
      ok: false,
      created: 0,
      updated: 0,
      deleted: 0,
      errors: 1,
      message: describeFailedSync(err),
    };

    // Only HTTP 401 indicates an invalid/expired API token (403 indicates a
    // resource permission error such as attempting to modify a system folder).
    // Stop asking until the token changes or Zotero restarts, but leave the
    // user's own setting alone: nobody would think of switching it on again.
    if (extractHttpStatus(err) === 401 && ++consecutiveAuthFailures >= 3) {
      ztoolkit.log("Pausing auto-sync: the API token was rejected repeatedly.");
      cancelTimer(addon.data.syncTimer, true);
      addon.data.syncTimer = null;
    }
  } finally {
    syncInProgress = false;
  }
  setLastSyncStatus(status);
  notifySyncStateListeners();
  if (
    opts.forceNotify ||
    (getPref("showSyncNotifications") && isNews(status, previous))
  ) {
    const isRead = status.ok && !hasNewDuplicates(status, previous);
    _showToast(describeSync(status, previous), isRead ? 4000 : 8000);
  }
}

export default {
  onStartup,
  onShutdown,
  onFlushState,
  onMainWindowLoad,
  onMainWindowUnload,
  onPrefsEvent,
};
