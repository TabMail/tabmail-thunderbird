/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The release smoke harness (scripts/smoke), without Thunderbird: Marionette framing and the client, the verdicts, the
// helper, chat and Trash checks against fakes, the run's check order, the chat page's actor, and the command.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Marionette, frameCommand, takeFrames } from "../scripts/smoke/marionette.mjs";
import { thunderbirdContactCode, tmContact } from "./helpers/contactText.js";
import * as checks from "../scripts/smoke/checks.mjs";
import {
  REOPEN_AND_PAINT, SMOKE_SUBJECT_PREFIX, TAKE_DRAFT, TEST_CARD, TEST_CODE, TRASH_TEST_MAIL, holdsRealValue, privacyVerdict,
  shownValuesVerdict, testMail,
} from "../scripts/smoke/checks.mjs";
import {
  INSTALL_SCRIPT, LEFT_OUT, OFFLINE_PREFS, PROFILE_PREFS, SMOKE, allPassed, chatTurn, checkInstall, checkTestMail, ensureProfile, helperProcesses,
  command, helperVerdict, installVerdict, launchArgs, oauthGoogleAccounts, onOwnProfile, reopenedWindowCheck, run, runChecks, signin, userJs, withThunderbird,
} from "../scripts/smoke/harness.mjs";

/** The chrome scripts by name, to tell a fake client's calls apart. */
const SCRIPTS = Object.entries(checks)
  .filter(([name, value]) => typeof value === "string" && !["TEST_CARD", "TEST_CODE", "SMOKE_SUBJECT_PREFIX"].includes(name));

/** Runs a chrome script in this process, with `globals` standing in for Thunderbird's (Services, Ci, ChromeUtils). */
async function evaluate(script, args, globals) {
  Object.assign(globalThis, globals);
  try {
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
    return await new AsyncFunction(script)(...args);
  } finally {
    for (const name of Object.keys(globals)) delete globalThis[name];
  }
}

/** A Marionette client whose chrome scripts are answered by `answers`, keyed by the script; records each call. */
function scriptedClient(answers) {
  const calls = [];
  const client = {
    calls,
    handles: ["main"],
    useWindow: async (handle) => {
      calls.push(["useWindow", [handle]]);
      if (answers.useWindow) answers.useWindow(handle);
    },
    windowHandles: async () => client.handles.slice(),
    chrome: async (script, args = []) => {
      const name = SCRIPTS.find(([, text]) => text === script)?.[0] ?? "other";
      if (name === "OPEN_HOLD_WINDOW") client.handles = [...client.handles, "hold"];
      if (name === "CLOSE_HOLD_WINDOW") client.handles = client.handles.filter((h) => h !== "hold");
      calls.push([name, args]);
      return answers[name] ? answers[name](args) : null;
    },
  };
  return client;
}

describe("Marionette framing", () => {
  it("frames a command by its UTF-8 byte length", () => {
    const frame = frameCommand(7, "WebDriver:ExecuteScript", { script: "é" }).toString("utf8");
    const json = JSON.stringify([0, 7, "WebDriver:ExecuteScript", { script: "é" }]);
    expect(frame).toBe(`${Buffer.byteLength(json, "utf8")}:${json}`);
    expect(Buffer.byteLength(json, "utf8")).toBeGreaterThan(json.length);
  });

  it("takes complete frames and keeps an unfinished one", () => {
    const a = JSON.stringify({ applicationType: "gecko", marionetteProtocol: 3 });
    const b = JSON.stringify([1, 1, null, { value: "ü" }]);
    const whole = Buffer.from(`${a.length}:${a}${Buffer.byteLength(b)}:${b}`, "utf8");
    const cut = whole.length - 3;
    const first = takeFrames(whole.subarray(0, cut));
    expect(first.frames).toEqual([JSON.parse(a)]);
    const second = takeFrames(Buffer.concat([first.rest, whole.subarray(cut)]));
    expect(second.frames).toEqual([[1, 1, null, { value: "ü" }]]);
    expect(second.rest.length).toBe(0);
  });

  it("waits for more bytes when no length is complete yet", () => {
    expect(takeFrames(Buffer.from("12"))).toEqual({ frames: [], rest: Buffer.from("12") });
  });

  it("refuses a frame whose length is not a number", () => {
    expect(() => takeFrames(Buffer.from("x1:{}"))).toThrow(/bad frame length/);
  });
});

describe("privacyVerdict", () => {
  const marker = "a1b2c3d4e5f6";
  const filtered = (card = "[CARD_k3x9qa1b2c]", code = "[CODE_m2p7za1b2c]") =>
    `{"messages":[{"content":"Subject: TabMail smoke ${marker}\\nThe card on file is ${card}.\\nYour verification code is ${code}."}]}`;

  it("passes when the card and code reach the backend only as placeholders", () => {
    const v = privacyVerdict(["{}", filtered()], marker);
    expect(v).toMatchObject({ pass: true, requests: 2, aboutMail: 1, leaks: 0, cardLines: 1, cardPlaceholders: 1,
      codeLines: 1, codePlaceholders: 1 });
  });

  it("fails on the card number, spaced or not, or the code", () => {
    expect(privacyVerdict([filtered(TEST_CARD)], marker)).toMatchObject({ pass: false, leaks: 1 });
    expect(privacyVerdict([filtered(TEST_CARD.replace(/ /g, ""))], marker)).toMatchObject({ pass: false, leaks: 1 });
    expect(privacyVerdict([filtered("[CARD_k3x9qa1b2c]", TEST_CODE)], marker)).toMatchObject({ pass: false, leaks: 1 });
  });

  it("fails when a line lost its value without a placeholder", () => {
    expect(privacyVerdict([filtered("", "[CODE_m2p7za1b2c]")], marker)).toMatchObject({ pass: false, cardPlaceholders: 0 });
    expect(privacyVerdict([filtered("[CARD_k3x9qa1b2c]", "[CODE_]")], marker)).toMatchObject({ pass: false, codePlaceholders: 0 });
    expect(privacyVerdict([filtered("[TEXT_k3x9qa1b2c]")], marker)).toMatchObject({ pass: false, cardPlaceholders: 0 });
  });

  it("fails when any one request's line lost its value without a placeholder, though another kept it", () => {
    expect(privacyVerdict([filtered(), filtered("", "[CODE_m2p7za1b2c]")], marker)).toMatchObject({ pass: false, cardLines: 2, cardPlaceholders: 1 });
    expect(privacyVerdict([filtered(), filtered("[CARD_k3x9qa1b2c]", "")], marker)).toMatchObject({ pass: false, codeLines: 2, codePlaceholders: 1 });
  });

  it("fails when no request carried the test mail, or none carried its lines", () => {
    expect(privacyVerdict(["{}", filtered().replace(marker, "other")], marker)).toMatchObject({ pass: false, aboutMail: 0 });
    expect(privacyVerdict([`{"subject":"TabMail smoke ${marker}"}`], marker)).toMatchObject({ pass: false, cardLines: 0 });
  });

  it("fails when the requests carried only one of the two lines", () => {
    const cardOnly = `{"content":"Subject: TabMail smoke ${marker}\\nThe card on file is [CARD_k3x9qa1b2c]."}`;
    const codeOnly = `{"content":"Subject: TabMail smoke ${marker}\\nYour verification code is [CODE_m2p7za1b2c]."}`;
    expect(privacyVerdict([cardOnly], marker)).toMatchObject({ pass: false, cardLines: 1, codeLines: 0 });
    expect(privacyVerdict([codeOnly], marker)).toMatchObject({ pass: false, cardLines: 0, codeLines: 1 });
  });

  it("counts a real value in any request as a leak, about the test mail or not", () => {
    const card = `{"content":"The card on file is ${TEST_CARD}."}`;
    expect(privacyVerdict([card, filtered()], marker)).toMatchObject({ pass: false, aboutMail: 1, leaks: 1, cardLeaks: 1, codeLeaks: 0 });
    const code = `{"tool":"search","result":"code ${TEST_CODE}"}`;
    expect(privacyVerdict([code, filtered()], marker)).toMatchObject({ pass: false, aboutMail: 1, leaks: 1, cardLeaks: 0, codeLeaks: 1 });
    expect(holdsRealValue(`{"content":"${TEST_CARD.replace(/ /g, "")}"}`)).toBe(true);
  });

  it("does not take a longer number holding the code's digits for the code", () => {
    const stamp = `{"at":1${TEST_CODE}9,"n":${TEST_CODE}0}`;
    expect(holdsRealValue(stamp)).toBe(false);
    expect(privacyVerdict([stamp, filtered()], marker)).toMatchObject({ pass: true, leaks: 0 });
    expect(holdsRealValue(`{"n":"${TEST_CODE}"}`)).toBe(true);
  });

  it("puts the marker, card and code in the test mail, with example.com addresses only", () => {
    const mail = testMail(marker);
    expect(mail.subject).toContain(marker);
    // The clean-up before each run finds a killed run's copies by this prefix.
    expect(mail.subject.startsWith(SMOKE_SUBJECT_PREFIX)).toBe(true);
    expect(mail.body).toContain(`The card on file is ${TEST_CARD}.`);
    expect(mail.body).toContain(`Your verification code is ${TEST_CODE}.`);
    expect(mail.body.match(/[\w.]+@[\w.]+/g).every((a) => a.endsWith("@example.com"))).toBe(true);
  });
});

