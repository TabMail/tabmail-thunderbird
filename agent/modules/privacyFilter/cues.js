/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// cues.js - words (code cues, password labels) found in a text with case ignored.
// Follows iOS Shared/AI/PrivacyFilter/PrivacyCues.swift (PrivacyScalarText and PrivacyCues).

/** A code point's lower case when that is one code point, else the code point itself. Per code point, never a whole
 * string's `toLowerCase()`: Swift's per-scalar mapping has no final-sigma rule, and a lone Σ lower-cases to σ here. */
export function fold(codePoint) {
  const lower = String.fromCodePoint(codePoint).toLowerCase();
  const first = lower.codePointAt(0);
  return lower.length === String.fromCodePoint(first).length ? first : codePoint;
}

/** `text` with every code point folded. */
export function folded(text) {
  let out = "";
  for (const c of text) out += String.fromCodePoint(fold(c.codePointAt(0)));
  return out;
}

/** The word boundary is ASCII letters and digits by design: every app's matcher writes the same test, where a
 * regular-expression `\b` differs between engines. */
export function isASCIIWordCharacter(value) {
  return (value >= 0x30 && value <= 0x39) || (value >= 0x41 && value <= 0x5a) || (value >= 0x61 && value <= 0x7a);
}

/** The read text as code points, each folded, with its UTF-16 offset (and one past the last). The text holds no lone
 * surrogate: the deletion step removed them. */
export function scalarText(text) {
  const foldedValues = [];
  const unitOffset = [0];
  for (const c of text) {
    foldedValues.push(fold(c.codePointAt(0)));
    unitOffset.push(unitOffset[unitOffset.length - 1] + c.length);
  }
  return { folded: foldedValues, unitOffset };
}

/** A list of words found in a text with case ignored. A word whose first or last character is an ASCII letter or digit
 * matches only where the text does not continue it with another ASCII letter or digit there; no other boundary is
 * checked, so a word in a script written without spaces matches inside a sentence. */
export class PrivacyCues {
  constructor(words) {
    this.words = words.map((word) => Array.from(word, (c) => fold(c.codePointAt(0))));
    this.byFirst = new Map();
    this.words.forEach((word, index) => {
      if (word.length === 0) return;
      if (!this.byFirst.has(word[0])) this.byFirst.set(word[0], []);
      this.byFirst.get(word[0]).push(index);
    });
  }

  /** Every occurrence of every word in `text` (a `scalarText`), as UTF-16 ranges `{ start, end, word }`, by start. */
  matches(text) {
    const f = text.folded;
    const found = [];
    for (let start = 0; start < f.length; start++) {
      const candidates = this.byFirst.get(f[start]);
      if (!candidates) continue;
      for (const index of candidates) {
        const word = this.words[index];
        const end = start + word.length;
        if (end > f.length) continue;
        let equal = true;
        for (let i = 0; i < word.length; i++) {
          if (f[start + i] !== word[i]) { equal = false; break; }
        }
        if (!equal) continue;
        if (isASCIIWordCharacter(word[0]) && start > 0 && isASCIIWordCharacter(f[start - 1])) continue;
        if (isASCIIWordCharacter(word[word.length - 1]) && end < f.length && isASCIIWordCharacter(f[end])) continue;
        found.push({ start: text.unitOffset[start], end: text.unitOffset[end], word: index });
      }
    }
    return found;
  }
}
