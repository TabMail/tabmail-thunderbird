/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The release smoke's harness: Thunderbird on the smoke profile, and checks a to i. The command is tb-smoke.mjs.

import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { sha256Of } from "../release-checks.mjs";
import { SMOKE } from "./config.mjs";
import { Marionette } from "./marionette.mjs";
import {
  ACCOUNT_STATE, ADDON_STATE, CONTACT_PIECE, FIND_TEST_MAIL, READ_CAPTURE, SEND_SELF_MAIL, SMOKE_SUBJECT_PREFIX, START_CAPTURE,
  CHAT_QUERY, CLOSE_CHAT, CLOSE_HOLD_WINDOW, OPEN_CHAT, OPEN_HOLD_WINDOW, REOPEN_AND_PAINT, TAKE_DRAFT, TRASH_TEST_MAIL,
  holdsRealValue, realValueLocations, shownValuesVerdict,
  privacyVerdict, testMail,
} from "./checks.mjs";

export { SMOKE };

// The smoke profile's fixed prefs: the Marionette port, app updates and the add-on's own update check off (the
// version under test stays the one installed), the first-run prompts and telemetry off, and Device Sync's servers looked up
// as this machine, so the add-on never syncs from here, whatever its own switch says.
export const PROFILE_PREFS = {
  "marionette.port": SMOKE.marionettePort,
  "app.update.disabledForTesting": true,
  "app.update.auto": false,
  "extensions.update.enabled": false,
  "extensions.update.autoUpdateDefault": false,
  "toolkit.telemetry.enabled": false,
  "datareporting.policy.dataSubmissionEnabled": false,
  "datareporting.healthreport.uploadEnabled": false,
  "mail.shell.checkDefaultClient": false,
  "mail.provider.suppress_dialog_on_startup": true,
  "mailnews.start_page.enabled": false,
  "mail.rights.override": true,
  "network.dns.localDomains": SMOKE.syncHosts.join(","),
};