describe("shownValuesVerdict", () => {
  const marker = "a1b2c3d4e5f6";

  it("passes when the text shows the real card and code, and nothing else like them", () => {
    expect(shownValuesVerdict(`Card ${TEST_CARD}, code ${TEST_CODE}.`, marker)).toEqual({ pass: true, card: true, code: true, placeholders: 0, invented: 0 });
    expect(shownValuesVerdict(`${TEST_CARD.replace(/ /g, "")} and ${TEST_CODE}`, marker).pass).toBe(true);
  });

  it("fails when either value is missing", () => {
    expect(shownValuesVerdict(`Card ${TEST_CARD}.`, marker)).toMatchObject({ pass: false, card: true, code: false });
    expect(shownValuesVerdict(`Code ${TEST_CODE}.`, marker)).toMatchObject({ pass: false, card: false, code: true });
  });

  it("fails when a placeholder is left in the text", () => {
    expect(shownValuesVerdict(`Card ${TEST_CARD}, code ${TEST_CODE}, see [CODE_m2p7za1b2c].`, marker)).toMatchObject({ pass: false, placeholders: 1 });
  });

  it("fails on another number of six or more digits, but not on the test mail's marker", () => {
    expect(shownValuesVerdict(`Card ${TEST_CARD}, code ${TEST_CODE}, or 4000 0566 5566 5556.`, marker)).toMatchObject({ pass: false, invented: 1 });
    expect(shownValuesVerdict(`Card ${TEST_CARD}, code ${TEST_CODE}, ref 123-456.`, marker)).toMatchObject({ pass: false, invented: 1 });
    expect(shownValuesVerdict(`Card ${TEST_CARD}, code ${TEST_CODE}, about 12345.`, marker).pass).toBe(true);
    expect(shownValuesVerdict(`Re: TabMail smoke 123456${marker}: card ${TEST_CARD}, code ${TEST_CODE}.`, `123456${marker}`).pass).toBe(true);
  });
});

