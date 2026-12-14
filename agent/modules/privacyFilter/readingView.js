/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// readingView.js - the text detection reads.
// Follows iOS Shared/AI/PrivacyFilter/PrivacyReadingView.swift (its PrivacyScalarRanges is config.js `inRanges`).

import { inRanges } from "./config.js";

/** A sent text (already through the deletion) with the config's read-through characters left out, so a value split by
 * an invisible character (`48` + U+200B + `2911`) is read as one. Every view offset maps back to the sent text: the view
 * only leaves characters out, so each view unit is one sent unit, and a span covers every sent unit from its first unit
 * to its last, the left-out ones between included. */
export class PrivacyReadingView {
  constructor(sentText, readThrough) {
    let units = "";
    const offsets = [];
    let offset = 0;
    for (const c of sentText) {
      if (!inRanges(readThrough, c.codePointAt(0))) {
        for (let i = 0; i < c.length; i++) offsets.push(offset + i);
        units += c;
      }
      offset += c.length;
    }
    /** The view's text; index it by UTF-16 unit (`charCodeAt`). */
    this.text = units;
    this.sentOffsets = offsets;
  }

  /** The sent-text range `{ start, end }` a non-empty view range covers. */
  sentRange(start, end) {
    return { start: this.sentOffsets[start], end: this.sentOffsets[end - 1] + 1 };
  }
}
