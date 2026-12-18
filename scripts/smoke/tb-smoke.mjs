#!/usr/bin/env node
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Release smoke of the add-on on a real Thunderbird, driven over Marionette (no window, no keyboard or mouse).
//
//   node scripts/smoke/tb-smoke.mjs install --xpi <file> --sha256 <hex>   check a: install and enable the XPI
//   node scripts/smoke/tb-smoke.mjs signin     Thunderbird in a window for the one manual sign-in (Gmail, then TabMail)
//   node scripts/smoke/tb-smoke.mjs run        checks b to i on the signed-in profile, headless
//
// The smoke profile is its own folder (SMOKE.profileDir), started only with `-profile <dir> -no-remote`, so it never
// touches another profile or profiles.ini. Output is pass/fail lines and counts only, never mail or account text.
//
// Known limits: the test mail is sent from the account to itself, which the add-on treats as internal (a summary, then
// the action "none"), so action generation is not covered. Check e runs in a headless window, not on a real screen.

import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Marionette } from "./marionette.mjs";
import {
  ACCOUNT_STATE, ADDON_STATE, FIND_TEST_MAIL, READ_CAPTURE, SEND_SELF_MAIL, SMOKE_SUBJECT_PREFIX, START_CAPTURE,
  CHAT_QUERY, CLOSE_CHAT, CLOSE_HOLD_WINDOW, OPEN_CHAT, OPEN_HOLD_WINDOW, REOPEN_AND_PAINT, TAKE_DRAFT, TRASH_TEST_MAIL,
  TEST_CARD, TEST_CODE, shownValuesVerdict,
  privacyVerdict, testMail,
} from "./checks.mjs";

export const SMOKE = {
  // The smoke's own copy of a Release build (`ditto` of the signed app, its quarantine flag cleared after checking
  // Mozilla's signature and notarization): the app in /Applications is Homebrew's, updates itself, and a first launch
  // of a quarantined app waits for a prompt on screen before it loads.
  app: join(homedir(), ".tabmail-tb-smoke", "Thunderbird.app", "Contents", "MacOS", "thunderbird"),
  profileDir: join(homedir(), ".tabmail-tb-smoke", "profile"),
  marionettePort: 2830,
  connectTimeoutMs: 60000,
  connectRetryMs: 500,
  addonId: "thunderbird@tabmail.ai",
  backendDomain: "tabmail.ai", // agent/modules/config.js SETTINGS.backendDomain (production)
  // The helper as the release .pkg installs it, and the two places that .pkg registers its native host.
  helperPath: "/Applications/TabMail.app/Contents/Resources/fts_helper",
  nativeHosts: ["/Library/Mozilla/NativeMessagingHosts/tabmail_fts.json",
    "/Library/Application Support/Mozilla/NativeMessagingHosts/tabmail_fts.json"],
  // Thunderbird's per-user native host manifest, read before the system ones.
  userNativeHost: join(homedir(), "Library", "Mozilla", "NativeMessagingHosts", "tabmail_fts.json"),
  helperSettleMs: 30000,
  // The chat's window actor is served from here: the one profile folder the extension process may read.
  actorDir: join(homedir(), ".tabmail-tb-smoke", "profile", "chrome", "tmsmoke"),
  chatTimeoutMs: 300000,
  draftTimeoutMs: 300000,
  mailPollMs: 15000,
  mailTimeoutMs: 600000,
  signinPollMs: 10000,
  signinTimeoutMs: 1800000,
};

// The smoke profile's fixed prefs: the Marionette port, app updates and the add-on's own update check off (the
// version under test stays the one installed), and the first-run prompts and telemetry off.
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
};

