/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Compares a built XPI with the files of a commit (rules in
// scripts/release-checks.mjs): its file entries must be exactly the tracked
// files web-ext ships from that commit, each byte-equal to the commit's blob.
//
//   node scripts/check-xpi-source.mjs <path/to/addon.xpi> <commit>
//
// The release build runs it in its attest job, which installs no package, on a
// fresh checkout of the tag. Exits 0 when the XPI matches, 1 with one line per
// problem otherwise. This file only runs the check; nothing imports it.

import { readFileSync } from "node:fs";
import { xpiSourceProblems } from "./release-checks.mjs";

function main(argv) {
  if (argv.length !== 2) {
    console.error("check-xpi-source: usage: check-xpi-source.mjs <path/to/addon.xpi> <commit>");
    return 1;
  }
  const [xpiPath, commit] = argv;
  const problems = xpiSourceProblems(readFileSync(xpiPath), commit);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`check-xpi-source: ${problem}`);
    console.error(`check-xpi-source: ${xpiPath}: ${problems.length} problem(s)`);
    return 1;
  }
  console.log(`check-xpi-source: ${xpiPath} holds exactly the shipped files of ${commit}`);
  return 0;
}

process.exitCode = main(process.argv.slice(2));
