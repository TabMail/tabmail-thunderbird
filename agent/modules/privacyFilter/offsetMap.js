/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// offsetMap.js - moves an offset in a caller's text to the filtered text.
// Follows PrivacyOffsetMap in iOS Shared/AI/PrivacyFilter/PrivacyRequestFilter.swift.

import { inRanges } from "./config.js";

/** Moves a UTF-16 offset in a caller's text to the filtered text, through the deletion and the replacements: an offset
 * inside a replaced span moves to the end of its placeholder, and one at a span's start stays before it. A caller's caret
 * or marker offsets go through this, never into the text before filtering, where they could split a value. */
export class PrivacyOffsetMap {
  /** `replacements`: spans in the text after the deletion, left to right, each `{ span: { start, end }, length }` with
   * its placeholder's length. */
  constructor(original, deletion, replacements) {
    // For each offset in the caller's text, the same offset in the text after the deletion. A lone surrogate is deleted,
    // as the deletion step deletes it.
    const sentOffset = [];
    let kept = 0;
    for (const c of original) {
      const value = c.codePointAt(0);
      const deleted = (value >= 0xd800 && value <= 0xdfff) || inRanges(deletion.codePointRanges, value);
      for (let i = 0; i < c.length; i++) sentOffset.push(kept);
      if (!deleted) kept += c.length;
    }
    sentOffset.push(kept);
    this.sentOffset = sentOffset;
    this.replacements = replacements;
  }

  /** The filtered offset of `offset`, an offset in the caller's text from 0 to its UTF-16 length (clamped to it). */
  filteredOffset(offset) {
    const sent = this.sentOffset[Math.min(Math.max(offset, 0), this.sentOffset.length - 1)];
    let shift = 0;
    for (const { span, length } of this.replacements) {
      if (sent <= span.start) break;
      if (sent < span.end) return span.start + shift + length;
      shift += length - (span.end - span.start);
    }
    return sent + shift;
  }
}
