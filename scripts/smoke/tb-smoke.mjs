#!/usr/bin/env node
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Release smoke of the add-on on a real Thunderbird, driven over Marionette (no window, no keyboard or mouse).
//
//   node scripts/smoke/tb-smoke.mjs install --xpi <file> --sha256 <hex>   check a: install and enable the XPI, and try its contact piece
//   node scripts/smoke/tb-smoke.mjs install --xpi <file> --sha256 <hex> --app <Thunderbird.app/Contents/MacOS/thunderbird>
//                                              the same on another Thunderbird, in a new, empty, offline profile
//   node scripts/smoke/tb-smoke.mjs signin     Thunderbird in a window for the one manual sign-in (Gmail, then TabMail)
//   node scripts/smoke/tb-smoke.mjs run        checks b to i on the signed-in profile, headless
//
// Before a release, first bring the smoke's Thunderbird (SMOKE.app) to the current release version, and run `install` with
// `--app` on the current 140 ESR, the oldest version supported (from Mozilla's site, its checksum checked, in a folder of its
// own). The add-on uses code inside Thunderbird that Mozilla can change: an older copy proves nothing about today's.
//
// The smoke profile is its own folder (SMOKE.profileDir), started only with `-profile <dir> -no-remote`, so it never
// touches another profile or profiles.ini. Output is pass/fail lines and counts only, never mail or account text.
//
// Known limits: the test mail is sent from the account to itself, which the add-on treats as internal (a summary, then
// the action "none"), so action generation is not covered. Check e runs in a headless window, not on a real screen.

// The command only: it always runs, however the script is reached (a path through a symlink included).
import { existsSync } from "node:fs";
import { checkInstall, onOwnProfile, run, signin } from "./harness.mjs";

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
    const app = arg("--app");
    if (process.argv.includes("--app") && !(app && existsSync(app))) throw new Error("--app needs an existing Thunderbird program");
    process.exitCode = (await checkInstall(xpi, sha, app && onOwnProfile(app))) ? 0 : 1;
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
  throw new Error("usage: tb-smoke.mjs install --xpi <file> --sha256 <hex> [--app <program>] | signin | run");
}

main().catch((e) => {
  console.log(`FAIL ${e.message}`);
  process.exitCode = 2;
});