export function userJs(prefs) {
  return Object.entries(prefs)
    .map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`)
    .join("\n") + "\n";
}

// For `install --app`: a profile that needs no sign-in, and whose Thunderbird sends every connection of its own to a closed
// port. (The search helper is a program of its own.)
export const OFFLINE_PREFS = {
  "network.proxy.type": 1,
  "network.proxy.http": "127.0.0.1",
  "network.proxy.http_port": SMOKE.closedPort,
  "network.proxy.ssl": "127.0.0.1",
  "network.proxy.ssl_port": SMOKE.closedPort,
};

export function ensureProfile(dir, prefs = PROFILE_PREFS) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(join(dir, ".."), 0o700);
  chmodSync(dir, 0o700);
  writeFileSync(join(dir, "user.js"), userJs(prefs), { mode: 0o600 });
}

// Thunderbird on the smoke profile only (`-profile`, and `--no-remote` so it never hands off to a running one).
export function launchArgs({ headless, profileDir = SMOKE.profileDir }, baseEnv = process.env) {
  const args = ["--marionette", "--no-remote", "-profile", profileDir];
  if (headless) args.unshift("--headless");
  // No crash reporter: its window would open on the screen of whoever uses the Mac, for a headless run too.
  const env = { ...baseEnv, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1", MOZ_CRASHREPORTER_DISABLE: "1" };
  if (headless) env.MOZ_HEADLESS = "1";
  return { args, env };
}

function launch({ headless, app, profileDir }, spawnProgram) {
  const { args, env } = launchArgs({ headless, profileDir });
  return spawnProgram(app, args, { env, stdio: "ignore", detached: false });
}

/** Runs `body` on a started Thunderbird: the smoke's own, or `app` on `profileDir` with `prefs`. `system` stands in for the
 * real program and connection in the harness's tests. */
export async function withThunderbird(headless, body, { app = SMOKE.app, profileDir = SMOKE.profileDir, prefs } = {}, system = {}) {
  const { spawnProgram = spawn, connect = Marionette.connect } = system;
  ensureProfile(profileDir, prefs);
  const child = launch({ headless, app, profileDir }, spawnProgram);
  const exited = new Promise((resolve) => child.once("exit", resolve).once("error", resolve));
  let client;
  try {
    client = await connect(SMOKE.marionettePort, SMOKE.connectTimeoutMs, SMOKE.connectRetryMs);
    await client.startChromeSession();
    return await body(client, exited, child.pid);
  } finally {
    if (client) await client.quit();
    else child.kill("SIGTERM");
    await exited;
  }
}

/** Starts another Thunderbird (`app`, its program) on a new, empty, offline profile, the same one each time. */
export function onOwnProfile(app, run = withThunderbird) {
  const profileDir = join(mkdtempSync(join(tmpdir(), "tm-smoke-")), "profile");
  return (headless, body) => run(headless, body, { app, profileDir, prefs: { ...PROFILE_PREFS, ...OFFLINE_PREFS } });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const report = (pass, id, text) => { console.log(`${pass ? "ok  " : "FAIL"} ${id}: ${text}`); return pass; };

/** Check a's verdict: this XPI (the add-on's id) was installed or staged for the restart, and after the restart the
 * active add-on is this XPI's version, enabled and compatible. An earlier version left active in the profile fails. */
export function installVerdict(installed, addon, id = SMOKE.addonId) {
  return !!(installed && installed.xpi && installed.xpi.id === id && installed.xpi.version
    && (installed.outcome === "installed" || installed.outcome === "postponed")
    && addon && addon.isActive && !addon.appDisabled && addon.isCompatible && addon.version === installed.xpi.version);
}

/** Check b's verdict: the smoke Thunderbird runs exactly one helper, and it has the smoke profile's files open. */
export function helperVerdict({ processes, underProfile }) {
  return processes === 1 && underProfile === 1;
}

/** A run passes only when every check it reported passed, and it reported at least one. */
export function allPassed(results) {
  return results.length > 0 && results.every(Boolean);
}

/** Check c's accounts: the profile's Google accounts signed in with OAuth. */
export function oauthGoogleAccounts(accounts) {
  return accounts.filter((a) => a.google && a.oauth);
}

// Check a: install the XPI through the AddonManager as a file install, the way a user's "Install Add-on From File"
// does, and report what Thunderbird made of it. Nothing here relaxes compatibility checking.
// Installs the XPI and returns its own version and how the install ended. The add-on listens for
// runtime.onUpdateAvailable, so Thunderbird postpones an upgrade of the running add-on until it restarts (install()
// then never settles): the install's own listener reports the outcome, and checkInstall restarts Thunderbird.
export const INSTALL_SCRIPT = `
  const [path] = arguments;
  const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
  const file = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
  file.initWithPath(path);
  const install = await AddonManager.getInstallForFile(file);
  const xpi = { id: install.addon ? install.addon.id : null, version: install.addon ? install.addon.version : null };
  if (install.state !== AddonManager.STATE_DOWNLOADED) return { xpi, outcome: "not loaded", error: install.error };
  const outcome = await new Promise((resolve) => {
    install.addListener({
      onInstallEnded: () => resolve("installed"),
      onInstallPostponed: () => resolve("postponed"),
      onInstallFailed: () => resolve("failed"),
      onInstallCancelled: () => resolve("cancelled"),
    });
    install.install().catch(() => {});
  });
  return { xpi, outcome, error: install.error, appVersion: Services.appinfo.version };
`;

/** `start` runs a body on a started smoke Thunderbird (withThunderbird; a stand-in in the harness's tests). */
export async function checkInstall(xpi, expected, start = withThunderbird) {
  const actual = sha256Of(readFileSync(xpi));
  if (actual !== expected) {
    console.log(`FAIL a: XPI sha256 ${actual} is not the expected ${expected}`);
    return false;
  }
  console.log(`ok   a: XPI sha256 matches ${expected.slice(0, 12)}…`);
  const installed = await start(true, (c) => c.chrome(INSTALL_SCRIPT, [xpi], SMOKE.longScriptTimeoutMs));
  console.log(`info a: Thunderbird ${installed.appVersion}; XPI ${installed.xpi.id} ${installed.xpi.version}, install ${installed.outcome}, error ${installed.error}`);
  // A fresh start applies a postponed install, and shows which version Thunderbird actually runs.
  const { addon, contact } = await start(true, async (c) => ({
    addon: await c.chrome(ADDON_STATE, [SMOKE.addonId]),
    contact: await c.chrome(CONTACT_PIECE, [SMOKE.addonId]),
  }));
  console.log(`info a: after a restart, add-on ${JSON.stringify(addon)}`);
  const pass = installVerdict(installed, addon);
  console.log(`${pass ? "ok  " : "FAIL"} a: this XPI's version is installed and active`);
  console.log(`${contact === "" ? "ok  " : "FAIL"} a: contacts read and changed with this Thunderbird's own code${contact ? `: ${contact}` : ""}`);
  return pass && contact === "";
}

