/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// settingsLogNames.test.js — the settings page and the welcome pages log which field changed, never what it holds.
//
// The settings page runs whole: the real config.html, listeners and handlers. Only what leaves the page is stubbed.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../agent/modules/llm.js", () => ({ sendChatCompletions: vi.fn() }));

const ROOT = join(import.meta.dirname, "..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const MADE_UP = "Qx7-made-up-value-93";
/** The made-up value, or its first or last characters. */
const PARTS = [MADE_UP.slice(0, 4), MADE_UP.slice(-4)];
const LEVELS = ["log", "info", "warn", "error", "debug", "trace", "dir"];

let dom, stored, logged;

/** Any API not named here answers with nothing. */
function api(known) {
  const call = vi.fn(async () => undefined);
  return new Proxy(call, {
    get: (target, name) => {
      if (name in known) return known[name];
      if (name === "then" || typeof name === "symbol" || Object.hasOwn(target, name)) return target[name];
      return (known[name] = api({}));
    },
  });
}

const text = (value) => {
  if (value instanceof Error) return `${value}`;
  try { return typeof value === "string" ? value : JSON.stringify(value) ?? `${value}`; } catch { return `${value}`; }
};
const linesWith = (...parts) => logged.filter((line) => parts.some((part) => (part instanceof RegExp ? part.test(line) : line.includes(part))));

function openPage(html) {
  dom = new JSDOM(html, { url: "https://example.com/page.html" });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document });
}

beforeEach(() => {
  vi.resetModules();
  stored = {};
  logged = [];
  for (const level of LEVELS) vi.spyOn(console, level).mockImplementation((...args) => { logged.push(args.map(text).join(" ")); });
  globalThis.browser = api({
    runtime: api({ sendMessage: vi.fn(async () => ({ ok: true })) }),
    storage: api({
      local: api({
        get: vi.fn(async (wanted) => {
          if (wanted == null) return { ...stored };
          const defaults = typeof wanted === "object" && !Array.isArray(wanted) ? wanted : {};
          const names = Array.isArray(wanted) ? wanted : typeof wanted === "string" ? [wanted] : Object.keys(wanted);
          return { ...defaults, ...Object.fromEntries(names.filter((n) => n in stored).map((n) => [n, stored[n]])) };
        }),
        set: vi.fn(async (values) => { Object.assign(stored, values); }),
      }),
    }),
  });
  globalThis.fetch = vi.fn(async () => { throw new Error("no network in this test"); });
});

afterEach(() => {
  dom.window.dispatchEvent(new dom.window.Event("beforeunload"));
  dom.window.close();
  vi.unstubAllGlobals();
  for (const name of ["window", "document", "browser", "fetch"]) delete globalThis[name];
  vi.restoreAllMocks();
});

const idle = () => new Promise((resolve) => setTimeout(resolve, 0));
async function settled() {
  for (let quiet = 0, before = -1; quiet < 5; ) {
    await idle();
    quiet = logged.length === before ? quiet + 1 : 0;
    before = logged.length;
  }
}

/** A number the field takes as it is: inside its range, on a step and not what it holds now. */
function numberFor(field) {
  const step = Number(field.step) || 1;
  const top = field.max === "" ? 700 * step : Number(field.max);
  return String(field.value === String(top - step) ? top - 2 * step : top - step);
}

/** Puts a made-up value into a field, as typed or chosen; returns what a log line must not hold. */
function fill(field) {
  if (field.tagName === "SELECT") {
    const option = dom.window.document.createElement("option");
    option.value = option.textContent = MADE_UP;
    field.append(option);
    field.value = MADE_UP;
  } else if (field.type === "checkbox" || field.type === "radio") {
    field.checked = !field.checked;
  } else if (field.type === "number") {
    field.value = numberFor(field);
    return [new RegExp(`(?<![\\w.])${field.value}(?!\\w)`)];
  } else {
    field.value = MADE_UP;
  }
  return PARTS;
}

