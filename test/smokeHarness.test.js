// The release smoke harness's pure parts (scripts/smoke): Marionette framing, the privacy verdict on captured request
// bodies, and the smoke profile's prefs.
import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Marionette, frameCommand, takeFrames } from "../scripts/smoke/marionette.mjs";
import { SMOKE_SUBJECT_PREFIX, TEST_CARD, TEST_CODE, privacyVerdict, shownValuesVerdict, testMail } from "../scripts/smoke/checks.mjs";
import {
  PROFILE_PREFS, SMOKE, activeHelperPath, allPassed, checkInstall, helperVerdict, installVerdict, launchArgs,
  oauthGoogleAccounts, reopenedWindowCheck, userJs,
} from "../scripts/smoke/tb-smoke.mjs";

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
  const filtered = (card = "[CARD_k3x9q]", code = "[CODE_m2p7z]") =>
    `{"messages":[{"content":"Subject: TabMail smoke ${marker}\\nThe card on file is ${card}.\\nYour verification code is ${code}."}]}`;

  it("passes when the card and code reach the backend only as placeholders", () => {
    const v = privacyVerdict(["{}", filtered()], marker);
    expect(v).toMatchObject({ pass: true, requests: 2, aboutMail: 1, leaks: 0, cardLines: 1, cardPlaceholders: 1,
      codeLines: 1, codePlaceholders: 1 });
  });

  it("fails on the card number, spaced or not, or the code", () => {
    expect(privacyVerdict([filtered(TEST_CARD)], marker)).toMatchObject({ pass: false, leaks: 1 });
    expect(privacyVerdict([filtered(TEST_CARD.replace(/ /g, ""))], marker)).toMatchObject({ pass: false, leaks: 1 });
    expect(privacyVerdict([filtered("[CARD_k3x9q]", TEST_CODE)], marker)).toMatchObject({ pass: false, leaks: 1 });
  });

  it("fails when a line lost its value without a placeholder", () => {
    expect(privacyVerdict([filtered("", "[CODE_m2p7z]")], marker)).toMatchObject({ pass: false, cardPlaceholders: 0 });
    expect(privacyVerdict([filtered("[CARD_k3x9q]", "[CODE_]")], marker)).toMatchObject({ pass: false, codePlaceholders: 0 });
    expect(privacyVerdict([filtered("[TEXT_k3x9q]")], marker)).toMatchObject({ pass: false, cardPlaceholders: 0 });
  });

  it("fails when no request carried the test mail, or none carried its lines", () => {
    expect(privacyVerdict(["{}", filtered().replace(marker, "other")], marker)).toMatchObject({ pass: false, aboutMail: 0 });
    expect(privacyVerdict([`{"subject":"TabMail smoke ${marker}"}`], marker)).toMatchObject({ pass: false, cardLines: 0 });
  });

  it("fails when the requests carried only one of the two lines", () => {
    const cardOnly = `{"content":"Subject: TabMail smoke ${marker}\\nThe card on file is [CARD_k3x9q]."}`;
    const codeOnly = `{"content":"Subject: TabMail smoke ${marker}\\nYour verification code is [CODE_m2p7z]."}`;
    expect(privacyVerdict([cardOnly], marker)).toMatchObject({ pass: false, cardLines: 1, codeLines: 0 });
    expect(privacyVerdict([codeOnly], marker)).toMatchObject({ pass: false, cardLines: 0, codeLines: 1 });
  });

  it("judges only the requests about the test mail", () => {
    const other = `{"content":"The card on file is ${TEST_CARD}."}`;
    expect(privacyVerdict([other, filtered()], marker)).toMatchObject({ pass: true, aboutMail: 1, leaks: 0 });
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
    expect(shownValuesVerdict(`Card ${TEST_CARD}, code ${TEST_CODE}, see [CODE_m2p7z].`, marker)).toMatchObject({ pass: false, placeholders: 1 });
  });

  it("fails on another number of six or more digits, but not on the test mail's marker", () => {
    expect(shownValuesVerdict(`Card ${TEST_CARD}, code ${TEST_CODE}, or 4000 0566 5566 5556.`, marker)).toMatchObject({ pass: false, invented: 1 });
    expect(shownValuesVerdict(`Card ${TEST_CARD}, code ${TEST_CODE}, ref 123-456.`, marker)).toMatchObject({ pass: false, invented: 1 });
    expect(shownValuesVerdict(`Card ${TEST_CARD}, code ${TEST_CODE}, about 12345.`, marker).pass).toBe(true);
    expect(shownValuesVerdict(`Re: TabMail smoke 123456${marker}: card ${TEST_CARD}, code ${TEST_CODE}.`, `123456${marker}`).pass).toBe(true);
  });
});

describe("the run's verdicts", () => {
  it("installs only an active, enabled and compatible add-on (check a)", () => {
    expect(installVerdict({ isActive: true, appDisabled: false, isCompatible: true })).toBe(true);
    expect(installVerdict({ isActive: false, appDisabled: false, isCompatible: true })).toBe(false);
    expect(installVerdict({ isActive: true, appDisabled: true, isCompatible: true })).toBe(false);
    expect(installVerdict({ isActive: true, appDisabled: false, isCompatible: false })).toBe(false);
    expect(installVerdict(null)).toBe(false);
  });

  it("refuses an XPI whose sha256 is not the expected one, before starting Thunderbird (check a)", async () => {
    const xpi = join(mkdtempSync(join(tmpdir(), "tm-smoke-xpi-")), "addon.xpi");
    writeFileSync(xpi, "not the build");
    expect(await checkInstall(xpi, "0".repeat(64))).toBe(false);
  });

  it("wants one helper, started by the smoke Thunderbird, on the smoke profile (check b)", () => {
    expect(helperVerdict({ registered: true, processes: 1, underProfile: 1 })).toBe(true);
    expect(helperVerdict({ registered: false, processes: 1, underProfile: 1 })).toBe(false);
    expect(helperVerdict({ registered: true, processes: 0, underProfile: 0 })).toBe(false);
    expect(helperVerdict({ registered: true, processes: 2, underProfile: 1 })).toBe(false);
    expect(helperVerdict({ registered: true, processes: 1, underProfile: 0 })).toBe(false);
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

describe("the helper Thunderbird starts", () => {
  const manifest = (dir, name, path) => {
    const file = join(dir, name);
    writeFileSync(file, JSON.stringify({ name: "tabmail_fts", path, type: "stdio" }));
    return file;
  };

  it("is the per-user manifest's helper when that manifest exists", () => {
    const dir = mkdtempSync(join(tmpdir(), "tm-smoke-"));
    const user = manifest(dir, "user.json", "/user/fts_helper");
    const system = manifest(dir, "system.json", "/system/fts_helper");
    expect(activeHelperPath([user, system])).toBe("/user/fts_helper");
  });

  it("falls back to the system manifest, and is null with none", () => {
    const dir = mkdtempSync(join(tmpdir(), "tm-smoke-"));
    const system = manifest(dir, "system.json", "/system/fts_helper");
    expect(activeHelperPath([join(dir, "missing.json"), system])).toBe("/system/fts_helper");
    expect(activeHelperPath([join(dir, "missing.json")])).toBe(null);
  });

  it("reads Thunderbird's per-user manifest first", () => {
    expect(SMOKE.userNativeHost.endsWith("Library/Mozilla/NativeMessagingHosts/tabmail_fts.json")).toBe(true);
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