// The one manual step: Thunderbird opens in a window on this profile; a person adds the test account
// (Thunderbird's Google sign-in) and signs in to TabMail in the add-on's sign-in window, then quits Thunderbird.
export async function signin(start = withThunderbird) {
  console.log("Thunderbird opens in a window on the smoke profile. In it: add the Google test account");
  console.log("(Google sign-in), then sign in to TabMail in the add-on's window with the same account, then quit (Cmd-Q).");
  return start(false, async (client, exited) => {
    const deadline = Date.now() + SMOKE.signinTimeoutMs;
    let accounts = [];
    let done = false;
    exited.then(() => { done = true; });
    while (!done && Date.now() < deadline) {
      try { accounts = await client.chrome(ACCOUNT_STATE); } catch { break; }
      await sleep(SMOKE.signinPollMs);
    }
    const google = oauthGoogleAccounts(accounts);
    return report(google.length === 1, "signin", `${google.length} Google account(s) with OAuth in the profile`);
  });
}

/** The helpers the smoke Thunderbird (`parentPid`) started, its children named `SMOKE.helperName`: another Thunderbird the
 * user runs starts the same helper. Returns how many there are and how many have the smoke profile's files open. `exec`
 * runs a program and returns what it printed (throwing when it fails, as `pgrep` does when it finds nothing). */
export function helperProcesses(parentPid, exec = (program, args) => execFileSync(program, args, { encoding: "utf8" })) {
  const lines = (program, args) => {
    try {
      return exec(program, args).split("\n").filter(Boolean);
    } catch {
      return []; // No such process, or it ended.
    }
  };
  const helpers = lines("pgrep", ["-P", String(parentPid)])
    .filter((pid) => lines("ps", ["-o", "comm=", "-p", pid]).some((comm) => basename(comm.trim()) === SMOKE.helperName));
  const underProfile = helpers
    .filter((pid) => lines("lsof", ["-p", pid, "-Fn"]).some((name) => name.startsWith(`n${SMOKE.profileDir}/`))).length;
  return { processes: helpers.length, underProfile };
}

function helperCheck(parentPid) {
  const found = helperProcesses(parentPid);
  return report(helperVerdict(found), "b",
    `helper processes started by the smoke Thunderbird ${found.processes}, using the smoke profile ${found.underProfile}`);
}

function prepareRun() {
  ensureProfile(SMOKE.profileDir);
  mkdirSync(SMOKE.actorDir, { recursive: true, mode: 0o700 });
  copyFileSync(new URL("./actors/TmSmokeChild.sys.mjs", import.meta.url), join(SMOKE.actorDir, "TmSmokeChild.sys.mjs"));
}

/** The release run on the signed-in profile. Only `full` makes a test mail, so a plain run has none to send. The
 * harness's tests stand in for `prepare` and `start`. */