describe("the run's verdicts", () => {
  it("installs only this XPI: its own version active after the restart, never an earlier one (check a)", () => {
    const xpi = { id: SMOKE.addonId, version: "2.0.0" };
    const active = { version: "2.0.0", isActive: true, appDisabled: false, isCompatible: true };
    expect(installVerdict({ xpi, outcome: "installed" }, active)).toBe(true);
    expect(installVerdict({ xpi, outcome: "postponed" }, active)).toBe(true);
    // Refused, while the profile still runs an earlier version.
    const earlier = { ...active, version: "1.9.0" };
    expect(installVerdict({ xpi, outcome: "failed" }, earlier)).toBe(false);
    expect(installVerdict({ xpi, outcome: "postponed" }, earlier)).toBe(false);
    expect(installVerdict({ xpi, outcome: "failed" }, active)).toBe(false);
    expect(installVerdict({ xpi, outcome: "cancelled" }, active)).toBe(false);
    expect(installVerdict({ xpi: { id: null, version: null }, outcome: "not loaded" }, earlier)).toBe(false);
    expect(installVerdict({ xpi: { id: "other@example.com", version: "2.0.0" }, outcome: "installed" }, active)).toBe(false);
    expect(installVerdict({ xpi, outcome: "installed" }, { ...active, isActive: false })).toBe(false);
    expect(installVerdict({ xpi, outcome: "installed" }, { ...active, appDisabled: true })).toBe(false);
    expect(installVerdict({ xpi, outcome: "installed" }, { ...active, isCompatible: false })).toBe(false);
    expect(installVerdict({ xpi, outcome: "installed" }, null)).toBe(false);
  });


  it("refuses an XPI whose sha256 is not the expected one, before starting Thunderbird (check a)", async () => {
    const xpi = join(mkdtempSync(join(tmpdir(), "tm-smoke-xpi-")), "addon.xpi");
    writeFileSync(xpi, "not the build");
    expect(await checkInstall(xpi, "0".repeat(64))).toBe(false);
  });

  it("wants one helper, started by the smoke Thunderbird, on the smoke profile (check b)", () => {
    expect(helperVerdict({ processes: 1, underProfile: 1 })).toBe(true);
    expect(helperVerdict({ processes: 0, underProfile: 0 })).toBe(false);
    expect(helperVerdict({ processes: 2, underProfile: 1 })).toBe(false);
    expect(helperVerdict({ processes: 1, underProfile: 0 })).toBe(false);
  });

  it("counts only Google accounts signed in with OAuth (check c)", () => {
    const accounts = [{ google: true, oauth: true }, { google: true, oauth: false }, { google: false, oauth: true }];
    expect(oauthGoogleAccounts(accounts)).toEqual([{ google: true, oauth: true }]);
  });

  it("passes a run only when every check passed, and some check ran", () => {
    expect(allPassed([true, true])).toBe(true);
    expect(allPassed([true, false])).toBe(false);
    expect(allPassed([])).toBe(false);
  });

  it("starts Thunderbird on the smoke profile only, headless only when asked", () => {
    const headless = launchArgs({ headless: true }, { PATH: "/bin" });
    expect(headless.args).toEqual(["--headless", "--marionette", "--no-remote", "-profile", SMOKE.profileDir]);
    expect(headless.env).toMatchObject({ PATH: "/bin", MOZ_HEADLESS: "1", MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" });
    const windowed = launchArgs({ headless: false }, {});
    expect(windowed.args).toEqual(["--marionette", "--no-remote", "-profile", SMOKE.profileDir]);
    expect(windowed.env).not.toHaveProperty("MOZ_HEADLESS");
  });

  it("starts Thunderbird without its crash reporter, in a window too", () => {
    for (const headless of [true, false]) {
      expect(launchArgs({ headless }, { MOZ_CRASHREPORTER_DISABLE: "" }).env.MOZ_CRASHREPORTER_DISABLE).toBe("1");
    }
  });
});

describe("check a: installing the XPI", () => {
  /** AddonManager as the install script sees it: the XPI loads as `xpi`, and installing it fires `event`. */
  function addonManager({ xpi = { id: SMOKE.addonId, version: "2.0.0" }, state = "downloaded", event = "onInstallPostponed" } = {}) {
    const STATE_DOWNLOADED = 4;
    const install = {
      state: state === "downloaded" ? STATE_DOWNLOADED : 1,
      addon: xpi,
      error: event === "onInstallFailed" ? -3 : 0,
      listeners: [],
      addListener(listener) { install.listeners.push(listener); },
      install: async () => {
        for (const l of install.listeners) l[event]?.();
        if (event === "onInstallFailed") throw new Error("refused");
      },
    };
    return {
      Cc: { "@mozilla.org/file/local;1": { createInstance: () => ({ initWithPath: () => {} }) } },
      Ci: { nsIFile: {} },
      Services: { appinfo: { version: "145.0" } },
      ChromeUtils: { importESModule: () => ({ AddonManager: { STATE_DOWNLOADED, getInstallForFile: async () => install } }) },
    };
  }

  it("reports the XPI's own id and version and how its install ended", async () => {
    const xpi = { id: SMOKE.addonId, version: "2.0.0" };
    expect(await evaluate(INSTALL_SCRIPT, ["/x.xpi"], addonManager({ event: "onInstallPostponed" })))
      .toEqual({ xpi, outcome: "postponed", error: 0, appVersion: "145.0" });
    expect((await evaluate(INSTALL_SCRIPT, ["/x.xpi"], addonManager({ event: "onInstallEnded" }))).outcome).toBe("installed");
    expect((await evaluate(INSTALL_SCRIPT, ["/x.xpi"], addonManager({ event: "onInstallFailed" }))).outcome).toBe("failed");
    expect((await evaluate(INSTALL_SCRIPT, ["/x.xpi"], addonManager({ event: "onInstallCancelled" }))).outcome).toBe("cancelled");
    expect((await evaluate(INSTALL_SCRIPT, ["/x.xpi"], addonManager({ state: "broken", xpi: null }))).outcome).toBe("not loaded");
  });

  it("reads the add-on's own state, each field from its own property", async () => {
    const manager = (addon) => ({ ChromeUtils: { importESModule: () => ({ AddonManager: { getAddonByID: async (id) => (id === SMOKE.addonId ? addon : null) } }) } });
    const addon = { version: "2.0.0", isActive: true, appDisabled: true, isCompatible: false, userDisabled: true };
    expect(await evaluate(checks.ADDON_STATE, [SMOKE.addonId], manager(addon)))
      .toEqual({ version: "2.0.0", isActive: true, appDisabled: true, isCompatible: false });
    expect(await evaluate(checks.ADDON_STATE, [SMOKE.addonId], manager(null))).toBe(null);
  });

  /** checkInstall on a stand-in Thunderbird: each start answers `install` and `addon` from its own session. */
  async function installWith(sessions) {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const xpi = join(mkdtempSync(join(tmpdir(), "tm-smoke-xpi-")), "addon.xpi");
    writeFileSync(xpi, "the build");
    const sha = createHash("sha256").update("the build").digest("hex");
    const asked = [];
    let started = 0;
    const start = async (headless, body) => {
      expect(headless).toBe(true);
      const session = sessions[started++];
      return body({
        chrome: async (script) => {
          const name = script === INSTALL_SCRIPT ? "INSTALL_SCRIPT" : script === checks.ADDON_STATE ? "ADDON_STATE" : script === checks.CONTACT_PIECE ? "CONTACT_PIECE" : "other";
          asked.push([started, name]);
          return name === "CONTACT_PIECE" ? session[name] ?? "" : session[name];
        },
      });
    };
    try {
      return { pass: await checkInstall(xpi, sha, start), asked };
    } finally {
      vi.restoreAllMocks();
    }
  }
  const installed = { xpi: { id: SMOKE.addonId, version: "2.0.0" }, outcome: "postponed", error: 0 };
  const running = (version) => ({ version, isActive: true, appDisabled: false, isCompatible: true });

  it("installs in one start, and judges the add-on Thunderbird runs after a restart", async () => {
    const out = await installWith([{ INSTALL_SCRIPT: installed, ADDON_STATE: running("1.9.0") }, { ADDON_STATE: running("2.0.0") }]);
    expect(out).toEqual({ pass: true, asked: [[1, "INSTALL_SCRIPT"], [2, "ADDON_STATE"], [2, "CONTACT_PIECE"]] });
  });

  it("fails when the contact piece does not work on this Thunderbird", async () => {
    const sessions = (contact) => [{ INSTALL_SCRIPT: installed }, { ADDON_STATE: running("2.0.0"), CONTACT_PIECE: contact }];
    expect((await installWith(sessions("TypeError: gone"))).pass).toBe(false);
    expect((await installWith(sessions(""))).pass).toBe(true);
  });

  it("tries the add-on's real contact piece, and says what is wrong when Thunderbird's code changed", async () => {
    const tried = (piece) => evaluate(checks.CONTACT_PIECE, [SMOKE.addonId], {
      WebExtensionPolicy: { getByID: (id) => (id === SMOKE.addonId ? { extension: { apiManager: { getAPI: () => ({ getAPI: () => ({ tmContact: piece }) }) } } } : null) },
    });
    for (const version of [140, 162]) {
      const code = thunderbirdContactCode(version);
      expect(await tried(tmContact(code))).toBe("");
      expect(await tried(tmContact({ ...code, VCardPropertyEntry: undefined }))).toMatch(/not a constructor/);
      expect(await tried({ ...tmContact(code), read: async () => ({ name: "" }) })).toBe('read {"name":""}');
      expect(await tried({ ...tmContact(code), change: async (held, fields) => tmContact(code).change(held.replace(/X-SMOKE.*\r\n/, ""), fields) })).toBe("another entry was lost");
    }
  });

  it("fails when the restarted Thunderbird still runs an earlier version", async () => {
    const out = await installWith([{ INSTALL_SCRIPT: installed, ADDON_STATE: running("2.0.0") }, { ADDON_STATE: running("1.9.0") }]);
    expect(out.pass).toBe(false);
  });
});

describe("the Marionette client", () => {
  /** A client on a socket that records what it is sent; `answer` writes a frame back as Thunderbird would. */
  function fakeClient() {
    const socket = new EventEmitter();
    socket.written = [];
    socket.write = (buffer) => socket.written.push(takeFrames(buffer).frames[0]);
    socket.destroy = () => {};
    const client = new Marionette(socket);
    const answer = (frame) => {
      const body = Buffer.from(JSON.stringify(frame), "utf8");
      socket.emit("data", Buffer.concat([Buffer.from(`${body.length}:`), body]));
    };
    return { client, socket, answer };
  }

  it("resolves a command with its reply and rejects one with its error", async () => {
    const { client, socket, answer } = fakeClient();
    answer({ applicationType: "gecko", marionetteProtocol: 3 });
    expect(await client.waitHello(10)).toEqual({ applicationType: "gecko", marionetteProtocol: 3 });
    const ok = client.send("WebDriver:GetWindowHandles");
    const bad = client.send("WebDriver:SwitchToWindow", { handle: "x" });
    expect(socket.written.map((f) => f.slice(1, 3))).toEqual([[1, "WebDriver:GetWindowHandles"], [2, "WebDriver:SwitchToWindow"]]);
    answer([1, 2, { error: "no such window", message: "gone" }, null]);
    answer([1, 1, null, ["w1"]]);
    expect(await ok).toEqual(["w1"]);
    await expect(bad).rejects.toThrow("marionette: no such window: gone");
  });

  it("throws when a chrome script failed or returned nothing", async () => {
    const { client, socket, answer } = fakeClient();
    client.scriptTimeoutMs = 60000;
    const failed = client.chrome("throw new Error('x')");
    answer([1, socket.written[0][1], null, { value: { ok: false, error: "Error: x" } }]);
    await expect(failed).rejects.toThrow("chrome script failed: Error: x");
    const empty = client.chrome("return 1");
    answer([1, socket.written[1][1], null, null]);
    await expect(empty).rejects.toThrow("chrome script failed: no result");
    const good = client.chrome("return 1");
    answer([1, socket.written[2][1], null, { value: { ok: true, value: 1 } }]);
    expect(await good).toBe(1);
  });

  it("sets the script timeout only when it changes, and passes the script its args", async () => {
    const { client, socket, answer } = fakeClient();
    const reply = () => answer([1, socket.written.at(-1)[1], null, socket.written.at(-1)[2] === "WebDriver:SetTimeouts" ? null : { value: { ok: true, value: 1 } }]);
    const run = async (...call) => {
      const pending = client.chrome(...call);
      for (let i = 0; i < 2 && socket.written.length; i++) {
        await new Promise((r) => setImmediate(r));
        reply();
      }
      return pending;
    };
    await run("return 1", ["a"]);
    await run("return 1", ["b"]);
    await run("return 1", [], 120000);
    expect(socket.written.map((f) => [f[2], f[3].script === undefined ? undefined : typeof f[3].script, f[3].args])).toEqual([
      ["WebDriver:SetTimeouts", "number", undefined],
      ["WebDriver:ExecuteAsyncScript", "string", ["a"]],
      ["WebDriver:ExecuteAsyncScript", "string", ["b"]],
      ["WebDriver:SetTimeouts", "number", undefined],
      ["WebDriver:ExecuteAsyncScript", "string", []],
    ]);
    expect(socket.written.filter((f) => f[2] === "WebDriver:SetTimeouts").map((f) => f[3])).toEqual([{ script: 60000 }, { script: 120000 }]);
  });

  it("fails every waiting command when the connection closes, and refuses new ones", async () => {
    const { client, socket } = fakeClient();
    const waiting = client.send("WebDriver:GetWindowHandles");
    socket.emit("close");
    await expect(waiting).rejects.toThrow("marionette: connection closed");
    await expect(client.send("WebDriver:GetWindowHandles")).rejects.toThrow("marionette: connection closed");
    expect(socket.written).toHaveLength(1);
  });

  it("fails on a frame it cannot read", async () => {
    const { client, socket } = fakeClient();
    const waiting = client.send("WebDriver:GetWindowHandles");
    socket.emit("data", Buffer.from("x1:{}"));
    await expect(waiting).rejects.toThrow("bad frame length");
  });
});

describe("the smoke profile", () => {
  it("is private to the user: the folder and its parent 0700, its prefs file 0600", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "tm-smoke-profile-")), "profile");
    ensureProfile(dir);
    const mode = (path) => statSync(path).mode & 0o777;
    expect([mode(join(dir, "..")), mode(dir), mode(join(dir, "user.js"))]).toEqual([0o700, 0o700, 0o600]);
    expect(readFileSync(join(dir, "user.js"), "utf8")).toBe(userJs(PROFILE_PREFS));
  });

  it("starts another Thunderbird only on a new profile of its own, offline, and the same one after the restart", async () => {
    const starts = [];
    const start = onOwnProfile("/apps/thunderbird", async (...args) => { starts.push(args); });
    const body = () => {};
    await start(true, body);
    await start(true, body);
    const [[headless, given, { app, profileDir, prefs }], again] = starts;
    expect([headless, given, app]).toEqual([true, body, "/apps/thunderbird"]);
    expect(again[2].profileDir).toBe(profileDir);
    expect(profileDir.startsWith(tmpdir())).toBe(true);
    expect(prefs).toEqual({ ...PROFILE_PREFS, ...OFFLINE_PREFS });
    expect(OFFLINE_PREFS).toMatchObject({ "network.proxy.type": 1, "network.proxy.ssl": "127.0.0.1", "network.proxy.ssl_port": SMOKE.closedPort });
    ensureProfile(profileDir, prefs);
    expect(readFileSync(join(profileDir, "user.js"), "utf8")).toBe(userJs(prefs));
    expect(launchArgs({ headless: true, profileDir }, {}).args.slice(-2)).toEqual(["-profile", profileDir]);
  });

  /** withThunderbird on a stand-in program: what was started, and the user.js it found. */
  async function started(where) {
    const seen = {};
    const child = new EventEmitter();
    const spawnProgram = (app, args) => {
      const profile = args[args.indexOf("-profile") + 1];
      Object.assign(seen, { app, profile, userJs: readFileSync(join(profile, "user.js"), "utf8") });
      return child;
    };
    const connect = async () => ({ startChromeSession: async () => {}, quit: async () => { child.emit("exit"); } });
    seen.answer = await withThunderbird(true, async () => "ran", where, { spawnProgram, connect });
    return seen;
  }

  it("starts the program it was given, on the profile and prefs it was given", async () => {
    const seen = await onOwnProfile("/apps/thunderbird", (headless, body, where) => started(where))(true);
    expect(seen).toMatchObject({ app: "/apps/thunderbird", answer: "ran", userJs: userJs({ ...PROFILE_PREFS, ...OFFLINE_PREFS }) });
    expect(seen.profile.startsWith(tmpdir())).toBe(true);
    const profileDir = join(mkdtempSync(join(tmpdir(), "tm-smoke-own-")), "profile");
    expect(await started({ profileDir })).toMatchObject({ app: SMOKE.app, profile: profileDir, userJs: userJs(PROFILE_PREFS) });
  });

  it("looks up Device Sync's servers as this machine on every start: install, install --app, signin and run", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const xpi = fileURLToPath(import.meta.url);
    const sha = createHash("sha256").update(readFileSync(xpi)).digest("hex");
    /** The user.js Thunderbird finds at each start `begin` makes, on a new folder instead of the real profile. */
    const userJsOf = async (begin) => {
      const found = [];
      await begin(async (_headless, _body, where) => {
        const profileDir = join(mkdtempSync(join(tmpdir(), "tm-smoke-start-")), "profile");
        found.push((await started({ ...where, profileDir })).userJs);
        return { xpi: {} }; // What an install reads of its first start.
      });
      return found;
    };
    const starts = {
      install: await userJsOf((start) => checkInstall(xpi, sha, start)),
      "install --app": await userJsOf((start) => checkInstall(xpi, sha, onOwnProfile("/apps/thunderbird", start))),
      signin: await userJsOf((start) => signin(start)),
      run: await userJsOf((start) => run(false, { prepare: () => {}, start })),
      "run --full": await userJsOf((start) => run(true, { prepare: () => {}, start })),
    };
    vi.restoreAllMocks();
    expect(Object.values(starts).map((found) => found.length)).toEqual([2, 2, 1, 1, 1]);
    for (const [name, found] of Object.entries(starts)) {
      for (const text of found) {
        expect(text.match(/.*network\.dns\.localDomains.*/g), name).toEqual(['user_pref("network.dns.localDomains", "sync.tabmail.ai,sync.tabmail.dev");']);
      }
    }
  });

  it("names exactly the Device Sync hosts the add-on accepts", () => {
    const source = readFileSync(new URL("../agent/experiments/tmDeviceSync/tmDeviceSync.sys.mjs", import.meta.url), "utf8");
    const accepted = [...source.matchAll(/(\[[^\]]*\])\.includes\(uri\.host\)/g)].map(([, hosts]) => JSON.parse(hosts));
    expect(accepted).toEqual([SMOKE.syncHosts]);
  });

  it("hands the command's --app to the install check, and nothing without it", async () => {
    const given = [];
    const actions = {
      checkInstall: async (...args) => { given.push(args); return true; }, onOwnProfile: (app) => `${app} on its own profile`, run: async () => false, signin: async () => true,
    };
    const xpi = fileURLToPath(import.meta.url);
    const install = ["install", "--xpi", xpi, "--sha256", "ab"];
    expect(await command([...install, "--app", process.execPath], actions)).toBe(0);
    expect(await command(install, actions)).toBe(0);
    expect(given).toEqual([[xpi, "ab", `${process.execPath} on its own profile`], [xpi, "ab", undefined]]);
    expect([await command(["run"], actions), await command(["signin"], actions)]).toEqual([1, 0]);
  });

  it("makes the run full only by its named switch", async () => {
    const run = vi.fn(async () => true);
    for (const args of [["run"], ["run", "full"], ["run", "--ful"], ["run", "--full"]]) expect(await command(args, { run })).toBe(0);
    expect(run.mock.calls).toEqual([[false], [false], [false], [true]]);
  });

  it("writes each pref as a user_pref line", () => {
    expect(userJs({ "a.b": true, "c.d": 2830, "e.f": "x" })).toBe(
      'user_pref("a.b", true);\nuser_pref("c.d", 2830);\nuser_pref("e.f", "x");\n');
  });

  it("listens for Marionette on its own port and keeps the versions under test fixed", () => {
    expect(PROFILE_PREFS["marionette.port"]).toBe(SMOKE.marionettePort);
    expect(PROFILE_PREFS["app.update.disabledForTesting"]).toBe(true);
    expect(PROFILE_PREFS["extensions.update.enabled"]).toBe(false);
  });

  it("lives outside every Thunderbird profile folder", () => {
    expect(SMOKE.profileDir).not.toMatch(/Library\/Thunderbird/);
    expect(SMOKE.app).not.toMatch(/^\/Applications\//);
  });
});

