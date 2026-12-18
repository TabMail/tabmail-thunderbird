/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// cardDetector.js - full card numbers in a sent text.
// Follows iOS Shared/AI/PrivacyFilter/PrivacyCardDetector.swift.

const ZERO = "0".charCodeAt(0);

/** Finds full card numbers: groups of digits joined by short gaps of separators (`4111 1111 1111 1111`,
 * `5500-0000-0000-0004`, a number split across a table's cells), 13 to 19 digits that pass the Luhn check. No cue is
 * needed, and the whole number is hidden. A masked number (`**** 1111`) has too few digits to be found. */
export class PrivacyCardDetector {
  constructor(config) {
    this.card = config.detection.card;
    this.digitUnits = new Set(config.detection.code.digits);
    this.separatorUnits = new Set(this.card.separators);
  }

  /** The card numbers in `units` (a string, read by UTF-16 unit), left to right, as `{ start, end }`. Every chain of
   * whole groups that is a card counts, from every group: a card next to other digits (a date's year, an amount, the
   * next cell's number) may form a card with them too, and either way its own digits are hidden. Overlapping chains
   * are one finding. A chain holding blocked text (a link, an app structure, a placeholder) is no card. */
  find(units, blocked) {
    // Every run of digits, in order.
    const groups = [];
    let index = 0;
    while (index < units.length) {
      if (!this.digitUnits.has(units[index])) {
        index += 1;
        continue;
      }
      const start = index;
      while (index < units.length && this.digitUnits.has(units[index])) index += 1;
      groups.push({ start, end: index });
    }
    const card = this.card;
    const found = [];
    for (let first = 0; first < groups.length; first++) {
      let last = first;
      let digits = 0;
      while (last < groups.length && groups[last].end - groups[last].start >= card.groupDigitsMinimum
        && (last === first || this.joined(groups[last - 1], groups[last], units))) {
        digits += groups[last].end - groups[last].start;
        if (digits > card.digitsMaximum) break;
        const number = { start: groups[first].start, end: groups[last].end };
        if (digits >= card.digitsMinimum && passesLuhn(groups, first, last, units) && !anyBlocked(blocked, number)) {
          // Chains come by start, so one overlapping the last finding joins it.
          const previous = found[found.length - 1];
          if (previous && number.start < previous.end) {
            found[found.length - 1] = { start: previous.start, end: Math.max(previous.end, number.end) };
          } else {
            found.push(number);
          }
        }
        last += 1;
      }
    }
    return found;
  }

  /** Whether only separators, and no more than the longest gap of them, stand between two groups. */
  joined(left, right, units) {
    if (right.start - left.end > this.card.gapMaximum) return false;
    for (let i = left.end; i < right.start; i++) if (!this.separatorUnits.has(units[i])) return false;
    return true;
  }
}

function anyBlocked(blocked, range) {
  for (let i = range.start; i < range.end; i++) if (blocked[i]) return true;
  return false;
}

/** The Luhn check over the digits of groups `first` to `last`: from the last, every second digit doubled (less 9 past
 * 9), the sum a multiple of 10. */
function passesLuhn(groups, first, last, units) {
  let sum = 0;
  let doubled = false;
  for (let g = last; g >= first; g--) {
    for (let index = groups[g].end - 1; index >= groups[g].start; index--) {
      let digit = units.charCodeAt(index) - ZERO;
      if (doubled) {
        digit *= 2;
        if (digit > 9) digit -= 9;
      }
      sum += digit;
      doubled = !doubled;
    }
  }
  return sum % 10 === 0;
}
