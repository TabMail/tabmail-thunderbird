// The release smoke harness (scripts/smoke), without Thunderbird: Marionette framing and the client, the verdicts, the
// helper, chat and Trash checks against fakes, the run's check order, the chat page's actor, and the command.
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Marionette, frameCommand, takeFrames } from "../scripts/smoke/marionette.mjs";
import {
  ACCOUNT_STATE, ADDON_STATE, CHAT_QUERY, FIND_TEST_MAIL, READ_CAPTURE, SEND_SELF_MAIL, SMOKE_SUBJECT_PREFIX,
  START_CAPTURE, TEST_CARD, TEST_CODE, TRASH_TEST_MAIL, privacyVerdict, shownValuesVerdict, testMail,
} from "../scripts/smoke/checks.mjs";
import {
  PROFILE_PREFS, SMOKE, allPassed, chatTurn, checkInstall, checkTestMail, helperProcesses, helperVerdict,
  installVerdict, launchArgs, oauthGoogleAccounts, reopenedWindowCheck, runChecks, userJs,
} from "../scripts/smoke/harness.mjs";

/** A Marionette client whose chrome scripts are answered by `answers`, keyed by the script; records each call. */
function scriptedClient(answers) {
  const calls = [];
  return {
    calls,
    useWindow: async () => {},
    chrome: async (script, args = []) => {
      const name = Object.entries({ ACCOUNT_STATE, ADDON_STATE, CHAT_QUERY, FIND_TEST_MAIL, READ_CAPTURE, SEND_SELF_MAIL, START_CAPTURE, TRASH_TEST_MAIL })
        .find(([, text]) => text === script)?.[0] ?? "other";
      calls.push([name, args]);
      return answers[name] ? answers[name](args) : null;
    },
  };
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
    expect(out.leakPaths).toEqual(["/agent/completions/chat"]);
    expect(out.turn).toBe('busy false, replies 0 to 0, notices: "stopped"');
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
  const signedIn = (moved) => scriptedClient({
    ADDON_STATE: () => ({ isActive: true, version: "1" }),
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
    expect(order).toEqual(["START_CAPTURE", "ADDON_STATE", "ACCOUNT_STATE", `TRASH ${SMOKE_SUBJECT_PREFIX}`, `TRASH ${mail.subject}`]);
  });

  it("fails when a check fails, or only the clean-up does", async () => {
    expect(await checks(signedIn(2), async (_c, _k, _m, _k2, results) => { results.push(false); })).toBe(false);
    expect(await checks(signedIn(0), async (_c, _k, _m, _k2, results) => { results.push(true); })).toBe(false);
  });

  it("still moves the test mail to Trash when a check throws", async () => {
    const client = signedIn(2);
    const pending = runChecks(client, 77, mail, "m1", { helper: () => true, testMail: async () => { throw new Error("window gone"); } });
    const settled = pending.then(() => "resolved", (e) => e.message);
    await vi.runAllTimersAsync();
    expect(await settled).toBe("window gone");
    expect(client.calls.at(-1)).toEqual(["TRASH_TEST_MAIL", ["account1", mail.subject]]);
  });

  it("stops before sending any mail without exactly one signed-in Google account", async () => {
    const client = scriptedClient({ ADDON_STATE: () => ({ isActive: true }), ACCOUNT_STATE: () => [] });
    expect(await checks(client, async () => { throw new Error("must not run"); })).toBe(false);
    expect(client.calls.map(([name]) => name)).toEqual(["START_CAPTURE", "ADDON_STATE", "ACCOUNT_STATE"]);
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
    expect(actor.receiveMessage({ name: "replies" })).toEqual({ busy: false, replies: ["one", "two"], notices: ["n".repeat(120)] });
  });

  it("is busy while the send button is a stop button or disabled", async () => {
    expect((await actorOn(page('<button id="send-btn" class="stop-mode"></button>'))).actor.receiveMessage({ name: "replies" }).busy).toBe(true);
    expect((await actorOn(page('<button id="send-btn" disabled></button>'))).actor.receiveMessage({ name: "replies" }).busy).toBe(true);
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
  const command = fileURLToPath(new URL("../scripts/smoke/tb-smoke.mjs", import.meta.url));
  const runCommand = (path, args) => {
    try {
      return { status: 0, out: execFileSync(process.execPath, [path, ...args], { encoding: "utf8" }) };
    } catch (e) {
      return { status: e.status, out: e.stdout };
    }
  };

  it("fails with its usage on an unknown command, reached by path or through a symlink", () => {
    const link = join(mkdtempSync(join(tmpdir(), "tm-smoke-cli-")), "tb-smoke.mjs");
    symlinkSync(command, link);
    for (const path of [command, link]) {
      const { status, out } = runCommand(path, ["nothing"]);
      expect(status).toBe(2);
      expect(out).toMatch(/^FAIL usage: tb-smoke\.mjs install/);
    }
  });

  it("refuses an install without an existing XPI and its hash", () => {
    const { status, out } = runCommand(command, ["install", "--xpi", join(tmpdir(), "no-such-file.xpi"), "--sha256", "0"]);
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
