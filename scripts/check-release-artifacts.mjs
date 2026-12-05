/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Refuses any file the release build's attest job did not get from its build
// jobs as built (rules in scripts/release-checks.mjs):
//
//   node scripts/check-release-artifacts.mjs <folder> <name> <sha256> [<name> <sha256> ...]
//
// Exits 0 when the folder holds exactly the named files with their reported
// SHA-256s, 1 with one line per problem otherwise. This file only runs the
// check; nothing imports it.

import { artifactProblems } from "./release-checks.mjs";

function main(argv) {
  if (argv.length < 3) {
    console.error("check-release-artifacts: usage: check-release-artifacts.mjs <folder> <name> <sha256> [...]");
    return 1;
  }
  const [folder, ...pairs] = argv;
  const problems = artifactProblems(folder, pairs);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`check-release-artifacts: ${problem}`);
    return 1;
  }
  console.log(`check-release-artifacts: ${pairs.length / 2} files match their build jobs' SHA-256`);
  return 0;
}

process.exitCode = main(process.argv.slice(2));
