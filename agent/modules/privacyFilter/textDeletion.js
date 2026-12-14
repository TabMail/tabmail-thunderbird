/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// textDeletion.js - the first step on every text the filter sends.
// Follows iOS Shared/AI/PrivacyFilter/PrivacyTextDeletion.swift.

import { inRanges } from "./config.js";

/** `text` without the characters the backend deletes before the model (the configured code-point ranges), and without
 * any unpaired surrogate (Swift cannot hold one, and the backend deletes it). A value split by one of them would
 * otherwise pass detection and reach the model joined. Every configured range is below 0xD800, so a valid pair is never
 * touched. */
export function deleteFrom(text, deletion) {
  let out = "";
  for (const c of text) {
    const value = c.codePointAt(0);
    if (value >= 0xd800 && value <= 0xdfff) continue;
    if (inRanges(deletion.codePointRanges, value)) continue;
    out += c;
  }
  return out;
}