export function userJs(prefs) {
  return Object.entries(prefs)
    .map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`)
    .join("\n") + "\n";
}

export function ensureProfile(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(join(dir, ".."), 0o700);
  chmodSync(dir, 0o700);
  writeFileSync(join(dir, "user.js"), userJs(PROFILE_PREFS), { mode: 0o600 });
}

// Thunderbird on the smoke profile only (`-profile`, and `--no-remote` so it never hands off to a running one).
export function launchArgs({ headless }, baseEnv = process.env) {
  const args = ["--marionette", "--no-remote", "-profile", SMOKE.profileDir];
  if (headless) args.unshift("--headless");
  const env = { ...baseEnv, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" };
  if (headless) env.MOZ_HEADLESS = "1";
  return { args, env };
}

export function launch({ headless }) {
  const { args, env } = launchArgs({ headless });
  return spawn(SMOKE.app, args, { env, stdio: "ignore", detached: false });
}

export function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

async function withThunderbird(headless, body) {
  ensureProfile(SMOKE.profileDir);
  const child = launch({ headless });
  const exited = new Promise((resolve) => child.once("exit", resolve).once("error", resolve));
  let client;
  try {
    client = await Marionette.connect(SMOKE.marionettePort, SMOKE.connectTimeoutMs, SMOKE.connectRetryMs);
    await client.startChromeSession();
    return await body(client, exited, child.pid);
  } finally {
    if (client) await client.quit();
    else child.kill("SIGTERM");
    await exited;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const report = (pass, id, text) => { console.log(`${pass ? "ok  " : "FAIL"} ${id}: ${text}`); return pass; };

/** Check a's verdict on what the AddonManager reports: installed, enabled and compatible with this Thunderbird. */
export function installVerdict(addon) {
  return !!(addon && addon.isActive && !addon.appDisabled && addon.isCompatible);
}

/** Check b's verdict: the native host is registered, and the smoke Thunderbird runs exactly one helper, which has the
 * smoke profile's files open. */
export function helperVerdict({ registered, processes, underProfile }) {
  return registered && processes === 1 && underProfile === 1;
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
export const INSTALL_SCRIPT = `
  const [path, id] = arguments;
  const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
  const file = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
  file.initWithPath(path);
  const install = await AddonManager.getInstallForFile(file);
  const before = { state: install.state, error: install.error };
  let thrown = null;
  if (install.state === AddonManager.STATE_DOWNLOADED) {
    try { await install.install(); } catch (e) { thrown = String(e); }
  }
  const addon = await AddonManager.getAddonByID(id);
  return {
    appVersion: Services.appinfo.version,
    before, after: { state: install.state, error: install.error }, thrown,
    addon: addon && { version: addon.version, isActive: addon.isActive, appDisabled: addon.appDisabled,
                      userDisabled: addon.userDisabled, isCompatible: addon.isCompatible },
  };
`;

export async function checkInstall(xpi, expected) {
  const actual = sha256File(xpi);
  if (actual !== expected) {
    console.log(`FAIL a: XPI sha256 ${actual} is not the expected ${expected}`);
    return false;
  }
  console.log(`ok   a: XPI sha256 matches ${expected.slice(0, 12)}…`);
  const r = await withThunderbird(true, (c) => c.chrome(INSTALL_SCRIPT, [xpi, SMOKE.addonId], 120000));
  console.log(`info a: Thunderbird ${r.appVersion}; install state ${r.before.state}->${r.after.state}, error ${r.after.error}${r.thrown ? `, threw ${r.thrown}` : ""}`);
  console.log(`info a: add-on ${JSON.stringify(r.addon)}`);
  const pass = installVerdict(r.addon);
  console.log(`${pass ? "ok  " : "FAIL"} a: the add-on is installed and active`);
  return pass;
}

// The one manual step: Thunderbird opens in a window on this profile; a person adds the test account
// (Thunderbird's Google sign-in) and signs in to TabMail in the add-on's sign-in window, then quits Thunderbird.
async function signin() {
  console.log("Thunderbird opens in a window on the smoke profile. In it: add the Google test account");
  console.log("(Google sign-in), then sign in to TabMail in the add-on's window with the same account, then quit (Cmd-Q).");
  return withThunderbird(false, async (client, exited) => {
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

// The helper Thunderbird starts is the one named by the first native host manifest it finds: the per-user one (the
// helper's own self-update copy, tabmail-native-fts install_paths.rs) before the ones the .pkg installs.
export function activeHelperPath(manifests = [SMOKE.userNativeHost, ...SMOKE.nativeHosts]) {
  for (const m of manifests) {
    if (existsSync(m)) return JSON.parse(readFileSync(m, "utf8")).path;
  }
  return null;
}

// Counts only the helpers the smoke Thunderbird (`parentPid`) started: another Thunderbird the user runs starts the
// same helper binary from the same manifest.
function helperCheck(parentPid) {
  const host = SMOKE.nativeHosts.filter((p) => existsSync(p)).length;
  const helper = activeHelperPath() || SMOKE.helperPath;
  let pids = [];
  try {
    pids = execFileSync("pgrep", ["-P", String(parentPid)], { encoding: "utf8" }).split("\n").filter(Boolean)
      .filter((pid) => { try { return execFileSync("ps", ["-o", "comm=", "-p", pid], { encoding: "utf8" }).trim() === helper; } catch { return false; } });
  } catch {
    pids = [];
  }
  let underProfile = 0;
  for (const pid of pids) {
    try {
      const names = execFileSync("lsof", ["-p", pid, "-Fn"], { encoding: "utf8" }).split("\n");
      if (names.some((n) => n.startsWith("n" + SMOKE.profileDir + "/"))) underProfile++;
    } catch {
      // The process ended.
    }
  }
  return report(helperVerdict({ registered: host > 0, processes: pids.length, underProfile }), "b",
    `native host registered ${host > 0}, helper processes ${pids.length}, using the smoke profile ${underProfile}`);
}

async function run() {
  ensureProfile(SMOKE.profileDir);
  mkdirSync(SMOKE.actorDir, { recursive: true, mode: 0o700 });
  copyFileSync(new URL("./actors/TmSmokeChild.sys.mjs", import.meta.url), join(SMOKE.actorDir, "TmSmokeChild.sys.mjs"));
  const marker = randomBytes(6).toString("hex");
  const mail = testMail(marker);
  return withThunderbird(true, async (client, _exited, thunderbirdPid) => {
    const results = [];
    await client.chrome(START_CAPTURE, [SMOKE.backendDomain]);
    const addon = await client.chrome(ADDON_STATE, [SMOKE.addonId]);
    results.push(report(!!(addon && addon.isActive), "c", `add-on ${addon ? addon.version : "missing"} active ${!!(addon && addon.isActive)}`));
    const accounts = oauthGoogleAccounts(await client.chrome(ACCOUNT_STATE));
    results.push(report(accounts.length === 1, "c", `${accounts.length} Google account(s) with OAuth`));
    if (accounts.length !== 1) return false;
    const key = accounts[0].key;
    await sleep(SMOKE.helperSettleMs);
    results.push(helperCheck(thunderbirdPid));

    // A killed run never reached its clean-up: its copies go to Trash before this run sends its own.
    const leftovers = await client.chrome(TRASH_TEST_MAIL, [key, SMOKE_SUBJECT_PREFIX], 120000);
    if (leftovers) console.log(`moved ${leftovers} earlier test mail copies to Trash`);
    try {
      await checkTestMail(client, key, mail, marker, results);
    } finally {
      // The test mail never stays in the Inbox or Sent, whatever check failed or threw, even one that left
      // Marionette on a closed window.
      await client.useWindow().catch(() => {});
      const moved = await client.chrome(TRASH_TEST_MAIL, [key, mail.subject], 120000);
      results.push(report(moved > 0, "i", `${moved} copies of the test mail moved to Trash`));
    }
    // After the clean-up, so a failed check i fails the run too.
    return allPassed(results);
  });
}

// Runs check e from a hold window: Marionette is attached to one chrome window, and closing the main window under it
// would leave every later command (the clean-up too) with no context.
async function reopenMainWindow(client, key) {
  const before = await client.windowHandles();
  await client.chrome(OPEN_HOLD_WINDOW);
  const hold = (await client.windowHandles()).find((h) => !before.includes(h));
  await client.useWindow(hold);
  try {
    return await client.chrome(REOPEN_AND_PAINT, [key], 180000);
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
async function chatTurn(client, text, timeoutMs) {
  const before = ((await client.chrome(READ_CAPTURE)) || []).length;
  const first = await client.chrome(CHAT_QUERY, ["replies"]);
  const start = first.replies.length;
  const noticesBefore = (first.notices || []).length;
  await client.chrome(CHAT_QUERY, ["send", { text }]);
  let state = { busy: true, replies: [] };
  const deadline = Date.now() + timeoutMs;
  await sleep(SMOKE.mailPollMs);
  while (Date.now() < deadline) {
    state = await client.chrome(CHAT_QUERY, ["replies"]);
    if (!state.busy && state.replies.length > start) break;
    await sleep(SMOKE.mailPollMs);
  }
  const entries = ((await client.chrome(READ_CAPTURE)) || []).slice(before);
  const bodies = entries.map((e) => e.body);
  // Paths of the requests holding a real value (paths only, never a body).
  const leakPaths = entries.filter((e) => [TEST_CARD, TEST_CARD.replace(/ /g, ""), TEST_CODE].some((v) => e.body.includes(v)))
    .map((e) => e.path);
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
  const opened = await client.chrome(OPEN_CHAT, [SMOKE.actorDir, SMOKE.addonId], 60000);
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
async function checkTestMail(client, key, mail, marker, results) {
    await client.chrome(SEND_SELF_MAIL, [key, mail.subject, mail.body], 120000);
    // Done when the add-on has recorded an action AND a request about the test mail has gone out: the add-on writes
    // its action after that request, but h judges only what the capture holds.
    let found = { found: false, action: "" };
    let aboutMail = 0;
    const deadline = Date.now() + SMOKE.mailTimeoutMs;
    while (Date.now() < deadline) {
      found = await client.chrome(FIND_TEST_MAIL, [key, mail.subject], 120000);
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

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const command = process.argv[2];
  if (command === "install") {
    const xpi = arg("--xpi");
    const sha = arg("--sha256");
    if (!xpi || !sha || !existsSync(xpi)) throw new Error("install needs --xpi <existing file> --sha256 <hex>");
    process.exitCode = (await checkInstall(xpi, sha)) ? 0 : 1;
    return;
  }
  if (command === "signin") {
    process.exitCode = (await signin()) ? 0 : 1;
    return;
  }
  if (command === "run") {
    process.exitCode = (await run()) ? 0 : 1;
    return;
  }
  throw new Error("usage: tb-smoke.mjs install --xpi <file> --sha256 <hex> | signin | run");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.log(`FAIL ${e.message}`);
    process.exitCode = 2;
  });
}