describe("the settings page", () => {
  beforeEach(async () => {
    openPage(read("config/config.html"));
    const [{ initConfigPage }, { SETTINGS }] = [await import("../config/modules/init.js"), await import("../agent/modules/config.js")];
    await initConfigPage({
      SETTINGS,
      getBackendUrl: async () => "https://example.com",
      log: (...args) => { logged.push(args.map(text).join(" ")); },
      getPrivacyOptOutAllAiEnabled: async () => false,
      setPrivacyOptOutAllAiEnabled: async () => {},
    });
    await settled();
    logged.length = 0;
  });

  const fields = () => [...dom.window.document.querySelectorAll("input, select, textarea")];

  /** Everything the page handed on to be saved: storage, preferences and messages to the background. */
  const saved = () => [browser.storage.local.set, browser.tmPrefs.setInt, browser.runtime.sendMessage]
    .flatMap((save) => save.mock.calls).map((call) => JSON.stringify(call));

  it("logs which field changed, and not what is in it, for every field", async () => {
    const kinds = new Set(fields().map((f) => (f.tagName === "SELECT" ? "select" : f.type)));
    expect([...kinds].sort()).toEqual(["checkbox", "number", "password", "radio", "select"]);
    const found = [];
    const notSaved = [];
    for (const { id, name, value } of fields()) {
      const field = id ? dom.window.document.getElementById(id) : dom.window.document.querySelector(`[name="${name}"][value="${value}"]`);
      expect(field, id || name).not.toBeNull();
      logged.length = 0;
      vi.clearAllMocks();
      const hidden = fill(field);
      const typed = field.type === "number" && field.value;
      for (const type of ["input", "change"]) field.dispatchEvent(new dom.window.Event(type, { bubbles: true }));
      await settled();
      expect(linesWith("CHANGE EVENT").join(), id || name).toContain(id || name);
      found.push(...linesWith(...hidden).map((line) => `${id || name}: ${line}`));
      if (typed && !saved().some((call) => new RegExp(`\\b${typed}\\b`).test(call))) notSaved.push(id);
    }
    expect(found).toEqual([]);
    // Every other number field saves on change, so its handler ran to its log line. These wait for a button, but for
    // max-reminders-to-show, whose change saves what max-reminders-to-show-basic holds.
    expect(notSaved).toEqual(["fts-batch-size", "fts-sleep-delay", "fts-incremental-batch-delay", "fts-incremental-batch-size", "max-reminders-to-show", "fs-in-mins"]);
  });

  it("saves what was chosen as before", async () => {
    const change = async (id, value) => {
      const field = dom.window.document.getElementById(id);
      if (value === undefined) fill(field);
      else field.value = value;
      field.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      await settled();
    };
    await change("default-calendar");
    await change("default-addressbook");
    await change("fts-maintenance-weekly-hour-start", "3");
    await change("fts-maintenance-weekly-hour-end", "7");
    const hours = [{ chat_ftsMaintenanceWeeklyHourStart: 3 }, { chat_ftsMaintenanceWeeklyHourEnd: 7 }];
    expect(stored).toMatchObject({ defaultCalendarId: MADE_UP, defaultAddressBookId: MADE_UP, ...hours[0], ...hours[1] });
    const messages = browser.runtime.sendMessage.mock.calls.map(([message]) => message);
    for (const settings of hours) expect(messages).toContainEqual({ type: "fts", cmd: "maintenanceUpdate", settings });
  });

  it("logs nothing of a value pasted with the Paste button", async () => {
    vi.stubGlobal("navigator", { clipboard: { readText: async () => MADE_UP } });
    vi.stubGlobal("Event", dom.window.Event);
    dom.window.document.getElementById("byok-key-openai-paste").click();
    await vi.waitFor(() => expect(Object.values(stored)).toContain(MADE_UP));
    await settled();
    expect(linesWith(...PARTS)).toEqual([]);
  });
});

describe("the connectivity test", () => {
  it.each([
    ["the tier is refused", async () => ({ byok_routed: false, byok_skip_reason: "tier_entry_invalid" })],
    ["the request fails", async () => { throw new Error("no answer"); }],
    ["the provider answers, repeating it in its reason", async () => ({ byok_routed: true, error_code: "byok_key_rejected", error_detail: `Incorrect key ${MADE_UP}` }), true],
    ["the provider answers", async () => ({ byok_routed: true, assistant: "Sunday Monday Tuesday Wednesday Thursday Friday Saturday" })],
  ])("its log holds no part of what was entered, nor does the result it words: %s", async (_name, sendFn, repeatedByProvider) => {
    openPage("<body></body>");
    const { runProviderSmoke } = await import("../config/modules/byokSmoke.js");
    const failures = await runProviderSmoke({
      provider: "openai", apiKey: MADE_UP, tier: { ui: "heavy", wire: "interactive", label: "Heavy" }, model: "a-model",
      listByokModels: async () => ({ ok: true, models: ["a-model"] }),
      getCatalog: async () => ({}), catalogModelsFor: () => [],
      log: (...args) => { logged.push(args.map(text).join(" ")); }, sendFn,
    });
    expect(linesWith("sending:")).toHaveLength(1);
    expect(linesWith(...PARTS)).toEqual([]);
    // On screen the provider's own reason stays as it came, as in the chat.
    logged = failures;
    expect(linesWith(...PARTS)).toHaveLength(repeatedByProvider ? 1 : 0);
  });
});

describe("the welcome pages", () => {
  it("log that the calendar and the address book were saved, and not which", async () => {
    openPage(read("welcome/pages/calendar-contacts.html"));
    for (const field of dom.window.document.querySelectorAll("select")) fill(field);
    const { createSettings } = await import("../welcome/modules/settings.js");
    await createSettings({ flattenedSteps: [{ stepId: "calendar-contacts" }] }).saveStepSettings(0);
    expect(stored).toEqual({ defaultCalendarId: MADE_UP, defaultAddressBookId: MADE_UP });
    expect(linesWith("saved")).toHaveLength(2);
    expect(linesWith(...PARTS)).toEqual([]);
  });
});

it("no log call of either page takes a changed field's value", () => {
  const sources = ["config", "config/modules", "welcome", "welcome/modules"].flatMap((dir) =>
    readdirSync(join(ROOT, dir)).filter((name) => name.endsWith(".js")).map((name) => `${dir}/${name}`));
  const prints = /(?:\bconsole\.\w+|\blog(?:Fn)?(?:\?\.)?)\([^;]*\btarget\??\.value\b/;
  expect(prints.test('console.log(`changed: ${e.target.value}`);')).toBe(true);
  expect(sources.length).toBeGreaterThan(30);
  expect(sources.filter((path) => prints.test(read(path)))).toEqual([]);
});
