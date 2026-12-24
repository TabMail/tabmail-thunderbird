/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The release smoke's settings: paths, the Marionette port, and every wait and limit.

import { homedir } from "node:os";
import { join } from "node:path";

export const SMOKE = {
  // The smoke's own copy of a Release build (`ditto` of the signed app, its quarantine flag cleared after checking
  // Mozilla's signature and notarization): the app in /Applications is Homebrew's, updates itself, and a first launch
  // of a quarantined app waits for a prompt on screen before it loads.
  app: join(homedir(), ".tabmail-tb-smoke", "Thunderbird.app", "Contents", "MacOS", "thunderbird"),
  profileDir: join(homedir(), ".tabmail-tb-smoke", "profile"),
  marionettePort: 2830,
  closedPort: 9, // Nothing listens here: the proxy of an offline profile.
  connectTimeoutMs: 60000,
  connectRetryMs: 500,
  addonId: "thunderbird@tabmail.ai",
  syncHosts: ["sync.tabmail.ai", "sync.tabmail.dev"], // Every Device Sync host the add-on accepts (tmDeviceSync.sys.mjs).
  backendDomain: "tabmail.ai", // agent/modules/config.js SETTINGS.backendDomain (production)
  // The search helper's file name, wherever its native host manifest puts it (the .pkg's copy or its own update).
  helperName: "fts_helper",
  helperSettleMs: 30000,
  // The chat's window actor is served from here: the one profile folder the extension process may read.
  actorDir: join(homedir(), ".tabmail-tb-smoke", "profile", "chrome", "tmsmoke"),
  chatTimeoutMs: 300000,
  draftTimeoutMs: 300000,
  mailPollMs: 15000,
  mailTimeoutMs: 600000,
  signinPollMs: 10000,
  signinTimeoutMs: 1800000,
  // Marionette script limits: the default, the mail and install scripts', and check e's window reopen.
  scriptTimeoutMs: 60000,
  longScriptTimeoutMs: 120000,
  reopenTimeoutMs: 180000,
  // Waits inside the chrome scripts: the poll step, check e's windows, rows and view switch, and the chat page's start.
  scriptPollMs: 250,
  windowsClosedMs: 20000,
  windowOpenedMs: 60000,
  inboxRowsMs: 30000,
  viewSettleMs: 3000,
  chatOpenTries: 30,
  chatOpenPollMs: 1000,
  chatStateMs: 3000,
  // How much of each of the add-on's notices the chat actor returns.
  noticeChars: 120,
};
