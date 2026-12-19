/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// randomDetector.js - random-looking values (ids, keys, tokens) in a sent text, with no cue needed.
// Follows iOS Shared/AI/PrivacyFilter (the ID kind); every character set and number comes from `detection.random`.

/** Finds random-looking values. A run is letters and digits (the config's sets: ASCII only, so a non-ASCII letter or
 * digit ends it) joined by one or more separators, with up to `paddingMaximum` padding characters at its end when no
 * letter, digit or further padding follows them. Anything else ends a run: blocked text (a link, an app structure,
 * placeholder-shaped text, and for this rule an email address), a separator not between two pieces, a `.`, a space.
 * A run is hidden when it holds at least `minimumRun` letters and digits and one piece of at least `minimumPiece`
 * holds a letter and a digit with at least `minimumSwitches` changes between them, or when one of its pieces is a
 * listed prefix followed by exactly the joiner and a piece of at least `minimumPiece` holding a letter and either a
 * digit or an upper-case letter after its first character (`cus_NffrFeUfNVHib`). The whole run is the value. */
export class PrivacyRandomDetector {
  constructor(config) {
    this.random = config.detection.random;
    this.letterUnits = new Set(this.random.letters);
    this.digitUnits = new Set(this.random.digits);
    this.separatorUnits = new Set(this.random.separators);
    this.localUnits = new Set(this.random.addressLocalPart);
    this.domainUnits = new Set(this.random.addressDomain);
    this.prefixes = new Set(this.random.prefixes);
  }

  /** The email addresses in `units`, as `{ start, end }`: a local part of `addressLocalPart` characters, an `@`, and
   * at least two labels of `addressDomain` characters joined by `.`. Read outward from each `@`; the local part holds
   * no `@`, so each unit is read at most twice and the search is linear. */
  addresses(units) {
    const found = [];
    for (let at = 0; at < units.length; at++) {
      if (units[at] !== "@") continue;
      let start = at;
      while (start > 0 && this.localUnits.has(units[start - 1])) start -= 1;
      if (start === at) continue;
      let end = at + 1;
      let labels = 0;
      let labelsEnd = end;
      for (;;) {
        const labelStart = end;
        while (end < units.length && this.domainUnits.has(units[end])) end += 1;
        if (end === labelStart) break;
        labels += 1;
        labelsEnd = end;
        if (end + 1 < units.length && units[end] === "." && this.domainUnits.has(units[end + 1])) {
          end += 1;
          continue;
        }
        break;
      }
      if (labels >= 2) found.push({ start, end: labelsEnd });
    }
    return found;
  }

  /** The random-looking values in `units` (a string, read by UTF-16 unit) outside `blocked`, left to right, as
   * `{ start, end }`. */
  find(units, blocked) {
    const count = units.length;
    const closed = Uint8Array.from(blocked);
    for (const address of this.addresses(units)) closed.fill(1, address.start, address.end);
    const open = (index) => index < count && closed[index] === 0;
    const word = (index) => open(index) && (this.letterUnits.has(units[index]) || this.digitUnits.has(units[index]));
    const { padding, paddingMaximum } = this.random;
    const found = [];
    let index = 0;
    while (index < count) {
      if (!word(index)) {
        index += 1;
        continue;
      }
      const start = index;
      const pieces = [];
      const joins = [];
      let end = index;
      for (;;) {
        const pieceStart = end;
        while (word(end)) end += 1;
        pieces.push({ start: pieceStart, end });
        let next = end;
        while (open(next) && this.separatorUnits.has(units[next])) next += 1;
        if (next === end || !word(next)) break;
        joins.push(units.slice(end, next));
        end = next;
      }
      let valueEnd = end;
      let padded = end;
      while (padded - end < paddingMaximum && open(padded) && units[padded] === padding) padded += 1;
      if (padded > end && !(word(padded) || (open(padded) && units[padded] === padding))) valueEnd = padded;
      if (this.isRandom(units, pieces, joins)) found.push({ start, end: valueEnd });
      index = end;
    }
    return found;
  }

  /** Whether `text`, read whole with nothing blocked (its own addresses aside), holds a value this rule hides: the link
   * rule's third identifier test, for a link part, a host label, a `+` tag or a label word. */
  holdsRandomValue(text) {
    return this.find(text, new Uint8Array(text.length)).length > 0;
  }

  /** Whether a run of `pieces` (joined by `joins`) is random-looking: the long test or the prefix test. */
  isRandom(units, pieces, joins) {
    const random = this.random;
    let letterDigitCount = 0;
    for (const piece of pieces) letterDigitCount += piece.end - piece.start;
    if (letterDigitCount >= random.minimumRun && pieces.some((piece) => piece.end - piece.start >= random.minimumPiece
      && this.switches(units, piece) >= random.minimumSwitches)) return true;
    for (let at = 0; at + 1 < pieces.length; at++) {
      if (joins[at] !== random.prefixJoiner || !this.prefixes.has(units.slice(pieces[at].start, pieces[at].end))) continue;
      const body = pieces[at + 1];
      if (body.end - body.start < random.minimumPiece) continue;
      let letter = false;
      let digit = false;
      let upperAfterFirst = false;
      for (let i = body.start; i < body.end; i++) {
        if (this.digitUnits.has(units[i])) digit = true;
        else {
          letter = true;
          if (i > body.start && units[i] !== units[i].toLowerCase()) upperAfterFirst = true;
        }
      }
      if (letter && (digit || upperAfterFirst)) return true;
    }
    return false;
  }

  /** The number of changes between a letter and a digit inside `piece`, or -1 when it does not hold both. */
  switches(units, piece) {
    let letter = false;
    let digit = false;
    let switches = 0;
    for (let i = piece.start; i < piece.end; i++) {
      const isDigit = this.digitUnits.has(units[i]);
      if (isDigit) digit = true;
      else letter = true;
      if (i > piece.start && isDigit !== this.digitUnits.has(units[i - 1])) switches += 1;
    }
    return letter && digit ? switches : -1;
  }
}
