/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// codeDetector.js - one-time codes.
// Follows iOS Shared/AI/PrivacyFilter/PrivacyCodeDetector.swift. A run of digits, or of upper-case letters and digits,
// near a code cue. Never a time, an amount, a date or year, part of a longer number, or anything inside a link or an
// app structure. Texts are read by UTF-16 unit (`charCodeAt`); ranges are `{ start, end }`.

import { asciiLowercased, unitSet } from "./urlParts.js";

const HYPHEN = 0x2d, COLON = 0x3a, SPACE = 0x20;

export class PrivacyCodeDetector {
  constructor(config) {
    this.code = config.detection.code;
    this.pieceUnits = unitSet(this.code.pieceCharacters);
    this.digitUnits = unitSet(this.code.digits);
    this.upperUnits = unitSet(this.code.upperCaseLetters);
    this.splitUnits = unitSet(this.code.splitCharacters);
    this.numberSeparatorUnits = unitSet(this.code.numberSeparators);
    this.currencyUnits = unitSet(this.code.currencySymbols);
    /** Each structure prefix, ASCII lower case. */
    this.structurePrefixes = this.code.structurePrefixes.map(asciiLowercased);
  }

  /** The codes in `units` (a string), each `{ span, evidence }` (the evidence runs through its nearest cue). `cues` are
   * the code cues' ranges by start; nothing touching a `blocked` unit is a code. */
  find(units, cues, blocked) {
    // Pieces: maximal runs of piece characters.
    const pieces = [];
    let index = 0;
    while (index < units.length) {
      if (!this.pieceUnits.has(units.charCodeAt(index))) {
        index += 1;
        continue;
      }
      let end = index;
      while (end < units.length && this.pieceUnits.has(units.charCodeAt(end))) end += 1;
      pieces.push({ start: index, end });
      index = end;
    }
    // Chains: pieces joined by exactly one split character (`joins`). A chain of three or more is a longer number (a
    // card, a date) and holds no code; a pair that fails together is tried piece by piece.
    const found = [];
    const longestCue = cues.reduce((longest, cue) => Math.max(longest, cue.end - cue.start), 0);
    // Which units are in a cue; each unit is marked once, so overlapping cues stay linear.
    const inCue = new Uint8Array(units.length + 1);
    let reach = 0;
    for (const cue of cues) {
      if (cue.end <= reach) continue;
      for (let i = Math.max(cue.start, reach); i < cue.end; i++) inCue[i] = 1;
      reach = cue.end;
    }
    let first = 0;
    while (first < pieces.length) {
      let last = first;
      while (last + 1 < pieces.length && this.joins(pieces[last], pieces[last + 1], units, inCue)) last += 1;
      if (last - first < 2) {
        const chain = pieces.slice(first, last + 1);
        const match = this.candidate(chain, units, cues, longestCue, blocked);
        if (match) {
          found.push(match);
        } else if (chain.length === 2) {
          // A pair that is no code together may be a code beside another piece (`482193 X1Y2`), so each is tried
          // alone; this also hides a number beside one (`12345 67890` near a cue), the safer error.
          for (const piece of chain) {
            const single = this.candidate([piece], units, cues, longestCue, blocked);
            if (single) found.push(single);
          }
        }
      }
      first = last + 1;
    }
    return found;
  }

  /** The ranges of the app structures' values (`unique_id: 14`, `tabmail://...`): what follows a prefix, after any
   * separator and spaces, up to `isEnd` (a function of a UTF-16 unit). */
  structureRanges(units, isEnd) {
    const ranges = [];
    let index = 0;
    while (index < units.length) {
      const prefix = this.structurePrefixes.find((p) => {
        if (index + p.length > units.length) return false;
        for (let i = 0; i < p.length; i++) {
          let unit = units.charCodeAt(index + i);
          if (unit >= 0x41 && unit <= 0x5a) unit += 0x20;
          if (unit !== p.charCodeAt(i)) return false;
        }
        return true;
      });
      if (prefix === undefined) {
        index += 1;
        continue;
      }
      let end = index + prefix.length;
      while (end < units.length && (units.charCodeAt(end) === COLON || units.charCodeAt(end) === SPACE)) end += 1;
      while (end < units.length && !isEnd(units.charCodeAt(end))) end += 1;
      ranges.push({ start: index, end });
      index = Math.max(end, index + 1);
    }
    return ranges;
  }

  /** A run of exactly four digits in `piece` that is a year in the configured range. */
  holdsYear(piece, units) {
    let index = piece.start;
    while (index < piece.end) {
      if (!this.digitUnits.has(units.charCodeAt(index))) {
        index += 1;
        continue;
      }
      let end = index;
      while (end < piece.end && this.digitUnits.has(units.charCodeAt(end))) end += 1;
      if (end - index === 4) {
        const year = asciiInteger(units.slice(index, end));
        if (year !== null && year >= this.code.years[0] && year <= this.code.years[1]) return true;
      }
      index = end;
    }
    return false;
  }

  holdsDigit(range, units) {
    for (let i = range.start; i < range.end; i++) if (this.digitUnits.has(units.charCodeAt(i))) return true;
    return false;
  }