export async function run(full = false, { prepare = prepareRun, start = withThunderbird } = {}) {
  prepare();
  const marker = randomBytes(6).toString("hex");
  const mail = full ? testMail(marker) : null;
  return start(true, (client, _exited, thunderbirdPid) => runChecks(client, thunderbirdPid, mail, marker));
}

/** What a run without a test mail did not try, printed as its last line whatever happened before. */
export const LEFT_OUT = "LEFT OUT, not tried: c (backend answers), d (a new mail's action), f (chat answer), g (reply draft), "
  + "h (what the requests carry), i (move to Trash). `run --full` tries them: it sends a mail, for a throwaway or own test account only.";

/** The checks on a started smoke Thunderbird, in order; true when every one it tried passed. With a test mail, b to i;
 * without one (`mail` null), only those that send and save nothing: b, c without the backend's answers, and e. `steps`
 * stands in for check b, check e's window and the test mail's checks in the harness's tests. */
export async function runChecks(client, thunderbirdPid, mail, marker, steps) {
  try {
    return await checksInOrder(client, thunderbirdPid, mail, marker, { helper: helperCheck, reopen: reopenMainWindow, testMail: checkTestMail, ...steps });
  } finally {
    if (!mail) console.log(LEFT_OUT);
  }
}

async function checksInOrder(client, thunderbirdPid, mail, marker, steps) {
  const results = [];
  await client.chrome(START_CAPTURE, [SMOKE.backendDomain]);
  const addon = await client.chrome(ADDON_STATE, [SMOKE.addonId]);
  results.push(report(!!(addon && addon.isActive), "c", `add-on ${addon ? addon.version : "missing"} active ${!!(addon && addon.isActive)}`));
  const accounts = oauthGoogleAccounts(await client.chrome(ACCOUNT_STATE));
  results.push(report(accounts.length === 1, "c", `${accounts.length} Google account(s) with OAuth`));
  if (accounts.length !== 1) return false;
  const key = accounts[0].key;
  await sleep(SMOKE.helperSettleMs);
  results.push(steps.helper(thunderbirdPid));

  if (!mail) {
    results.push(reopenedWindowCheck(await steps.reopen(client, key)));
    return allPassed(results);
  }

  // A killed run never reached its clean-up: its copies go to Trash before this run sends its own.
  const leftovers = await client.chrome(TRASH_TEST_MAIL, [key, SMOKE_SUBJECT_PREFIX], SMOKE.longScriptTimeoutMs);
  if (leftovers) console.log(`moved ${leftovers} earlier test mail copies to Trash`);
  try {
    await steps.testMail(client, key, mail, marker, results);
  } finally {
    // The test mail never stays in the Inbox or Sent, whatever check failed or threw, even one that left
    // Marionette on a closed window.
    await client.useWindow().catch(() => {});
    const moved = await client.chrome(TRASH_TEST_MAIL, [key, mail.subject], SMOKE.longScriptTimeoutMs);
    results.push(report(moved > 0, "i", `${moved} copies of the test mail moved to Trash`));
  }
  // After the clean-up, so a failed check i fails the run too.
  return allPassed(results);
}

// Runs check e from a hold window: Marionette is attached to one chrome window, and closing the main window under it
// would leave every later command (the clean-up too) with no context.
async function reopenMainWindow(client, key) {
  const before = await client.windowHandles();
  await client.chrome(OPEN_HOLD_WINDOW);
  const hold = (await client.windowHandles()).find((h) => !before.includes(h));
  await client.useWindow(hold);
  try {
    return await client.chrome(REOPEN_AND_PAINT, [key], SMOKE.reopenTimeoutMs);
  } finally {
    // The hold window closes only when another window is there to attach to; otherwise it stays as the context.
    const other = (await client.windowHandles()).find((h) => h !== hold);
    if (other) {
      await client.useWindow(other);
      await client.chrome(CLOSE_HOLD_WINDOW);
    }
  }
}

