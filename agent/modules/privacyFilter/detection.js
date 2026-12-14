/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// detection.js - one value detection found in a sent text.
// Follows iOS Shared/AI/PrivacyFilter/PrivacyDetection.swift.

/** A frozen detection: what a placeholder replaces, and why.
 * - `kind`: a kind from the config (`LINK`, ...).
 * - `span`: `{ start, end }`, the UTF-16 range in the sent text a placeholder replaces.
 * - `evidence`: the span plus what made it a detection (a link's replaced label words, a cue); a cut never lands in it.
 * - `original`: the sent text at `span`, exactly as written.
 * - `site`: for a link, the site its placeholder shows; null for no site.
 * - `spread`: the value also hidden wherever else it appears in the request, as read (without read-through characters,
 *   Markdown escapes and `&` entities), or null when the original stays local. */
export function makeDetection({ kind, span, evidence, original, site = null, spread = null }) {
  return Object.freeze({
    kind,
    span: Object.freeze({ start: span.start, end: span.end }),
    evidence: Object.freeze({ start: evidence.start, end: evidence.end }),
    original,
    site,
    spread,
  });
}