  /** Whether every unit of `range` is in one of `sets`. */
  allIn(range, units, ...sets) {
    for (let i = range.start; i < range.end; i++) {
      const unit = units.charCodeAt(i);
      if (!sets.some((set) => set.has(unit))) return false;
    }
    return true;
  }

  /** Two pieces with one split character between them, neither in a cue and each only upper-case letters and digits,
   * join when both hold a digit (`4821 9302`; across a hyphen, a digits-only piece needs `hyphenDigitsMinimum` digits),
   * or, across a hyphen, when a digits-only piece is a code's length (`KXR-T4P`, `ABCD-1234`; not `PIN-1234`'s cue or
   * `AES-256`). A word never joins a code, and a space never joins a word to a code. */
  joins(left, right, units, inCue) {
    if (right.start !== left.end + 1 || !this.splitUnits.has(units.charCodeAt(left.end))) return false;
    // A cue never joins a code (`2FA 482193`, `PIN-1234`).
    for (const piece of [left, right]) for (let i = piece.start; i < piece.end; i++) if (inCue[i]) return false;
    // Only a code's own characters join; a word stays out.
    if (![left, right].every((piece) => this.allIn(piece, units, this.digitUnits, this.upperUnits))) return false;
    const isHyphen = units.charCodeAt(left.end) === HYPHEN;
    if (this.holdsDigit(left, units) && this.holdsDigit(right, units)) {
      // Two short numbers across a hyphen are a range or a date part (`10-15 minutes`, `12-09`).
      const isShortNumber = (piece) => piece.end - piece.start < this.code.hyphenDigitsMinimum && this.allIn(piece, units, this.digitUnits);
      return !(isHyphen && (isShortNumber(left) || isShortNumber(right)));
    }
    if (!isHyphen) return false;
    // Letters and a short number across a hyphen name a standard or a variant (`AES-256`, `COVID-19`).
    const numbers = [left, right].filter((piece) => this.allIn(piece, units, this.digitUnits));
    return numbers.every((piece) => piece.end - piece.start >= this.code.digitsMinimum);
  }

  candidate(chain, units, cues, longestCue, blocked) {
    const span = { start: chain[0].start, end: chain[chain.length - 1].end };
    let count = 0, digits = 0, others = false;
    for (const piece of chain) {
      for (let i = piece.start; i < piece.end; i++) {
        const unit = units.charCodeAt(i);
        count += 1;
        if (this.digitUnits.has(unit)) digits += 1;
        else if (!this.upperUnits.has(unit)) others = true;
      }
    }
    const isDigits = digits === count;
    const isMixed = !others && digits > 0;
    const { code } = this;
    if (!((isDigits && count >= code.digitsMinimum && count <= code.digitsMaximum)
      || (isMixed && count >= code.mixedMinimum && count <= code.mixedMaximum))) return null;
    // Part of a number: a time, an amount, a date, a version.
    const at = (i) => units.charCodeAt(i);
    if (span.start >= 2 && this.numberSeparatorUnits.has(at(span.start - 1)) && this.digitUnits.has(at(span.start - 2))) return null;
    if (span.end + 1 < units.length && this.numberSeparatorUnits.has(at(span.end)) && this.digitUnits.has(at(span.end + 1))) return null;
    if (span.start >= 1 && this.currencyUnits.has(at(span.start - 1))) return null;
    if (span.end < units.length && this.currencyUnits.has(at(span.end))) return null;
    // A year anywhere in it: a lone year, a quarter or month with its year (`Q4 2024`, `2024-12`), `FY2024`.
    if (chain.some((piece) => this.holdsYear(piece, units))) return null;
    for (let i = span.start; i < span.end; i++) if (blocked[i]) return null;
    const cue = this.nearestCue(span, cues, longestCue);
    if (!cue) return null;
    return { span, evidence: { start: Math.min(span.start, cue.start), end: Math.max(span.end, cue.end) } };
  }

  /** The cue nearest `span` within the window on either side (an earlier one on a tie), or null. */
  nearestCue(span, cues, longestCue) {
    // Cues start in order; one that can reach the span starts at most a window past its end.
    const window = this.code.cueWindow;
    let low = 0, high = cues.length;
    const limit = span.end + window;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (cues[middle].start <= limit) low = middle + 1;
      else high = middle;
    }
    let best = null;
    for (let index = low - 1; index >= 0; index--) {
      const cue = cues[index];
      // A cue that reaches the span ends at most a window before it, so one starting further back than that and the
      // longest cue's length reaches nothing, nor does any before it.
      if (cue.start < span.start - window - longestCue) break;
      const distance = cue.end <= span.start ? span.start - cue.end : cue.start >= span.end ? cue.start - span.end : 0;
      if (distance <= window && distance <= (best ? best.distance : distance)) best = { cue, distance };
    }
    return best ? best.cue : null;
  }
}

/** Swift's `Int(String)` on a run of the configured digits: the value when every character is an ASCII digit, else null
 * (a configured digit outside ASCII never forms a year). */
function asciiInteger(text) {
  return /^[0-9]+$/.test(text) ? Number(text) : null;
}