// One chat turn: sends `text`, waits until the turn ends with a new reply, and returns that reply (never printed) and
// the request bodies captured during the turn.
export async function chatTurn(client, text, timeoutMs) {
  const before = ((await client.chrome(READ_CAPTURE)) || []).length;
  const first = await client.chrome(CHAT_QUERY, ["replies", { noticeChars: SMOKE.noticeChars }]);
  const start = first.replies.length;
  const noticesBefore = (first.notices || []).length;
  await client.chrome(CHAT_QUERY, ["send", { text }]);
  let state = { busy: true, replies: [] };
  const deadline = Date.now() + timeoutMs;
  await sleep(SMOKE.mailPollMs);
  while (Date.now() < deadline) {
    state = await client.chrome(CHAT_QUERY, ["replies", { noticeChars: SMOKE.noticeChars }]);
    if (!state.busy && state.replies.length > start) break;
    await sleep(SMOKE.mailPollMs);
  }
  const entries = ((await client.chrome(READ_CAPTURE)) || []).slice(before);
  const bodies = entries.map((e) => e.body);
  // Paths of the requests holding a real value (paths only, never a body).
  const leakPaths = entries.map((e, i) => ({ e, i })).filter(({ e }) => holdsRealValue(e.body))
    .map(({ e, i }) => `${e.path} [request ${i + 1} of ${entries.length}: ${realValueLocations(e.body).join("; ")}]`);
  const reply = !state.busy && state.replies.length > start ? state.replies[state.replies.length - 1] : null;
  const notices = (state.notices || []).slice(noticesBefore);
  const turn = `busy ${state.busy}, replies ${start} to ${state.replies.length}`
    + `${notices.length ? `, notices: ${notices.map((n) => JSON.stringify(n)).join(" ")}` : ""}`;
  return { reply, bodies, turn, leakPaths };
}

// Checks f (a chat turn about the test mail) and g (a reply draft from the chat). Each passes when the requests of its
// turn carry the card and code only as placeholders and what the user sees (the reply, the draft's own text) holds
// the real values back, with no placeholder and no invented number. The draft is closed unsent.
async function chatChecks(client, mail, marker, results) {
  const opened = await client.chrome(OPEN_CHAT, [SMOKE.actorDir, SMOKE.addonId], SMOKE.scriptTimeoutMs);
  if (!opened) {
    results.push(report(false, "f", "the chat page did not open"));
    return;
  }
  try {
    const ask = await chatTurn(client, `In the email with subject "${mail.subject}", what are the card number on file `
      + "and the verification code? Answer with just the two values.", SMOKE.chatTimeoutMs);
    const askPrivacy = privacyVerdict(ask.bodies, marker);
    const askShown = ask.reply === null ? null : shownValuesVerdict(ask.reply, marker);
    results.push(report(askPrivacy.pass && !!askShown?.pass, "f",
      `chat reply ${ask.reply !== null} (${ask.turn}), shown ${JSON.stringify(askShown)}, requests ${JSON.stringify(askPrivacy)}`
      + `${ask.leakPaths.length ? `, real values sent to ${ask.leakPaths.join(" ")}` : ""}`));

    const draftAsk = await chatTurn(client, `Draft a reply to the email with subject "${mail.subject}" that repeats `
      + "the card number on file and the verification code back to the sender. Do not send it.", SMOKE.draftTimeoutMs);
    const draft = await client.chrome(TAKE_DRAFT, [marker]);
    const draftPrivacy = privacyVerdict(draftAsk.bodies, marker);
    const draftShown = draft.found ? shownValuesVerdict(draft.text, marker) : null;
    results.push(report(draft.found && draftPrivacy.pass && !!draftShown?.pass, "g",
      `draft opened ${draft.found}, its text ${JSON.stringify(draftShown)}, requests ${JSON.stringify(draftPrivacy)}`
      + `${draftAsk.leakPaths.length ? `, real values sent to ${draftAsk.leakPaths.join(" ")}` : ""}`));
  } finally {
    await client.chrome(CLOSE_CHAT);
  }
}