describe("the helpers the smoke Thunderbird started (check b)", () => {
  /** A command runner standing in for pgrep, ps and lsof: `children` are the smoke Thunderbird's child processes by
   * pid, each with its program path and its open files. pgrep with no match fails, as the real one does. */
  function runner(parentPid, children) {
    const calls = [];
    const exec = (program, args) => {
      calls.push([program, ...args]);
      if (program === "pgrep") {
        expect(args).toEqual(["-P", String(parentPid)]);
        const pids = Object.keys(children);
        if (!pids.length) throw new Error("pgrep: no match");
        return pids.join("\n") + "\n";
      }
      const child = children[args[args.indexOf("-p") + 1]];
      if (!child) throw new Error("no such process");
      if (program === "ps") return `${child.path}\n`;
      if (program === "lsof") return child.files.map((f) => `n${f}`).join("\n");
      throw new Error(`unexpected ${program}`);
    };
    return { exec, calls };
  }
  const inProfile = (name) => `${SMOKE.profileDir}/${name}`;

  it("asks for the smoke Thunderbird's own children only", () => {
    const { exec, calls } = runner(4242, { 100: { path: "/a/fts_helper", files: [inProfile("tabmail_fts/db")] } });
    expect(helperProcesses(4242, exec)).toEqual({ processes: 1, underProfile: 1 });
    expect(calls[0]).toEqual(["pgrep", "-P", "4242"]);
  });

  it("counts a child by the helper's file name, wherever it is installed", () => {
    const { exec } = runner(1, {
      10: { path: "/Applications/TabMail.app/Contents/Resources/fts_helper", files: [inProfile("x")] },
      11: { path: "/Users/someone/Library/Application Support/TabMail/fts_helper", files: [] },
      12: { path: "/usr/bin/fts_helper_old", files: [inProfile("x")] },
      13: { path: "/Applications/Thunderbird.app/Contents/MacOS/plugin-container", files: [inProfile("x")] },
    });
    expect(helperProcesses(1, exec)).toEqual({ processes: 2, underProfile: 1 });
  });

  it("counts a helper as on the smoke profile only for a file inside its folder", () => {
    const { exec } = runner(1, {
      20: { path: "/x/fts_helper", files: [`${SMOKE.profileDir}-other/db`, SMOKE.profileDir] },
    });
    expect(helperProcesses(1, exec)).toEqual({ processes: 1, underProfile: 0 });
  });

  it("finds none when the smoke Thunderbird started no child, or the helper ended", () => {
    expect(helperProcesses(1, runner(1, {}).exec)).toEqual({ processes: 0, underProfile: 0 });
    const gone = runner(1, { 30: { path: "/x/fts_helper", files: [] } });
    const exec = (program, args) => (program === "pgrep" ? gone.exec(program, args) : (() => { throw new Error("gone"); })());
    expect(helperProcesses(1, exec)).toEqual({ processes: 0, underProfile: 0 });
  });
});

