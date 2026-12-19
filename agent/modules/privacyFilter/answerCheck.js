/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// answerCheck.js - reads a model answer (never restored text) against the placeholders its request carried: where each
// one stands in its exact fillable spelling, and whether anything placeholder-like is left over. An answer with anything
// left over is unresolved: it is not shown, stored or acted on.
// Follows iOS Shared/AI/PrivacyFilter/PrivacyAnswerCheck.swift.

import { fillableSpellings, PrivacyLiteralProjection, PrivacyPlaceholderPatterns } from "./placeholder.js";

/** Set in place of each exact match before the leftover rules run: no rule's pattern holds it, so taking a match out can
 * never join its two neighbours into a new match. */
export const MATCH_STAND_IN = "\ufffc";

export class PrivacyAnswerCheck {
  constructor(config) {
    this.patterns = new PrivacyPlaceholderPatterns(config);
  }

  /** Every exact fillable spelling of a carried placeholder in `answer`, its id in any letter case, left to right, as
   * `{ range: { start, end }, placeholder }` in UTF-16 offsets. A spelling runs from a `[` to the next `]` and holds no
   * other bracket, so matches never overlap. The `]` is looked for only as far as the longest carried spelling reaches,
   * so a long run of brackets costs linear time. */
  static exactMatches(answer, carried) {
    const spellings = new Map();
    for (const placeholder of carried) {
      for (const spelling of fillableSpellings(placeholder)) spellings.set(spelling, placeholder);
    }
    let longest = 0;
    for (const spelling of spellings.keys()) longest = Math.max(longest, spelling.length);
    const matches = [];
    let index = 0;
    while (index < answer.length) {
      const reach = Math.min(answer.length, index + longest);
      // The search stops at `reach`: a scan to the end from every bracket would cost time quadratic in a bracket run.
      const found = answer[index] === "[" && index + 1 < reach ? answer.slice(index + 1, reach).indexOf("]") : -1;
      const end = found === -1 ? -1 : index + 1 + found;
      if (end === -1) {
        index += 1;
        continue;
      }
      const placeholder = spellings.get(spellingWithLowerCasedId(answer.slice(index, end + 1)));
      if (placeholder !== undefined) {
        matches.push({ range: { start: index, end: end + 1 }, placeholder });
        index = end + 1;
      } else {
        index += 1;
      }
    }
    return matches;
  }

  /** Whether `answer` holds, besides the exact spellings of `carried`: (1) an id this scope issued in any form (bare,
   * another kind, escaped), matched after NFKC folding and lower-casing at ASCII letter-and-digit boundaries; (2) a
   * token-shaped run; (3) a link placeholder whose id was dropped. `issuedIds` is a Set of lower-case ids. */
  isUnresolved(answer, carried, issuedIds) {
    let standIns = "";
    let copied = 0;
    for (const match of PrivacyAnswerCheck.exactMatches(answer, carried)) {
      standIns += answer.slice(copied, match.range.start) + MATCH_STAND_IN;
      copied = match.range.end;
    }
    standIns += answer.slice(copied);
    // Swift decodes the units into a String first, which reads a lone surrogate as U+FFFD. Both are outside every id run,
    // the id alphabet and the host characters, so the lone surrogate is kept here with the same result.
    // The token forms are read as the literal rule reads the request (`PrivacyLiteralProjection`), so a literal the request
    // sent as a `[TEXT_n]` is a token here in every spelling that one was.
    const projected = new PrivacyLiteralProjection(standIns).units;
    if (this.patterns.tokenShaped.test(projected)) return true;
    if (this.patterns.holdsTagDroppedLink(projected)) return true;
    const folded = standIns.normalize("NFKC");
    const ids = new Set([...issuedIds, ...carried.map((placeholder) => placeholder.id)]);
    return PrivacyAnswerCheck.holdsBareId(folded.toLowerCase(), ids);
  }

  /** Whether a maximal run of ASCII letters and digits in `text` equals one of `ids`, that is, an id with no ASCII letter
   * or digit right before or after it (ids are ASCII letters and digits only). Read on UTF-16 code units in one pass,
   * never on graphemes: a scalar that joins the next one into a grapheme cannot move or hide the boundary. */
  static holdsBareId(text, ids) {
    let runStart = -1;
    for (let index = 0; index <= text.length; index++) {
      if (index < text.length && isIdUnit(text.charCodeAt(index))) {
        if (runStart === -1) runStart = index;
      } else if (runStart !== -1) {
        if (ids.has(text.slice(runStart, index))) return true;
        runStart = -1;
      }
    }
    return false;
  }
}

/** `spelling` (a `[` ... `]` run) with the run after its first `_`, up to a space or the `]`, in ASCII lower case: a token's id.
 * The kind and the site keep their case, so only a carried spelling whose id is written in another case comes out
 * equal to that spelling. */
function spellingWithLowerCasedId(spelling) {
  const start = spelling.indexOf("_");
  if (start === -1) return spelling;
  let end = spelling.indexOf(" ", start);
  if (end === -1) end = spelling.length - 1;
  // ASCII only: a letter such as the Kelvin sign, which lower-cases to `k`, is no id letter.
  return spelling.slice(0, start) + spelling.slice(start, end).replace(/[A-Z]/g, (c) => c.toLowerCase()) + spelling.slice(end);
}

function isIdUnit(unit) {
  return (unit >= 0x30 && unit <= 0x39) || (unit >= 0x61 && unit <= 0x7a) || (unit >= 0x41 && unit <= 0x5a);
}
