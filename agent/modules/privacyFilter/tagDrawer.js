/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// tagDrawer.js - draws placeholder tags.
// Follows iOS Shared/AI/PrivacyFilter/PrivacyTagDrawer.swift. Random, never derived from the value, so a tag says
// nothing about what it hides. The source is `crypto.getRandomValues`, and each index is drawn by rejection, so there is
// no modulo bias. Tests inject their own `randomBelow`.

import { PrivacyFilterError } from "./config.js";

/** A uniform integer in [0, bound) from the platform's secure random source. */
export function secureRandomBelow(bound) {
  const limit = Math.floor(0x100000000 / bound) * bound;
  const word = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(word);
    if (word[0] < limit) return word[0] % bound;
  }
}

/** A tag that holds at least the configured number of digits and is not in `used` (a Set of the tags the scope already
 * issued). A draw that misses either is drawn again, up to the configured cap; past it the step fails. */
export function drawTag(tagConfig, used, randomBelow = secureRandomBelow) {
  const first = Array.from(tagConfig.firstAlphabet);
  const rest = Array.from(tagConfig.alphabet);
  const digits = new Set(Array.from(tagConfig.digits));
  for (let draw = 0; draw < tagConfig.maximumDraws; draw++) {
    let tag = first[randomBelow(first.length)];
    for (let i = 1; i < tagConfig.length; i++) tag += rest[randomBelow(rest.length)];
    const digitCount = Array.from(tag).filter((c) => digits.has(c)).length;
    if (digitCount >= tagConfig.minimumDigits && !used.has(tag)) return tag;
  }
  throw new PrivacyFilterError("tagDrawExhausted");
}