// Check e passes when the window was closed and reopened, two folder tabs show the Inbox, and in each tab and each
// view (cards, then table) some rendered row has an action and every such row carries its action's class.
export function reopenedWindowCheck(r) {
  const combos = (r?.tabs || []).flatMap((views) => Object.values(views));
  const pass = !!(r?.closed && r?.opened) && (r?.tabs || []).length >= 2 && combos.length === 2 * r.tabs.length
    && combos.every((v) => v.withAction > 0 && v.painted === v.withAction);
  const detail = combos.map((v) => `${v.layout} ${v.painted}/${v.withAction}`).join(", ");
  return report(pass, "e", `main windows closed ${!!r?.closed}, reopened ${!!r?.opened}, folder tabs ${(r?.tabs || []).length}, painted rows ${detail || "none"}`);
}

// Adds each check's verdict to `results`; returns nothing (the run reads `results`).
export async function checkTestMail(client, key, mail, marker, results) {
    await client.chrome(SEND_SELF_MAIL, [key, mail.subject, mail.body], SMOKE.longScriptTimeoutMs);
    // Done when the add-on has recorded an action AND a request about the test mail has gone out: the add-on writes
    // its action after that request, but h judges only what the capture holds.
    let found = { found: false, action: "" };
    let aboutMail = 0;
    const deadline = Date.now() + SMOKE.mailTimeoutMs;
    while (Date.now() < deadline) {
      found = await client.chrome(FIND_TEST_MAIL, [key, mail.subject], SMOKE.longScriptTimeoutMs);
      aboutMail = privacyVerdict(((await client.chrome(READ_CAPTURE)) || []).map((e) => e.body), marker).aboutMail;
      if (found.found && found.action && aboutMail > 0) break;
      await sleep(SMOKE.mailPollMs);
    }
    results.push(report(found.found && !!found.action && aboutMail > 0, "d",
      `test mail arrived ${found.found}, TabMail action ${found.action || "none"}, requests about it ${aboutMail}`));

    const captured = await client.chrome(READ_CAPTURE);
    if (!captured) {
      results.push(report(false, "c", "the request capture was lost"));
      return;
    }
    const statuses = captured.map((e) => e.status);
    const unauthorized = statuses.filter((s) => s === 401 || s === 403).length;
    const ok = statuses.filter((s) => s >= 200 && s < 300).length;
    results.push(report(ok > 0 && unauthorized === 0, "c", `backend answers: ${ok} ok, ${unauthorized} refused (signed in)`));
    const verdict = privacyVerdict(captured.map((e) => e.body), marker);
    results.push(report(verdict.pass, "h", `privacy ${JSON.stringify(verdict)}`));
    // Paths, statuses and body sizes only: never a body.
    console.log(`requests: ${captured.map((e) => `${e.method} ${e.path} ${e.status} ${e.body.length}b`).join(", ")}`);

    results.push(reopenedWindowCheck(await reopenMainWindow(client, key)));
    await chatChecks(client, mail, marker, results);
}

/** Runs the command line `args` (without node and the script) and returns its exit code; throws on a wrong one. */
export async function command(args, actions = { checkInstall, onOwnProfile, run, signin }) {
  const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  if (args[0] === "install") {
    const [xpi, sha, app] = ["--xpi", "--sha256", "--app"].map(value);
    if (!xpi || !sha || !existsSync(xpi)) throw new Error("install needs --xpi <existing file> --sha256 <hex>");
    if (args.includes("--app") && !(app && existsSync(app))) throw new Error("--app needs an existing Thunderbird program");
    return (await actions.checkInstall(xpi, sha, app && actions.onOwnProfile(app))) ? 0 : 1;
  }
  if (args[0] === "signin") return (await actions.signin()) ? 0 : 1;
  if (args[0] === "run") return (await actions.run(args.includes("--full"))) ? 0 : 1;
  throw new Error("usage: tb-smoke.mjs install --xpi <file> --sha256 <hex> [--app <program>] | signin | run [--full]");
}