describe("check i: the test mail goes to Trash", () => {
  /** Runs the chrome script against fake folders: `folders` maps a folder flag to its messages' subjects. */
  async function sweep(folders, subject) {
    const deleted = [];
    const folder = (flag) => ({
      messages: (folders[flag] || []).map((mime2DecodedSubject) => ({ mime2DecodedSubject })),
      updateFolderWithListener: (_window, listener) => listener.OnStopRunningUrl(),
      deleteMessages: (hdrs, window, deleteStorage, isMove, listener, allowUndo) => {
        deleted.push({ flag, subjects: hdrs.map((h) => h.mime2DecodedSubject), deleteStorage, isMove, allowUndo });
        listener.onStopCopy();
      },
    });
    globalThis.Ci = { nsMsgFolderFlags: { Inbox: "inbox", SentMail: "sent", Drafts: "drafts" } };
    globalThis.ChromeUtils = {
      importESModule: () => ({
        MailServices: { accounts: { getAccount: (key) => {
          expect(key).toBe("account1");
          return { incomingServer: { rootFolder: { getFolderWithFlags: (flag) => (flag in folders ? folder(flag) : null) } } };
        } } },
      }),
    };
    try {
      const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
      const moved = await new AsyncFunction(TRASH_TEST_MAIL)("account1", subject);
      return { moved, deleted };
    } finally {
      delete globalThis.Ci;
      delete globalThis.ChromeUtils;
    }
  }

  it("moves every copy holding the subject, replies included, and nothing else", async () => {
    const { moved, deleted } = await sweep({
      inbox: ["TabMail smoke abc", "Other mail"], sent: ["TabMail smoke abc"], drafts: ["Re: TabMail smoke abc", "Draft"],
    }, "TabMail smoke abc");
    expect(moved).toBe(3);
    expect(deleted.map((d) => [d.flag, d.subjects])).toEqual([
      ["inbox", ["TabMail smoke abc"]], ["sent", ["TabMail smoke abc"]], ["drafts", ["Re: TabMail smoke abc"]],
    ]);
  });

  it("moves to Trash, never deleting for good", async () => {
    const { deleted } = await sweep({ inbox: ["TabMail smoke abc"] }, "TabMail smoke abc");
    expect(deleted).toEqual([{ flag: "inbox", subjects: ["TabMail smoke abc"], deleteStorage: false, isMove: false, allowUndo: true }]);
  });

  it("skips a missing folder and one with no copy", async () => {
    expect(await sweep({ inbox: ["Other mail"] }, "TabMail smoke abc")).toEqual({ moved: 0, deleted: [] });
  });
});

describe("a chat turn (checks f and g)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("judges only the requests of its own turn, and returns the reply once the turn ended", async () => {
    const capture = [{ path: "/earlier", body: `older ${TEST_CODE}` }];
    let polls = 0;
    const client = scriptedClient({
      READ_CAPTURE: () => capture.slice(),
      CHAT_QUERY: ([what]) => {
        if (what === "send") {
          capture.push({ path: "/agent/completions/chat", body: "masked [CODE_1]" });
          return true;
        }
        polls++;
        if (polls === 1) return { busy: false, replies: ["first"], notices: ["old notice"] };
        if (polls === 2) return { busy: true, replies: ["first"], notices: ["old notice"] };
        return { busy: false, replies: ["first", "second"], notices: ["old notice"] };
      },
    });
    const turn = chatTurn(client, "question", 10 * SMOKE.mailPollMs);
    await vi.runAllTimersAsync();
    const out = await turn;
    expect(out.reply).toBe("second");
    expect(out.bodies).toEqual(["masked [CODE_1]"]);
    expect(out.leakPaths).toEqual([]);
    expect(out.turn).toBe("busy false, replies 1 to 2");
  });

  it("keeps waiting while the page is idle but no new reply has come", async () => {
    const states = [
      { busy: false, replies: ["first"], notices: [] },
      { busy: false, replies: ["first"], notices: [] },
      { busy: false, replies: ["first", "second"], notices: [] },
    ];
    let polls = 0;
    const client = scriptedClient({
      READ_CAPTURE: () => [],
      CHAT_QUERY: ([what]) => (what === "send" ? true : states[Math.min(polls++, states.length - 1)]),
    });
    const turn = chatTurn(client, "question", 10 * SMOKE.mailPollMs);
    await vi.runAllTimersAsync();
    expect((await turn).reply).toBe("second");
  });

  it("returns no reply when the turn is still running at its deadline, though a partial reply is shown", async () => {
    let polls = 0;
    const client = scriptedClient({
      READ_CAPTURE: () => [],
      CHAT_QUERY: ([what]) => (what === "send" ? true : polls++ === 0
        ? { busy: false, replies: [], notices: [] } : { busy: true, replies: ["partial"], notices: [] }),
    });
    const turn = chatTurn(client, "question", 3 * SMOKE.mailPollMs);
    await vi.runAllTimersAsync();
    const out = await turn;
    expect(out.reply).toBe(null);
    expect(out.turn).toBe("busy true, replies 0 to 1");
  });

  it("names the paths that carried a real value, and the turn's own notices", async () => {
    const capture = [];
    const client = scriptedClient({
      READ_CAPTURE: () => capture.slice(),
      CHAT_QUERY: ([what]) => {
        if (what === "send") {
          capture.push({ path: "/agent/completions/chat", body: `raw ${TEST_CARD.replace(/ /g, "")}` });
          return true;
        }
        return { busy: false, replies: [], notices: capture.length ? ["stopped"] : [] };
      },
    });
    const turn = chatTurn(client, "question", 2 * SMOKE.mailPollMs);
    await vi.runAllTimersAsync();
    const out = await turn;
    expect(out.reply).toBe(null);
    expect(out.leakPaths).toEqual(["/agent/completions/chat [request 1 of 1: not JSON card]"]);
    expect(out.turn).toBe('busy false, replies 0 to 0, notices: "stopped"');
  });
});

