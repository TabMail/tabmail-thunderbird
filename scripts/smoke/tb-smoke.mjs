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
//   node scripts/smoke/tb-smoke.mjs run        the checks that send and save nothing (b, e, and c without the backend's answers), on the
//                                              signed-in profile, headless; its last line names the checks it left out
//   node scripts/smoke/tb-smoke.mjs run --full checks b to i: sends a test mail and asks the chat, so only for a throwaway or own
//                                              test account, never somebody's mailbox
//
// The mail and saving part can also be tried before a release without a real account: in a throwaway profile whose mail
// comes from a mail server on this machine, with example.com addresses.
//
// Before a release, first bring the smoke's Thunderbird (SMOKE.app) to the current release version, and run `install` with
// `--app` on the current 140 ESR, the oldest version supported (from Mozilla's site, its checksum checked, in a folder of its
// own). The add-on uses code inside Thunderbird that Mozilla can change: an older copy proves nothing about today's.
//
// The smoke profile is its own folder (SMOKE.profileDir), started only with `-profile <dir> -no-remote`, so it never
// touches another profile or profiles.ini. Output is pass/fail lines and counts only, never mail or account text.
//
// Device Sync never connects from a profile this script starts. But a start on the signed-in profile, whatever the command,
// is a real one: Thunderbird fetches the account's new mail, and the add-on may send it to the backend for summaries.
//
// Known limits: check e needs an email with an action in the Inbox. The test mail of `run --full` is sent from the account
// to itself, which the add-on treats as internal (a summary, then the action "none"), so action generation is not covered.
// Check e runs in a headless window, not on a real screen.

// The command only: it always runs, however the script is reached (a path through a symlink included).
import { command } from "./harness.mjs";

command(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => {
  console.log(`FAIL ${e.message}`);
  process.exitCode = 2;
});
