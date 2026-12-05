/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Refuses a release tag the unsigned release build must not build (rules in
// scripts/release-checks.mjs):
//
//   node scripts/check-release-tag.mjs <tag> <main-ref>
//
// Exits 0 when the tag may be built, 1 with the reason otherwise. This file only
// runs the check; nothing imports it.

import { tagProblem } from "./release-checks.mjs";

function main(argv) {
  if (argv.length !== 2) {
    console.error("check-release-tag: usage: check-release-tag.mjs <tag> <main-ref>");
    return 1;
  }
  const [tag, mainRef] = argv;
  const problem = tagProblem(tag, mainRef);
  if (problem) {
    console.error(`check-release-tag: ${problem}`);
    return 1;
  }
  console.log(`check-release-tag: ${tag} is on ${mainRef} and names version ${tag.slice(1)}`);
  return 0;
}

process.exitCode = main(process.argv.slice(2));
