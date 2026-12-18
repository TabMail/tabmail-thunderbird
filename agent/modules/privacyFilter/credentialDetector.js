/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// credentialDetector.js - credentials found by their shape, and recovery codes after their cue.
// Follows iOS Shared/AI/PrivacyFilter/PrivacyCredentialDetector.swift.

import { inRanges } from "./config.js";
import { PrivacyCues } from "./cues.js";

/** Finds credentials by their shape, with no label (D2 9): keys known by their prefix, JSON web tokens, private key
 * blocks and the password in a connection string; and recovery or backup codes after their cue. A rule looks further
 * only where its first character is, and every run it measures is reused or not read again, so the whole text costs
 * time in proportion to its length whatever it holds (a hostile page read to the cap included). `units` is a string,
 * read by UTF-16 unit; ranges are `{ start, end }`. */
export class PrivacyCredentialDetector {
  constructor(config) {
    this.credential = config.detection.credential;
    this.recovery = config.detection.recovery;
    this.recoveryCues = new PrivacyCues(this.recovery.cues);
    this.wordUnits = new Set(this.credential.wordCharacters);
    // A credential is a password-kind value, so it ends as a labelled password does.
    this.trailingUnits = new Set(config.detection.password.trailingPunctuation);
    this.digitUnits = new Set(config.detection.code.digits);
    this.years = config.detection.code.years;
    this.whitespaceRanges = config.detection.whitespaceRanges;
    this.lineBreakUnits = new Set(config.detection.lineBreaks);
    this.prefixes = this.credential.prefixed.flatMap((entry, index) => entry.prefixes.map((units) => ({ units, entry: index })));
    // The prefixes that can start with each unit (both cases of an ASCII letter for an `ignoreCase` entry).
    this.prefixesByFirst = new Map();
    this.prefixes.forEach((prefix, index) => {
      const first = prefix.units[0];
      const firsts = new Set([first]);
      if (this.credential.prefixed[prefix.entry].ignoreCase) {
        firsts.add(first.toLowerCase());
        firsts.add(first.toUpperCase());
      }
      for (const unit of firsts) {
        if (!this.prefixesByFirst.has(unit)) this.prefixesByFirst.set(unit, []);
        this.prefixesByFirst.get(unit).push(index);
      }
    });
    // Each entry's body set, and the index of its run table (entries with the same set share one).
    this.bodySets = [];
    this.bodyTable = this.credential.prefixed.map((entry) => {
      const index = this.bodySets.findIndex((set) => set.text === entry.body);
      if (index >= 0) return index;
      this.bodySets.push({ text: entry.body, set: new Set(entry.body) });
      return this.bodySets.length - 1;
    });
  }

  /** The credentials in `units`, each `{ span, evidence }` (what is hidden, and the whole shape). Nothing touching a
   * `blocked` unit is taken. */
  credentials(units, blocked) {
    const blockedBefore = prefixCounts(blocked);
    const isFree = (range) => blockedBefore[range.end] === blockedBefore[range.start];
    const found = [...this.prefixed(units), ...this.jsonWebTokens(units), ...this.privateKeys(units), ...this.addressPasswords(units)];
    return found.filter((finding) => finding.span.end > finding.span.start && isFree(finding.evidence));
  }

  /** The recovery and backup codes in `units` (scalars in `text`), each `{ span, evidence }` (cue through code). */
  recoveryCodes(units, text, blocked) {
    const cues = this.recoveryCues.matches(text).map((match) => ({ start: match.start, end: match.end }));
    if (cues.length === 0) return [];
    const recovery = this.recovery;
    const characters = new Set(recovery.characters);
    const joiner = recovery.joiner;
    const blockedBefore = prefixCounts(blocked);
    // The cue each offset follows within the window: the latest one (cues come by start, so a later one overwrites).
    // Each cue marks at most a window of offsets.
    const cueAt = new Array(units.length + 1).fill(-1);
    cues.forEach((cue, index) => {
      for (let offset = cue.end; offset < Math.min(units.length, cue.end + recovery.window); offset++) cueAt[offset] = index;
    });
    const found = [];
    let index = 0;
    while (index < units.length) {
      if (!characters.has(units[index])) {
        index += 1;
        continue;
      }
      // A token: runs of characters joined by single joiners.
      const start = index;
      let end = index;
      let count = 0;
      while (end < units.length) {
        if (characters.has(units[end])) {
          count += 1;
          end += 1;
        } else if (units[end] === joiner && end + 1 < units.length && characters.has(units[end + 1])) {
          end += 1;
        } else {
          break;
        }
      }
      index = end;
      const cue = cueAt[start];
      if (cue < 0 || count < recovery.minimum || count > recovery.maximum) continue;
      if (!this.holdsDigit(units, start, end) || this.holdsYear(units, start, end)) continue;
      if (blockedBefore[end] !== blockedBefore[start]) continue;
      found.push({ span: { start, end }, evidence: { start: cues[cue].start, end } });
    }
    return found;
  }

