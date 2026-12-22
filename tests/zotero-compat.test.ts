import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { cancelTimer, createBackgroundTimer, showToast } from "../src/hooks";
import { registerPrefsScripts } from "../src/modules/preferences";
import { MockZoteroEnv } from "./helpers/zotero-mock";

const REPO_ROOT = resolve(process.cwd());

function collectTsFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectTsFiles(full));
    } else if (entry.name.endsWith(".ts")) {
      files.push(full);
    }
  }
  return files;
}

function extractFtlKeys(content: string): string[] {
  return content
    .split(/\r?\n/)
    .map((line) => line.match(/^([a-zA-Z0-9_-]+)\s*=/)?.[1])
    .filter((key): key is string => Boolean(key))
    .sort();
}

describe("Zotero 7–10 compatibility contracts and runtime guards", () => {
  let env: MockZoteroEnv;

  beforeEach(() => {
    env = new MockZoteroEnv();
    env.installGlobals();
  });

  it("declares manifest compatibility across Zotero 7, 8, 9, and 10", () => {
    const manifest = JSON.parse(
      readFileSync(join(REPO_ROOT, "addon", "manifest.json"), "utf8"),
    ) as {
      manifest_version: number;
      applications?: {
        zotero?: {
          strict_min_version?: string;
          strict_max_version?: string;
        };
      };
    };

    assert.equal(manifest.manifest_version, 2);
    const zoteroApp = manifest.applications?.zotero;
    assert.ok(zoteroApp, "applications.zotero must be declared");
    assert.equal(zoteroApp.strict_min_version, "6.999");
    assert.equal(zoteroApp.strict_max_version, "10.*");
  });

  it("uses allowUnsafeURL subscript loading in bootstrap.js without legacy JSM imports", () => {
    const bootstrap = readFileSync(
      join(REPO_ROOT, "addon", "bootstrap.js"),
      "utf8",
    );
    assert.match(bootstrap, /loadSubScriptWithOptions/);
    assert.match(bootstrap, /allowUnsafeURL:\s*true/);
    assert.doesNotMatch(bootstrap, /ChromeUtils\.import\s*\(/);
    assert.doesNotMatch(bootstrap, /Services\.jsm/);
  });

  it("keeps en-US and zh-CN Fluent locale files and keys in exact parity", () => {
    const localeRoot = join(REPO_ROOT, "addon", "locale");
    const enFiles = readdirSync(join(localeRoot, "en-US"))
      .filter((f) => f.endsWith(".ftl"))
      .sort();
    const zhFiles = readdirSync(join(localeRoot, "zh-CN"))
      .filter((f) => f.endsWith(".ftl"))
      .sort();

    assert.deepEqual(enFiles, ["addon.ftl", "preferences.ftl"]);
    assert.deepEqual(zhFiles, enFiles);

    for (const file of enFiles) {
      const enKeys = extractFtlKeys(
        readFileSync(join(localeRoot, "en-US", file), "utf8"),
      );
      const zhKeys = extractFtlKeys(
        readFileSync(join(localeRoot, "zh-CN", file), "utf8"),
      );
      assert.deepEqual(zhKeys, enKeys, `Locale key mismatch in ${file}`);
    }
  });

  it("binds only declared prefs in preferences.xhtml and guards onload hook access", () => {
    const prefsJs = readFileSync(join(REPO_ROOT, "addon", "prefs.js"), "utf8");
    const declaredPrefs = new Set(
      Array.from(prefsJs.matchAll(/pref\(\s*"([^"]+)"/g), (m) => m[1]),
    );
    const xhtml = readFileSync(
      join(REPO_ROOT, "addon", "content", "preferences.xhtml"),
      "utf8",
    );

    assert.match(
      xhtml,
      /Zotero\.__addonInstance__\?\.hooks\.onPrefsEvent\('load'/,
    );
    for (const match of xhtml.matchAll(/preference="([^"]+)"/g)) {
      assert.ok(
        declaredPrefs.has(match[1]),
        `preferences.xhtml references undeclared pref "${match[1]}"`,
      );
    }
    // Large sync-state maps live in external miscite-connector-state.json, NOT addon/prefs.js
    for (const removedPref of [
      "fileKeyMap",
      "itemKeyMap",
      "itemSyncSnapshot",
      "collectionKeyMap",
      "deleteQueue",
    ]) {
      assert.equal(
        declaredPrefs.has(removedPref),
        false,
        `addon/prefs.js must not declare migrated sync-state pref "${removedPref}"`,
      );
    }
  });

  it("avoids removed Zotero 10 APIs and dangerous zotero:// protocol handlers in src/", () => {
    const forbiddenPatterns: Array<[RegExp, string]> = [
      [/getSelectedCollection\s*\(/, "Zotero 10 removed getSelectedCollection"],
      [/getSelectedLibraryID\s*\(/, "Zotero 10 removed getSelectedLibraryID"],
      [/getCollectionTreeRow\s*\(/, "Zotero 10 removed getCollectionTreeRow"],
      [/\bCookieSandbox\b/, "Zotero 10 removed Zotero.CookieSandbox"],
      [/\bfulltextWord\b/, "Zotero 10 removed fulltextWord search condition"],
      [/Zotero\.spawn\s*\(/, "Zotero 8 removed Zotero.spawn"],
      [/ChromeUtils\.import\s*\(/, "Zotero 8 removed ChromeUtils.import"],
      [/zotero:\/\/ztoolkit-debug/, "Zotero 10.0.8 blocks ztoolkit-debug URI"],
      [/zotero:\/\/plugin/, "Zotero 10.0.8 blocks plugin bridge URI"],
    ];

    for (const filePath of collectTsFiles(join(REPO_ROOT, "src"))) {
      const content = readFileSync(filePath, "utf8");
      for (const [pattern, reason] of forbiddenPatterns) {
        assert.doesNotMatch(
          content,
          pattern,
          `${filePath} must not use forbidden pattern (${reason})`,
        );
      }
    }
  });

  it("never calls non-Tx Zotero DB write methods outside Zotero.DB.executeTransaction in src/", () => {
    const alwaysForbidden: Array<[RegExp, string]> = [
      [/\.save\s*\(/, "use saveTx() instead of non-Tx save()"],
      [/\.erase\s*\(/, "use eraseTx() instead of non-Tx erase()"],
      [
        /Zotero\.Items\.trash\s*\(/,
        "use Zotero.Items.trashTx() instead of non-Tx trash()",
      ],
      [
        /Zotero\.Items\.erase\s*\(/,
        "use eraseTx() instead of non-Tx Zotero.Items.erase()",
      ],
      [
        /Zotero\.Collections\.erase\s*\(/,
        "use eraseTx() instead of non-Tx Zotero.Collections.erase()",
      ],
      [
        /\.removeItems?\s*\(/,
        "Collection.removeItem(s) requires Zotero.DB.executeTransaction",
      ],
    ];

    for (const filePath of collectTsFiles(join(REPO_ROOT, "src"))) {
      const content = readFileSync(filePath, "utf8");
      for (const [pattern, reason] of alwaysForbidden) {
        assert.doesNotMatch(
          content,
          pattern,
          `${filePath} violates Zotero transaction rule (${reason})`,
        );
      }
      if (!filePath.endsWith(join("modules", "library.ts"))) {
        assert.doesNotMatch(
          content,
          /\.addItems?\s*\(/,
          `${filePath} must use addItemsToCollection() from library.ts (wrapped in Zotero.DB.executeTransaction) instead of direct col.addItem(s)()`,
        );
      } else {
        assert.match(
          content,
          /Zotero\.DB\.executeTransaction\s*\(/,
          "library.ts must wrap col.addItem(s) inside Zotero.DB.executeTransaction()",
        );
      }
    }
  });

  it("creates and cancels XPCOM nsITimer when available and falls back to main window timers", () => {
    let initArgs: { delay: number; type: number } | null = null;
    let cancelled = false;
    const g = globalThis as Record<string, any>;
    g.Components = {
      ...g.Components,
      interfaces: {
        ...g.Components.interfaces,
        nsITimer: {
          TYPE_REPEATING_SLACK: 1,
          TYPE_ONE_SHOT: 0,
        },
      },
      classes: {
        ...g.Components.classes,
        "@mozilla.org/timer;1": {
          createInstance() {
            return {
              initWithCallback(
                _cb: { notify: () => void },
                delay: number,
                type: number,
              ) {
                initArgs = { delay, type };
              },
              cancel() {
                cancelled = true;
              },
            };
          },
        },
      },
    };

    const xpcomTimer = createBackgroundTimer(() => {}, 60_000, true);
    assert.ok(xpcomTimer && typeof xpcomTimer === "object");
    assert.deepEqual(initArgs, { delay: 60_000, type: 1 });
    cancelTimer(xpcomTimer, true);
    assert.equal(cancelled, true);

    // Fallback when nsITimer is unavailable
    delete g.Components.classes["@mozilla.org/timer;1"];
    let clearedId: number | null = null;
    g.Zotero.getMainWindow = () => ({
      setTimeout: () => 42,
      clearTimeout: (id: number) => {
        clearedId = id;
      },
      setInterval: () => 99,
      clearInterval: () => {},
    });
    const fallbackTimer = createBackgroundTimer(() => {}, 5000, false);
    assert.equal(fallbackTimer, 42);
    cancelTimer(fallbackTimer, false);
    assert.equal(clearedId, 42);

    // No main window and no nsITimer -> returns null cleanly
    g.Zotero.getMainWindow = () => null;
    assert.equal(
      createBackgroundTimer(() => {}, 5000, true),
      null,
    );
  });

  it("skips showToast safely when no main window is open and catches ProgressWindow errors", () => {
    const g = globalThis as Record<string, any>;
    let constructed = 0;
    let shownWith: number | undefined;

    g.ztoolkit = {
      log(...args: unknown[]) {
        env.logs.push(args);
      },
      ProgressWindow: class {
        constructor() {
          constructed++;
        }
        createLine() {
          return this;
        }
        show(ms?: number) {
          shownWith = ms;
          return this;
        }
      },
    };

    // Windowless macOS state: skip toast without instantiating ProgressWindow
    g.Zotero.getMainWindow = () => null;
    assert.equal(showToast("Synced", 4000), false);
    assert.equal(constructed, 0);

    // Main window present: show toast once with explicit closeMs
    g.Zotero.getMainWindow = () => ({});
    assert.equal(showToast("Synced", 4000), true);
    assert.equal(constructed, 1);
    assert.equal(shownWith, 4000);

    // ProgressWindow failure must be caught rather than aborting sync
    g.ztoolkit.ProgressWindow = class {
      constructor() {
        throw new Error("ProgressWindow unavailable");
      }
    };
    assert.equal(showToast("Synced", 4000), false);
  });

  it("attaches Test Connection alerts to the preferences window and uses boolean disabled properties", () => {
    const listeners = new Map<string, () => void>();
    const syncBtn = {
      disabled: false,
      addEventListener(ev: string, fn: () => void) {
        listeners.set(`sync:${ev}`, fn);
      },
    };
    const fullSyncBtn = {
      disabled: false,
      addEventListener(ev: string, fn: () => void) {
        listeners.set(`full:${ev}`, fn);
      },
    };
    const testBtn = {
      addEventListener(ev: string, fn: () => void) {
        listeners.set(`test:${ev}`, fn);
      },
    };
    const lastSyncEl = { textContent: "" };
    const statusEl = {
      textContent: "",
      attrs: new Map<string, string>(),
      setAttribute(k: string, v: string) {
        this.attrs.set(k, v);
      },
      removeAttribute(k: string) {
        this.attrs.delete(k);
      },
    };

    const elements: Record<string, any> = {
      "zotero-prefpane-miscite-connector-test-connection": testBtn,
      "zotero-prefpane-miscite-connector-sync-now": syncBtn,
      "zotero-prefpane-miscite-connector-full-resync": fullSyncBtn,
      "zotero-prefpane-miscite-connector-last-sync": lastSyncEl,
      "zotero-prefpane-miscite-connector-sync-status": statusEl,
    };

    let unloadHandler: (() => void) | null = null;
    const prefWin = {
      closed: false,
      document: {
        getElementById(id: string) {
          return elements[id] ?? null;
        },
      },
      addEventListener(ev: string, fn: () => void) {
        if (ev === "unload") unloadHandler = fn;
      },
    } as unknown as Window;

    const alerts: Array<{ parent: unknown; title: string; body: string }> = [];
    const g = globalThis as Record<string, any>;
    g.addon = {
      data: {
        locale: {
          current: {
            formatMessagesSync(reqs: Array<{ id: string }>) {
              return reqs.map((r) => ({ value: r.id, attributes: null }));
            },
          },
        },
      },
    };
    g.Services = {
      prompt: {
        alert(parent: unknown, title: string, body: string) {
          alerts.push({ parent, title, body });
        },
      },
      wm: {
        getMostRecentWindow() {
          return { isMainFallback: true };
        },
      },
    };
    env.setPref("apiToken", "");

    registerPrefsScripts(prefWin);
    assert.equal(syncBtn.disabled, false);
    assert.equal(fullSyncBtn.disabled, false);
    assert.equal(typeof unloadHandler, "function");

    const triggerTest = listeners.get("test:command");
    assert.ok(triggerTest, "test-connection button must listen for command");
    triggerTest();

    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].parent, prefWin);
    unloadHandler?.();
  });
});