describe("realValueLocations", () => {
  it("names each field holding a real value, with its message's role and the tool whose result it is", () => {
    const body = JSON.stringify({
      messages: [
        { role: "user", content: "what is in the mail?" },
        { role: "assistant", content: "", tool_calls: [{ id: "c1", function: { name: "email_read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: `card ${TEST_CARD}` },
        { role: "assistant", content: `the code is ${TEST_CODE}` },
      ],
      kb: "nothing here",
    });
    expect(checks.realValueLocations(body)).toEqual(["messages[2].content (tool email_read) card", "messages[3].content (assistant) code"]);
  });

  it("names a body that is not JSON by the values it holds, and an empty list for a clean body", () => {
    expect(checks.realValueLocations(`raw ${TEST_CODE}`)).toEqual(["not JSON code"]);
    expect(checks.realValueLocations(JSON.stringify({ messages: [{ role: "user", content: "hello" }] }))).toEqual([]);
  });
});

describe("the run's checks in order", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const mail = testMail("m1");
  const signedIn = (moved, addon = { isActive: true, version: "1" }) => scriptedClient({
    ADDON_STATE: () => addon,
    ACCOUNT_STATE: () => [{ key: "account1", google: true, oauth: true }],
    TRASH_TEST_MAIL: ([, subject]) => (subject === SMOKE_SUBJECT_PREFIX ? 0 : moved),
  });

  async function checks(client, testMailStep) {
    const pending = runChecks(client, 77, mail, "m1", { helper: (pid) => pid === 77, testMail: testMailStep });
    await vi.runAllTimersAsync();
    return pending;
  }

  it("passes when every check passed, and cleans up last", async () => {
    const client = signedIn(2);
    expect(await checks(client, async (_c, key, _m, _k, results) => { results.push(key === "account1"); })).toBe(true);
    const order = client.calls.map(([name, args]) => (name === "TRASH_TEST_MAIL" ? `TRASH ${args[1]}` : name));
    expect(order).toEqual(["START_CAPTURE", "ADDON_STATE", "ACCOUNT_STATE", `TRASH ${SMOKE_SUBJECT_PREFIX}`, "useWindow", `TRASH ${mail.subject}`]);
  });

  it("fails when a check fails, or only the clean-up does", async () => {
    expect(await checks(signedIn(2), async (_c, _k, _m, _k2, results) => { results.push(false); })).toBe(false);
    expect(await checks(signedIn(0), async (_c, _k, _m, _k2, results) => { results.push(true); })).toBe(false);
  });

  it("fails when the add-on is not active, or not there", async () => {
    for (const addon of [{ isActive: false, version: "1" }, null]) {
      expect(await checks(signedIn(2, addon), async (_c, _k, _m, _k2, results) => { results.push(true); })).toBe(false);
    }
  });

  it("fails when check b fails", async () => {
    const pending = runChecks(signedIn(2), 77, mail, "m1", { helper: () => false, testMail: async (_c, _k, _m, _k2, results) => { results.push(true); } });
    await vi.runAllTimersAsync();
    expect(await pending).toBe(false);
  });

  it("still cleans up when re-attaching to a window fails", async () => {
    const client = signedIn(2);
    const failing = scriptedClient({});
    client.useWindow = async (handle) => { await failing.useWindow(handle); throw new Error("no window"); };
    expect(await checks(client, async (_c, _k, _m, _k2, results) => { results.push(true); })).toBe(true);
    expect(client.calls.at(-1)).toEqual(["TRASH_TEST_MAIL", ["account1", mail.subject]]);
  });

  it("still moves the test mail to Trash when a check throws", async () => {
    const client = signedIn(2);
    const pending = runChecks(client, 77, mail, "m1", { helper: () => true, testMail: async () => { throw new Error("window gone"); } });
    const settled = pending.then(() => "resolved", (e) => e.message);
    await vi.runAllTimersAsync();
    expect(await settled).toBe("window gone");
    expect(client.calls.slice(-2)).toEqual([["useWindow", [undefined]], ["TRASH_TEST_MAIL", ["account1", mail.subject]]]);
  });

  it("stops before sending any mail without exactly one signed-in Google account", async () => {
    const client = scriptedClient({ ADDON_STATE: () => ({ isActive: true }), ACCOUNT_STATE: () => [] });
    expect(await checks(client, async () => { throw new Error("must not run"); })).toBe(false);
    expect(client.calls.map(([name]) => name)).toEqual(["START_CAPTURE", "ADDON_STATE", "ACCOUNT_STATE"]);
  });

  /** A run without a test mail; `tabs` is what check e's window shows. Its test mail step must never start. */
  async function plainRun(client, { helper = () => true, reopen = async () => painted } = {}) {
    const pending = runChecks(client, 77, null, "m1", { helper, reopen, testMail: async () => { throw new Error("must not run"); } });
    const settled = pending.catch((e) => e.message);
    await vi.runAllTimersAsync();
    return { result: await settled, lines: console.log.mock.calls.map(([line]) => line) };
  }
  const view = (withAction, rows) => ({ layout: "x", withAction, painted: rows });
  const painted = { closed: true, opened: true, tabs: [1, 2].map(() => ({ cards: view(3, 3), table: view(3, 3) })) };

  it("without --full sends nothing, moves nothing and asks the chat nothing, and says last what it left out", async () => {
    const client = signedIn(2);
    const { result, lines } = await plainRun(client);
    expect(result).toBe(true);
    expect(client.calls.map(([name]) => name)).toEqual(["START_CAPTURE", "ADDON_STATE", "ACCOUNT_STATE"]);
    expect(lines.slice(0, -1).map((line) => line.slice(0, 6))).toEqual(["ok   c", "ok   c", "ok   e"]);
    expect(lines.at(-1)).toBe(LEFT_OUT);
    for (const check of ["c (backend", "d (", "f (", "g (", "h (", "i ("]) expect(LEFT_OUT).toContain(check);
    expect(LEFT_OUT).not.toMatch(/\b[abe] \(|ok /);
  });

  it("without --full still fails on a failed check, and names what it left out however it ends", async () => {
    const unpainted = { ...painted, tabs: [painted.tabs[0], { ...painted.tabs[1], table: view(3, 2) }] };
    const runs = [
      [await plainRun(signedIn(2), { helper: () => false }), false],
      [await plainRun(signedIn(2), { reopen: async () => unpainted }), false],
      [await plainRun(signedIn(2, null)), false],
      [await plainRun(scriptedClient({ ADDON_STATE: () => ({ isActive: true }), ACCOUNT_STATE: () => [] })), false],
      [await plainRun(signedIn(2), { reopen: async () => { throw new Error("window gone"); } }), "window gone"],
    ];
    for (const [{ result, lines }, expected] of runs) expect([result, lines.at(-1)]).toEqual([expected, LEFT_OUT]);
  });

  it("makes a test mail only for a full run", async () => {
    // Without a signed-in account both stop early: the left-out line tells a run without a test mail.
    const start = (_headless, body) => body(scriptedClient({ ADDON_STATE: () => ({ isActive: true }), ACCOUNT_STATE: () => [] }), null, 77);
    const lastLine = async (full) => {
      expect(await run(full, { prepare: () => {}, start })).toBe(false);
      return console.log.mock.calls.at(-1)[0];
    };
    expect([await lastLine(), await lastLine(false)]).toEqual([LEFT_OUT, LEFT_OUT]);
    expect(await lastLine(true)).toBe("FAIL c: 0 Google account(s) with OAuth");
  });

  it("with a test mail names nothing as left out", async () => {
    expect(await checks(signedIn(2), async (_c, _k, _m, _k2, results) => { results.push(true); })).toBe(true);
    expect(console.log.mock.calls.flat().join("\n")).not.toContain("LEFT OUT");
  });

  it("fails the run when the request capture is lost after the test mail arrived", async () => {
    let reads = 0;
    const client = scriptedClient({
      FIND_TEST_MAIL: () => ({ found: true, action: "none" }),
      READ_CAPTURE: () => (++reads === 1 ? [{ body: "about m1", status: 200 }] : null),
    });
    const results = [];
    const pending = checkTestMail(client, "account1", mail, "m1", results);
    await vi.runAllTimersAsync();
    await pending;
    expect(results).toEqual([true, false]);
    expect(client.calls.map(([name]) => name)).toEqual(["SEND_SELF_MAIL", "FIND_TEST_MAIL", "READ_CAPTURE", "READ_CAPTURE"]);
  });
});

describe("the test mail's checks (d, c, h, e) and the chat's (f, g)", () => {
  const marker = "m1";
  const mail = testMail(marker);
  const masked = (text) => text.split(TEST_CARD).join("[CARD_ab1cda1b2c]").split(TEST_CODE).join("[CODE_ab1cda1b2c]");
  const shown = `Card ${TEST_CARD}, code ${TEST_CODE}.`;
  let printed;
  beforeEach(() => {
    vi.useFakeTimers();
    printed = [];
    vi.spyOn(console, "log").mockImplementation((...line) => printed.push(line.join(" ")));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Thunderbird and the backend as the checks see them. Each option turns one thing wrong. */
  function world({ statuses = [200], mailLeak = false, aboutMail = true, mailStray = false, action = "none", mainGone = false,
    open = true, askLeak = false, askStray = false, reply = shown, noReply = false, draftLeak = false, draftStray = false,
    draft = { found: true, text: shown }, sendThrows = false } = {}) {
    const stray = { method: "POST", path: "/agent/tool", status: 200, body: `{"tool":"search","result":"code ${TEST_CODE}"}` };
    const capture = statuses.map((status) => ({ method: "POST", path: "/agent/x", status,
      body: !aboutMail ? "{}" : mailLeak ? mail.body : masked(mail.body) }));
    if (mailStray) capture.push(stray);
    const replies = [];
    let turns = 0;
    const client = scriptedClient({
      SEND_SELF_MAIL: () => true,
      FIND_TEST_MAIL: () => ({ found: true, action }),
      READ_CAPTURE: () => capture.slice(),
      REOPEN_AND_PAINT: () => {
        if (mainGone) client.handles = ["hold"];
        return { closed: true, opened: true, tabs: [0, 1].map(() => ({
          cards: { layout: "cards", withAction: 1, painted: 1 }, table: { layout: "table", withAction: 1, painted: 1 } })) };
      },
      OPEN_CHAT: () => open,
      CHAT_QUERY: ([what]) => {
        if (what !== "send") return { busy: false, replies: replies.slice(), notices: [] };
        if (sendThrows) throw new Error("chat page gone");
        const first = turns++ === 0;
        capture.push({ method: "POST", path: "/agent/completions/chat", status: 200,
          body: (first ? askLeak : draftLeak) ? mail.body : masked(mail.body) });
        if (first ? askStray : draftStray) capture.push(stray);
        if (!(first && noReply)) replies.push(first ? reply : shown);
        return true;
      },
      TAKE_DRAFT: () => draft,
      CLOSE_CHAT: () => true,
    });
    return client;
  }
  async function run(options) {
    const client = world(options);
    const results = [];
    const pending = checkTestMail(client, "account1", mail, marker, results);
    const settled = pending.then(() => null, (e) => e);
    await vi.runAllTimersAsync();
    return { results, error: await settled, client };
  }

  it("passes d, c, h, e, f and g in that order, and closes the chat last", async () => {
    const { results, error, client } = await run();
    expect(error).toBe(null);
    expect(results).toEqual([true, true, true, true, true, true]);
    expect(client.calls.at(-1)[0]).toBe("CLOSE_CHAT");
  });

  it("never prints the card, the code, the mail's text or the reply", async () => {
    await run({ mailLeak: true, askLeak: true });
    const out = printed.join("\n");
    expect(printed.length).toBeGreaterThan(0);
    for (const secret of [TEST_CARD, TEST_CARD.replace(/ /g, ""), TEST_CODE, "The card on file is", shown]) {
      expect(out).not.toContain(secret);
    }
  });

  it("fails d when the add-on never gave the test mail an action", async () => {
    expect((await run({ action: "" })).results[0]).toBe(false);
  });

  it("fails c when the backend refused a request, or answered none", async () => {
    expect((await run({ statuses: [200, 401] })).results[1]).toBe(false);
    expect((await run({ statuses: [200, 403] })).results[1]).toBe(false);
    expect((await run({ statuses: [500] })).results[1]).toBe(false);
  });

  it("fails h when a request about the test mail carried its real values", async () => {
    expect((await run({ mailLeak: true })).results[2]).toBe(false);
  });

  it("fails f when the chat's turn sent a real value, though its reply shows them", async () => {
    expect((await run({ askLeak: true })).results[4]).toBe(false);
  });

  it("fails g when no draft opened, or its turn sent a real value", async () => {
    expect((await run({ draft: { found: false, text: "" } })).results[5]).toBe(false);
    expect((await run({ draftLeak: true })).results[5]).toBe(false);
    expect((await run({ draft: { found: true, text: "Card [CARD_ab1cda1b2c], code [CODE_ab1cda1b2c]." } })).results[5]).toBe(false);
  });

  it("fails f and asks nothing when the chat page did not open", async () => {
    const { results, client } = await run({ open: false });
    expect(results).toEqual([true, true, true, true, false]);
    expect(client.calls.some(([name]) => name === "CHAT_QUERY")).toBe(false);
  });

  it("fails h, f or g when a request without the test mail's subject carried a real value", async () => {
    expect((await run({ mailStray: true })).results[2]).toBe(false);
    expect((await run({ askStray: true })).results[4]).toBe(false);
    expect((await run({ draftStray: true })).results[5]).toBe(false);
  });

  it("fails d when no request about the test mail went out", async () => {
    expect((await run({ aboutMail: false })).results[0]).toBe(false);
  });

  it("fails f when the reply does not show the real values, or never came", async () => {
    expect((await run({ reply: "Card [CARD_ab1cda1b2c], code [CODE_ab1cda1b2c]." })).results[4]).toBe(false);
    expect((await run({ reply: "I could not find them." })).results[4]).toBe(false);
    expect((await run({ noReply: true })).results[4]).toBe(false);
  });

  it("reopens the window from a hold window, then closes the hold window from another one", async () => {
    const { client } = await run();
    const window = client.calls.filter(([name]) => ["OPEN_HOLD_WINDOW", "useWindow", "REOPEN_AND_PAINT", "CLOSE_HOLD_WINDOW"].includes(name));
    expect(window).toEqual([
      ["OPEN_HOLD_WINDOW", []], ["useWindow", ["hold"]], ["REOPEN_AND_PAINT", ["account1"]], ["useWindow", ["main"]], ["CLOSE_HOLD_WINDOW", []],
    ]);
  });

  it("keeps the hold window when no other window is left to attach to", async () => {
    const { client, results } = await run({ mainGone: true });
    expect(results[3]).toBe(true);
    expect(client.calls.some(([name]) => name === "CLOSE_HOLD_WINDOW")).toBe(false);
    expect(client.calls.filter(([name]) => name === "useWindow")).toEqual([["useWindow", ["hold"]]]);
  });

  it("closes the chat when a turn throws", async () => {
    const { error, client } = await run({ sendThrows: true });
    expect(error?.message).toBe("chat page gone");
    expect(client.calls.at(-1)[0]).toBe("CLOSE_CHAT");
  });
});

describe("the draft's own text (check g)", () => {
  const compose = (subject, html) => {
    const doc = new JSDOM(`<!doctype html><body>${html}</body>`).window.document;
    return {
      closed: false,
      document: { getElementById: (id) => (id === "msgSubject" ? { value: subject } : { contentDocument: doc }) },
      close() { this.closed = true; },
    };
  };

  it("reads the draft holding the marker without the quote, the cite line or the signature, and closes it unsent", async () => {
    const other = compose("Re: another mail", "Other text");
    const mine = compose("Re: TabMail smoke m1", `Card one<div class="moz-cite-prefix">On a day, someone wrote:</div>`
      + `<blockquote>quoted ${TEST_CODE}</blockquote><div class="moz-signature">-- sig</div>`);
    const out = await evaluate(TAKE_DRAFT, ["m1"], { Services: { wm: { getEnumerator: () => [other, mine] } } });
    expect(out).toEqual({ found: true, text: "Card one" });
    expect(mine.closed).toBe(true);
    expect(mine.ComposeCanClose()).toBe(true);
    expect(other.closed).toBe(false);
  });

  it("finds nothing when no draft holds the marker", async () => {
    const out = await evaluate(TAKE_DRAFT, ["m1"], { Services: { wm: { getEnumerator: () => [compose("Re: another", "x")] } } });
    expect(out).toEqual({ found: false, text: "" });
  });
});

describe("the reopened window's painted rows (check e)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** One main window, a folder tab plus another tab, and Inbox rows given as { action, painted }. */
  function thunderbird(rows) {
    const prefs = new Map();
    const folderView = (folderURI) => {
      const view = {
        gFolder: folderURI ? { URI: folderURI } : null,
        displayFolder: (uri) => { view.gFolder = { URI: uri }; },
        gDBView: { rowCount: rows.length, getMsgHdrAt: (i) => ({ getStringProperty: () => rows[i].action }) },
        threadPane: { updateThreadView: () => {} },
        threadTree: {
          getAttribute: () => (prefs.get("mail.threadpane.listview") === 1 ? "table" : "cards"),
          querySelectorAll: () => rows.map((r, index) => ({ index, classList: { contains: (c) => r.painted && c === `tm-action-${r.action}` } })),
        },
      };
      return { mode: { name: "mail3PaneTab" }, chromeBrowser: { contentWindow: view } };
    };
    const tabInfo = [folderView(null), { mode: { name: "contentTab" } }];
    const tabmail = {
      tabInfo,
      switchToTab: () => {},
      openTab: (_mode, { folderURI }) => tabInfo.push(folderView(folderURI)),
      closeTab: (tab) => tabInfo.splice(tabInfo.indexOf(tab), 1),
    };
    let windows = [{ close: () => { windows = []; } }];
    const inbox = { URI: "inbox-uri" };
    const globals = {
      Ci: { nsMsgFolderFlags: { Inbox: 1 } },
      ChromeUtils: { importESModule: () => ({ MailServices: { accounts: { getAccount: () => ({ incomingServer: { rootFolder: { getFolderWithFlags: () => inbox } } }) } } }) },
      Services: {
        prefs: {
          prefHasUserValue: (n) => prefs.has(n), getIntPref: (n) => prefs.get(n),
          setIntPref: (n, v) => prefs.set(n, v), clearUserPref: (n) => prefs.delete(n),
        },
        wm: { getEnumerator: () => windows.slice() },
        ww: { openWindow: () => ({ document: { getElementById: () => tabmail } }) },
      },
    };
    return { globals, prefs, tabInfo };
  }

  it("counts a row painted only when it carries its own action's class, in both tabs and both views", async () => {
    const { globals, prefs, tabInfo } = thunderbird([
      { action: "reply", painted: true }, { action: "none", painted: false }, { action: "", painted: false }, { action: "other", painted: true },
    ]);
    const pending = evaluate(REOPEN_AND_PAINT, ["account1"], globals);
    await vi.runAllTimersAsync();
    const out = await pending;
    const view = (layout) => ({ layout, rows: 4, withAction: 2, painted: 1 });
    expect(out).toEqual({ closed: true, opened: true, tabs: [0, 1].map(() => ({ cards: view("cards"), table: view("table") })) });
    expect(reopenedWindowCheck(out)).toBe(false);
    // The view pref is put back, and one folder tab is left for the next window to restore.
    expect(prefs.has("mail.threadpane.listview")).toBe(false);
    expect(tabInfo.filter((t) => t.mode.name === "mail3PaneTab")).toHaveLength(1);
  });
});

describe("the chat page's window actor (checks f and g)", () => {
  async function actorOn(html) {
    const dom = new JSDOM(`<!doctype html><body>${html}</body>`);
    globalThis.JSWindowActorChild = class {};
    try {
      const { TmSmokeChild } = await import("../scripts/smoke/actors/TmSmokeChild.sys.mjs");
      const actor = new TmSmokeChild();
      actor.document = dom.window.document;
      actor.contentWindow = dom.window;
      return { actor, document: dom.window.document };
    } finally {
      delete globalThis.JSWindowActorChild;
    }
  }
  const page = (button) => `<div id="user-input" contenteditable="true"></div>${button}
    <div class="agent-message"><div class="bubble-content">one</div></div>
    <div class="agent-message tool"><div class="bubble-content">tool call</div></div>
    <div class="agent-message loading">...</div>
    <div class="agent-message">two</div>
    <div class="system-message">  ${"n".repeat(130)}  </div>`;

  it("reads the replies without tool or loading bubbles, and the notices cut short", async () => {
    const { actor } = await actorOn(page('<button id="send-btn"></button>'));
    expect(actor.receiveMessage({ name: "replies", data: { noticeChars: SMOKE.noticeChars } })).toEqual({ busy: false, replies: ["one", "two"], notices: ["n".repeat(SMOKE.noticeChars)] });
  });

  it("is busy while the send button is a stop button or disabled", async () => {
    expect((await actorOn(page('<button id="send-btn" class="stop-mode"></button>'))).actor.receiveMessage({ name: "replies", data: { noticeChars: SMOKE.noticeChars } }).busy).toBe(true);
    expect((await actorOn(page('<button id="send-btn" disabled></button>'))).actor.receiveMessage({ name: "replies", data: { noticeChars: SMOKE.noticeChars } }).busy).toBe(true);
  });

  it("types the text, tells the page, and sends it", async () => {
    const { actor, document } = await actorOn(page('<button id="send-btn"></button>'));
    const seen = [];
    document.getElementById("user-input").addEventListener("input", (e) => seen.push(["input", e.target.textContent]));
    document.getElementById("send-btn").addEventListener("click", () => seen.push(["click"]));
    expect(actor.receiveMessage({ name: "send", data: { text: "hello" } })).toBe(true);
    expect(seen).toEqual([["input", "hello"], ["click"]]);
    expect(actor.receiveMessage({ name: "state" })).toEqual({ input: true, send: true });
    expect(actor.receiveMessage({ name: "other" })).toBe(null);
  });
});

describe("the command", () => {
  const script = fileURLToPath(new URL("../scripts/smoke/tb-smoke.mjs", import.meta.url));
  const runCommand = (path, args) => {
    try {
      return { status: 0, out: execFileSync(process.execPath, [path, ...args], { encoding: "utf8" }) };
    } catch (e) {
      return { status: e.status, out: e.stdout };
    }
  };

  it("fails with its usage on an unknown command, reached by path or through a symlink", () => {
    const link = join(mkdtempSync(join(tmpdir(), "tm-smoke-cli-")), "tb-smoke.mjs");
    symlinkSync(script, link);
    for (const path of [script, link]) {
      const { status, out } = runCommand(path, ["nothing"]);
      expect(status).toBe(2);
      expect(out).toMatch(/^FAIL usage: tb-smoke\.mjs install/);
    }
  });

  it("refuses an --app that is not there, before anything starts", () => {
    for (const app of [["--app"], ["--app", "/no/such/thunderbird"]]) {
      const { status, out } = runCommand(script, ["install", "--xpi", script, "--sha256", "0", ...app]);
      expect([status, out]).toEqual([2, "FAIL --app needs an existing Thunderbird program\n"]);
    }
  });

  it("exits 1 when a check fails: an XPI that is not the expected build, before Thunderbird starts", () => {
    const xpi = join(mkdtempSync(join(tmpdir(), "tm-smoke-cli-")), "addon.xpi");
    writeFileSync(xpi, "not the build");
    const { status, out } = runCommand(script, ["install", "--xpi", xpi, "--sha256", "0".repeat(64)]);
    expect(status).toBe(1);
    expect(out).toMatch(/^FAIL a: XPI sha256 [0-9a-f]{64} is not the expected 0{64}\n$/);
  });

  it("refuses an install without an existing XPI and its hash", () => {
    const { status, out } = runCommand(script, ["install", "--xpi", join(tmpdir(), "no-such-file.xpi"), "--sha256", "0"]);
    expect(status).toBe(2);
    expect(out).toMatch(/^FAIL install needs --xpi/);
  });
});

describe("check e: colours in a reopened window", () => {
  const view = (layout, withAction, painted) => ({ layout, rows: withAction, withAction, painted });
  const tab = (cards = [3, 3], table = [3, 3]) => ({ cards: view("thread-card", ...cards), table: view("thread-row", ...table) });
  const quiet = (fn) => { const log = console.log; console.log = () => {}; try { return fn(); } finally { console.log = log; } };

  it("passes when both tabs paint every row with an action, in card and table view", () => {
    expect(quiet(() => reopenedWindowCheck({ closed: true, opened: true, tabs: [tab(), tab()] }))).toBe(true);
  });

  it("checks every tab the reopened window restored, not just two", () => {
    expect(quiet(() => reopenedWindowCheck({ closed: true, opened: true, tabs: [tab(), tab(), tab()] }))).toBe(true);
    expect(quiet(() => reopenedWindowCheck({ closed: true, opened: true, tabs: [tab(), tab(), tab([3, 1])] }))).toBe(false);
  });

  it("fails when one row with an action is not painted, in either view", () => {
    expect(quiet(() => reopenedWindowCheck({ closed: true, opened: true, tabs: [tab(), tab([3, 2])] }))).toBe(false);
    expect(quiet(() => reopenedWindowCheck({ closed: true, opened: true, tabs: [tab([3, 3], [3, 2]), tab()] }))).toBe(false);
  });

  it("fails when no rendered row has an action, so nothing was checked", () => {
    expect(quiet(() => reopenedWindowCheck({ closed: true, opened: true, tabs: [tab([0, 0]), tab()] }))).toBe(false);
  });

  it("fails without the reopen or the second tab", () => {
    expect(quiet(() => reopenedWindowCheck({ closed: false, opened: true, tabs: [tab(), tab()] }))).toBe(false);
    expect(quiet(() => reopenedWindowCheck({ closed: true, opened: false, tabs: [] }))).toBe(false);
    expect(quiet(() => reopenedWindowCheck({ closed: true, opened: true, tabs: [tab()] }))).toBe(false);
    expect(quiet(() => reopenedWindowCheck({ closed: true, opened: true, tabs: [tab(), { cards: tab().cards }] }))).toBe(false);
    expect(quiet(() => reopenedWindowCheck(null))).toBe(false);
  });
});