  // Shapes

  prefixed(units) {
    const count = units.length;
    // The last run measured in each body set, [start, end): a body starting inside it ends where it ends, and one
    // starting before it is scanned only up to its start.
    const memoStart = this.bodySets.map(() => -1);
    const memoEnd = this.bodySets.map(() => -1);
    const runEnd = (start, table) => {
      if (memoStart[table] <= start && start <= memoEnd[table]) return memoEnd[table];
      const set = this.bodySets[table].set;
      let end = start;
      while (end < count && set.has(units[end])) {
        if (end === memoStart[table]) {
          end = memoEnd[table];
          break;
        }
        end += 1;
      }
      memoStart[table] = start;
      memoEnd[table] = end;
      return end;
    };
    const found = [];
    for (let index = 0; index < count; index++) {
      const candidates = this.prefixesByFirst.get(units[index]);
      if (!candidates) continue;
      for (const candidate of candidates) {
        const prefix = this.prefixes[candidate];
        if (index + prefix.units.length > count) continue;
        const entry = this.credential.prefixed[prefix.entry];
        if (!matchesAt(units, index, prefix.units, entry.ignoreCase)) continue;
        if (entry.wordEdge && index > 0 && this.wordUnits.has(units[index - 1])) continue;
        let bodyStart = index + prefix.units.length;
        if (entry.spaces) {
          const afterPrefix = bodyStart;
          while (bodyStart < count && this.isSpace(units, bodyStart)) bodyStart += 1;
          if (bodyStart === afterPrefix) continue;
        }
        if (bodyStart >= count) continue;
        // A body never takes the punctuation that ends its sentence (`Bearer <token>.`).
        let run = runEnd(bodyStart, this.bodyTable[prefix.entry]) - bodyStart;
        while (run > 0 && this.trailingUnits.has(units[bodyStart + run - 1])) run -= 1;
        if (run < entry.minimum) continue;
        const bodyEnd = bodyStart + (entry.exact ? entry.minimum : run);
        found.push({ span: { start: entry.keepPrefix ? bodyStart : index, end: bodyEnd }, evidence: { start: index, end: bodyEnd } });
      }
    }
    return found;
  }

  jsonWebTokens(units) {
    const token = this.credential.jsonWebToken;
    const part = new Set(token.part);
    const partEnds = nextOffsets(units.length, (i) => !part.has(units[i]));
    const found = [];
    for (let index = 0; index < units.length; index++) {
      if (!matchesAt(units, index, token.start, false)) continue;
      if (index > 0 && part.has(units[index - 1])) continue;
      const first = partEnds[index];
      if (first >= units.length || units[first] !== "." || !matchesAt(units, first + 1, token.start, false)) continue;
      let end = partEnds[first + 1];
      if (end + 1 < units.length && units[end] === "." && part.has(units[end + 1])) end = partEnds[end + 1];
      found.push({ span: { start: index, end }, evidence: { start: index, end } });
    }
    return found;
  }

  privateKeys(units) {
    const key = this.credential.privateKey;
    // The header and end lines naming the label, left to right.
    const headers = this.lines(units, key.begin);
    const ends = this.lines(units, key.end);
    const body = new Set(key.body);
    const found = [];
    let endIndex = 0;
    for (const header of headers) {
      while (endIndex < ends.length && ends[endIndex].start < header.end) endIndex += 1;
      if (endIndex < ends.length) {
        const span = { start: header.start, end: ends[endIndex].end };
        found.push({ span, evidence: span });
        continue;
      }
      // A key cut off: the base64 lines after its header.
      let end = header.end;
      let last = header.end;
      while (end < units.length && (body.has(units[end]) || this.isWhitespace(units, end))) {
        if (body.has(units[end])) last = end + 1;
        end += 1;
      }
      const span = { start: header.start, end: last };
      found.push({ span, evidence: span });
    }
    return found;
  }

