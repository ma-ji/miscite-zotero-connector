/**
 * What a researcher sees of a sync: notifications, questions and the settings
 * pane, with the real English texts.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import hooks from "../src/hooks";
import {
  SyncEngine,
  SyncPausedError,
  type SyncOptions,
  type SyncResult,
} from "../src/modules/sync-engine";
import { httpError } from "./helpers/fake-server";
import { MockZoteroEnv } from "./helpers/zotero-mock";

const ID_PREFIX = "miscite-connector-";
const TEXTS = new Map(
  readFileSync(join(process.cwd(), "addon/locale/en-US/addon.ftl"), "utf8")
    .split("\n")
    .map((line): [string, string] => {
      const at = line.indexOf(" = ");
      return [line.slice(0, at), line.slice(at + 3)];
    }),
);

class LocalizationMock {
  formatMessagesSync([{ id, args }]: Array<{ id: string; args?: object }>) {
    const text = TEXTS.get(id.replace(ID_PREFIX, ""));
    assert.ok(text, `${id} has no text`);
    const values = new Map(Object.entries(args ?? {}));
    const value = text.replace(/\{ \$(\w+) \}/g, (_, name) => {
      assert.ok(values.has(name), `${id} needs $${name}`);
      return String(values.get(name));
    });
    return [{ value, attributes: null }];
  }
}

interface Timer {
  delay: number;
  repeating: boolean;
  run: () => void;
}

class ElementMock {
  textContent = "";
  disabled = false;
  private listeners = new Map<string, () => void>();
  addEventListener(type: string, listener: () => void): void {
    this.listeners.set(type, listener);
  }
  setAttribute(): void {}
  removeAttribute(): void {}
  click(): void {
    this.listeners.get("command")!();
  }
}

const settle = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

describe("What the user sees of a sync", () => {
  let env: MockZoteroEnv;
  let toasts: string[];
  let timers: Set<Timer>;
  let dialogs: unknown[][];
  let pressedButton: number;
  let openedUrls: string[];
  let observers: Map<string, () => void>;
  /** Stands in for the engine: what this sync finds, does or throws. */
  let engine: (options: SyncOptions) => Promise<Partial<SyncResult>>;

  const start = async (prefs: Record<string, unknown> = {}): Promise<void> => {
    for (const [key, value] of Object.entries(prefs)) env.setPref(key, value);
    await hooks.onStartup();
  };
  const syncNow = async (window?: object): Promise<string> => {
    toasts = [];
    await hooks.onPrefsEvent("sync", { window });
    assert.equal(toasts.length, 1);
    return toasts[0];
  };
  const inBackground = async (
    outcome: Partial<SyncResult> | Error,
  ): Promise<string[]> => {
    engine = async () => {
      if (outcome instanceof Error) throw outcome;
      return outcome;
    };
    toasts = [];
    Array.from(timers)
      .find((timer) => timer.repeating)!
      .run();
    await settle();
    return toasts;
  };
  const change = (key: string, value: unknown): void => {
    env.setPref(key, value);
    observers.get(`extensions.miscite-connector.${key}`)!();
  };
  const openPane = () => {
    const elements = new Map<string, ElementMock>();
    const window = {
      closed: false,
      addEventListener: () => {},
      document: {
        getElementById: (id: string) => {
          const key = id.replace("zotero-prefpane-miscite-connector-", "");
          if (!elements.has(key)) elements.set(key, new ElementMock());
          return elements.get(key);
        },
      },
    };
    hooks.onPrefsEvent("load", { window });
    return { window, element: (key: string) => elements.get(key)! };
  };

  beforeEach(() => {
    env = new MockZoteroEnv();
    env.installGlobals();
    env.setPref("showSyncNotifications", true);
    toasts = [];
    timers = new Set();
    dialogs = [];
    pressedButton = 1;
    openedUrls = [];
    observers = new Map();
    engine = async () => ({});

    const g = globalThis as Record<string, any>;
    Object.assign(g.Zotero, {
      PreferencePanes: { register: async () => {} },
      Notifier: { registerObserver: () => "id", unregisterObserver() {} },
      getMainWindow: () => ({}),
      getMainWindows: () => [],
      launchURL: (url: string) => openedUrls.push(url),
      logError() {},
    });
    Object.assign(g.Zotero.Prefs, {
      registerObserver(name: string, observer: () => void) {
        observers.set(name, observer);
        return Symbol(name);
      },
      unregisterObserver() {},
    });
    Object.assign(g.Components.interfaces, {
      nsITimer: { TYPE_REPEATING_SLACK: 1, TYPE_ONE_SHOT: 0 },
    });
    g.Components.classes["@mozilla.org/timer;1"] = {
      createInstance() {
        const timer: Timer = { delay: 0, repeating: false, run: () => {} };
        return {
          initWithCallback(
            { notify }: { notify: () => void },
            delay: number,
            type: number,
          ) {
            Object.assign(timer, { delay, repeating: type === 1, run: notify });
            timers.add(timer);
          },
          cancel: () => timers.delete(timer),
        };
      },
    };
    Object.assign(g.ztoolkit, {
      unregisterAll() {},
      ProgressWindow: class {
        createLine({ text }: { text: string }) {
          toasts.push(text);
          return { show() {} };
        }
      },
    });
    g.Localization = LocalizationMock;
    g.rootURI = "";
    g.addon = { data: { ztoolkit: g.ztoolkit }, hooks };
    g.Services = {
      prompt: {
        BUTTON_POS_0: 1,
        BUTTON_POS_1: 256,
        BUTTON_POS_2: 65536,
        BUTTON_TITLE_CANCEL: 2,
        BUTTON_TITLE_IS_STRING: 127,
        BUTTON_POS_1_DEFAULT: 16777216,
        confirmEx(...args: unknown[]) {
          dialogs.push(args);
          return pressedButton;
        },
      },
    };
    mock.method(
      SyncEngine.prototype,
      "sync",
      async (_api: unknown, options: SyncOptions): Promise<SyncResult> => ({
        created: 0,
        updated: 0,
        deleted: 0,
        errors: 0,
        heldDeletes: 0,
        awaitedItems: 0,
        awaitedDeletes: 0,
        duplicateTitles: [],
        failedTitles: [],
        ...(await engine(options)),
      }),
    );
  });

  afterEach(async () => {
    await hooks.onShutdown();
    mock.restoreAll();
  });

  it("explains a failed sync in plain words", async () => {
    await start();
    const offline = Object.assign(
      new Error("HTTP GET https://miscite.review/me failed: status code 0"),
      { status: 0 },
    );
    for (const [error, expected] of [
      [offline, /could not be reached\. Check your internet connection/],
      [httpError(401), /did not accept the API token\. Create a new token/],
      [httpError(429), /too many requests/],
      [httpError(503), /has a problem at the moment \(error 503\)/],
    ] as const) {
      engine = async () => {
        throw error;
      };
      const toast = await syncNow();
      assert.match(toast, expected);
      assert.doesNotMatch(toast, /HTTP|https:/);
    }
  });

  it("explains why a sync is paused and how to go on", async () => {
    await start();
    for (const [reason, expected] of [
      ["root-trashed", /folder is in the Trash\. Restore it to go on/],
      ["root-missing", /Click Sync Now .* to download your .* library again/],
      ["zotero-sync-first", /start it with the sync button in Zotero/],
      ["account-changed", /another miscite account\. Click Sync Now/],
    ] as const) {
      const [toast] = await inBackground(new SyncPausedError(reason));
      assert.match(toast, /^Sync is paused and nothing was changed\. /);
      assert.match(toast, expected);
    }
  });

  it("asks before many references are deleted, but only while the user is there", async () => {
    await start();
    const { window, element } = openPane();
    let answer: string | undefined;
    const ask = async ({ prompts }: SyncOptions) => {
      answer = await prompts?.confirmDeletes(30, "item", false);
      return { heldDeletes: answer === "keep" ? 0 : 30 };
    };
    engine = ask;
    for (const [button, expected] of [
      [0, "keep"],
      [1, "later"], // also when the dialog is closed
      [2, "delete"],
    ] as const) {
      pressedButton = button;
      element("sync-now").click();
      await settle();
      assert.equal(answer, expected);
    }
    const [parent, title, text, flags, ...buttons] = dialogs[0];
    assert.equal(parent, window);
    assert.equal(title, "Delete 30 reference(s) on miscite?");
    assert.match(String(text), /cannot be undone/);
    assert.ok(Number(flags) & 16777216, "Decide Later must be the default");
    assert.deepEqual(buttons.slice(0, 3), [
      "Bring Them Back",
      "Decide Later",
      "Delete on miscite",
    ]);

    dialogs = [];
    const [timer] = Array.from(timers).filter((t) => t.repeating);
    engine = ask;
    toasts = [];
    timer.run();
    await settle();
    assert.equal(answer, undefined);
    assert.equal(dialogs.length, 0);
    assert.match(element("sync-status").textContent, /30 deletion\(s\) wait/);
  });

  it("asks about many deleted PDFs in words of their own", async () => {
    await start();
    engine = async ({ prompts }) => {
      await prompts?.confirmDeletes(40, "file", false);
      return {};
    };
    await syncNow();
    const [[, title, text]] = dialogs;
    assert.equal(title, "Delete 40 attached file(s) on miscite?");
    assert.match(String(text), /^40 file\(s\) .* cannot be undone/);
  });

  it("says when deletes would take notes or PDFs along that Zotero does not have", async () => {
    await start();
    engine = async ({ prompts }) => {
      for (const hasUnseen of [false, true]) {
        await prompts?.confirmDeletes(1, "item", hasUnseen);
      }
      return {};
    };
    await syncNow();
    const [plain, unseen] = dialogs.map(([, , text]) => String(text));
    assert.doesNotMatch(plain, /notes or PDFs/);
    assert.match(unseen, /added notes or PDFs that Zotero does not have/);
  });

  it("asks before it uploads to another account", async () => {
    await start();
    let answer: boolean | undefined;
    engine = async ({ prompts }) => {
      answer = await prompts?.confirmAccountChange("new@example.com");
      return {};
    };
    await syncNow();
    assert.equal(answer, false);
    pressedButton = 0;
    await syncNow();
    assert.equal(answer, true);
    assert.match(String(dialogs[0][2]), /uploaded to new@example\.com/);
  });

  it("stays quiet in the background until there is something new to say", async () => {
    await start();
    assert.deepEqual(await inBackground({}), []);
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(await inBackground({ created: 1 }), [
        "Synced: 1 new, 0 updated, 0 deleted",
      ]);
    }
    for (const outcome of [
      httpError(503),
      { errors: 2, updated: 1 }, // the failed item is tried again every time
      { heldDeletes: 30 },
    ]) {
      assert.equal((await inBackground(outcome)).length, 1);
      assert.equal((await inBackground(outcome)).length, 0);
    }
    engine = async () => ({});
    await syncNow(); // always answers the user
    env.setPref("showSyncNotifications", false);
    assert.deepEqual(await inBackground({ created: 1 }), []);
  });

  it("reports references that are in Zotero twice once, and names them in the settings", async () => {
    await start();
    const { element } = openPane();
    const duplicateTitles = ["Trust", "Editorial", "Letter", "Reply"];
    assert.deepEqual(await inBackground({ duplicateTitles }), [
      "Synced: 0 new, 0 updated, 0 deleted." +
        " 4 reference(s) are in Zotero twice: the miscite settings say which.",
    ]);
    assert.deepEqual(await inBackground({ duplicateTitles }), []);
    assert.deepEqual(await inBackground({ duplicateTitles, created: 1 }), [
      "Synced: 1 new, 0 updated, 0 deleted",
    ]);
    assert.match(
      element("sync-status").textContent,
      /4 reference\(s\) .*: Trust; Editorial; Letter\. .* choose Merge Items/,
    );
    const more = [...duplicateTitles, "Obituary"];
    assert.equal((await inBackground({ duplicateTitles: more })).length, 1);
  });

  it("stops after a rejected token without changing the setting, and resumes with a new one", async () => {
    await start();
    for (let i = 0; i < 3; i++) await inBackground(httpError(401));
    assert.equal(env.getPref("autoSyncEnabled"), true);
    assert.equal(Array.from(timers).filter((t) => t.repeating).length, 0);

    change("apiToken", "another-token");
    assert.equal(Array.from(timers).filter((t) => t.repeating).length, 1);
  });

  it("resumes automatic sync when Sync Now works again", async () => {
    await start();
    for (let i = 0; i < 3; i++) await inBackground(httpError(401));
    engine = async () => ({});
    await syncNow();
    assert.equal(Array.from(timers).filter((t) => t.repeating).length, 1);
  });

  it("starts the first sync soon after the token was entered", async () => {
    await start({ apiToken: "" });
    assert.equal(timers.size, 0);
    let syncs = 0;
    engine = async () => {
      syncs++;
      return {};
    };
    for (const typed of ["m", "ms", "msc_token"]) change("apiToken", typed);

    const [first, ...others] = Array.from(timers).filter((t) => !t.repeating);
    assert.equal(others.length, 0);
    assert.ok(first.delay <= 15_000);
    first.run();
    await settle();
    assert.equal(syncs, 1);
  });

  it("shows progress, problems and the last completed sync in the settings", async () => {
    await start();
    const { element } = openPane();
    const status = () => element("sync-status").textContent;
    assert.equal(element("last-sync").textContent, "Last synced: Never");

    let during = "";
    engine = async ({ onProgress }) => {
      onProgress?.(250);
      during = status();
      return { errors: 2, failedTitles: ["Editorial", "Untitled"] };
    };
    await syncNow();
    assert.match(during, /250 references so far/);
    assert.match(status(), /2 error\(s\).*Editorial; Untitled/);
    const lastSynced = element("last-sync").textContent;
    assert.notEqual(lastSynced, "Last synced: Never");

    mock.timers.enable({ apis: ["Date"], now: Date.now() + 3_600_000 });
    await inBackground(httpError(401));
    mock.timers.reset();
    assert.match(status(), /did not accept the API token/);
    assert.equal(element("last-sync").textContent, lastSynced);

    // Not "up to date" while Zotero Sync still has to deliver something.
    await inBackground({ awaitedItems: 12 });
    assert.match(status(), /12 reference\(s\) .* turned on on both computers/);
    await inBackground({ awaitedDeletes: 3 });
    assert.match(status(), /3 delete\(s\) wait until Zotero's own sync/);

    element("open-account").click();
    assert.deepEqual(openedUrls, ["https://miscite.review/account#api-tokens"]);
  });
});