  /** The `mark` + words + label + close lines of the private key rule, as ranges, left to right. */
  lines(units, mark) {
    const key = this.credential.privateKey;
    const words = new Set(key.words);
    const found = [];
    let index = 0;
    while (index < units.length) {
      if (!matchesAt(units, index, mark, false)) {
        index += 1;
        continue;
      }
      const wordsStart = index + mark.length;
      let wordsEnd = wordsStart;
      while (wordsEnd < units.length && wordsEnd - wordsStart < key.wordsMaximum && words.has(units[wordsEnd])) wordsEnd += 1;
      if (wordsEnd - wordsStart >= key.label.length && units.slice(wordsEnd - key.label.length, wordsEnd) === key.label
        && matchesAt(units, wordsEnd, key.close, false)) {
        found.push({ start: index, end: wordsEnd + key.close.length });
        index = wordsEnd + key.close.length;
      } else {
        index += 1;
      }
    }
    return found;
  }

  addressPasswords(units) {
    const address = this.credential.addressPassword;
    const scheme = new Set(address.schemeCharacters);
    const stops = new Set(address.stops);
    const count = units.length;
    const ends = (i) => this.isWhitespace(units, i) || stops.has(units[i]);
    // The last address run measured after a user, [start, end), and its last `@`. A user ends before the next `://`,
    // so each user is scanned once, and a later address's password starts at or after the last run's start.
    let run = { start: -1, end: -1, lastAt: -1 };
    const found = [];
    for (let index = 1; index < count; index++) {
      if (units[index] !== address.start[0] || !scheme.has(units[index - 1]) || !matchesAt(units, index, address.start, false)) continue;
      let user = index + address.start.length;
      while (user < count && !ends(user) && units[user] !== address.userEnd && units[user] !== address.passwordEnd) user += 1;
      if (user >= count || units[user] !== address.userEnd) continue;
      if (!(run.start <= user + 1 && user + 1 <= run.end)) {
        let end = user + 1;
        let lastAt = -1;
        while (end < count && !ends(end)) {
          if (units[end] === address.passwordEnd) lastAt = end;
          end += 1;
        }
        run = { start: user + 1, end, lastAt };
      }
      const at = run.lastAt;
      if (at <= user + 1) continue;
      let schemeStart = index;
      while (schemeStart > 0 && scheme.has(units[schemeStart - 1])) schemeStart -= 1;
      found.push({ span: { start: user + 1, end: at }, evidence: { start: schemeStart, end: at + 1 } });
    }
    return found;
  }

  // Helpers

  holdsDigit(units, start, end) {
    for (let i = start; i < end; i++) if (this.digitUnits.has(units[i])) return true;
    return false;
  }

  holdsYear(units, start, end) {
    let index = start;
    while (index < end) {
      if (!this.digitUnits.has(units[index])) {
        index += 1;
        continue;
      }
      let runEnd = index;
      while (runEnd < end && this.digitUnits.has(units[runEnd])) runEnd += 1;
      if (runEnd - index === 4) {
        const year = Number(units.slice(index, runEnd));
        if (year >= this.years[0] && year <= this.years[1]) return true;
      }
      index = runEnd;
    }
    return false;
  }

  isWhitespace(units, index) {
    return inRanges(this.whitespaceRanges, units.charCodeAt(index));
  }

  /** Whitespace that does not end a line. */
  isSpace(units, index) {
    return !this.lineBreakUnits.has(units[index]) && this.isWhitespace(units, index);
  }
}

/** next[i]: the first offset at or after i where `stops` holds, else `count`. */
function nextOffsets(count, stops) {
  const next = new Array(count + 1).fill(count);
  for (let index = count - 1; index >= 0; index--) next[index] = stops(index) ? index : next[index + 1];
  return next;
}

function prefixCounts(flags) {
  const counts = [0];
  for (let i = 0; i < flags.length; i++) counts.push(counts[i] + (flags[i] ? 1 : 0));
  return counts;
}

/** Whether `pattern` is at `index`, ASCII letters folded when `ignoringCase`. */
function matchesAt(units, index, pattern, ignoringCase) {
  if (index < 0 || index + pattern.length > units.length) return false;
  for (let offset = 0; offset < pattern.length; offset++) {
    const unit = units.charCodeAt(index + offset);
    const wanted = pattern.charCodeAt(offset);
    if (unit === wanted) continue;
    if (!ignoringCase) return false;
    const fold = (value) => (value >= 0x41 && value <= 0x5a ? value + 0x20 : value);
    if (fold(unit) !== fold(wanted)) return false;
  }
  return true;
}
