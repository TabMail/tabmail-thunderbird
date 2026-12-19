/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// encoded.js - stored AI text kept encoded: each hidden value stands as its keyed id (`[CODE_7k2qx9md4p]`), and the text's
// own id-to-value entries, `values` (`[{ kind, id, value }]`), are stored right beside it and live and die with it.
// - Provenance: a text read back from storage with its entries is an `EncodedText`; the filter carries a token of it whose
//   id is in its own entries, and sends every other token-shaped run, in it or in any fresh text, as a literal. The mark
//   travels in the type, so no request builder can forget it.
// - `values` read as absent when malformed (not an array, an entry missing a field): it never refuses its text.
// - Decode is one pass over the text's tokens, from its own entries only, and never reads what it wrote.
// The entries hold real values: never logged, never sent but beside their own text.

import { idKey } from "./placeholder.js";

/** An id in lower case, ASCII only (a Kelvin sign is not a `k`). */
export const lowerCasedId = (id) => id.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** A stored `values` field as entries `{ kind, id, value }` (ids in lower case), or none when it is malformed: not an
 * array, an entry that is not an object with string `kind`, `id` and `value`, or one id given two values. */
export function readValues(raw) {
  if (!Array.isArray(raw)) return [];
  const entries = [];
  const seen = new Map();
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object") return [];
    const { kind, id, value } = entry;
    if (typeof kind !== "string" || typeof id !== "string" || typeof value !== "string" || kind === "" || id === "") return [];
    const key = idKey(kind, lowerCasedId(id));
    if (seen.has(key)) {
      if (seen.get(key) !== value) return [];
      continue;
    }
    seen.set(key, value);
    entries.push({ kind, id: lowerCasedId(id), value });
  }
  return entries;
}

/** Entries as a map from id key (`idKey`) to value. */
export function entryMap(entries) {
  return new Map(entries.map((entry) => [idKey(entry.kind, entry.id), entry.value]));
}

/** A text read back from storage with its own entries (a stored `values` field, read by `readValues`). A text a tool
 * assembled around stored text (`EncodedText.joined`) holds its entries per region: only a token inside a region is read
 * with that region's entries, and the text between regions is fresh. `regions` are `{ start, end, values }` in UTF-16
 * units of `text`. */
export class EncodedText {
  constructor(text, values, regions = null) {
    if (typeof text !== "string") throw new TypeError("an encoded text is a string");
    this.text = text;
    this.values = readValues(values);
    this.regions = Object.freeze(regions ?? (this.values.length > 0 ? [Object.freeze({ start: 0, end: text.length, values: this.values })] : []));
    Object.freeze(this);
  }

  /** Serialized, an encoded text is its text: its entries (real values) never reach a JSON string. */
  toJSON() {
    return this.text;
  }

  /** `segments` (strings and encoded texts) joined: an encoded text whose regions are its encoded segments', or the plain
   * string when none of them has entries. */
  static joined(segments) {
    let text = "";
    const regions = [];
    for (const segment of segments) {
      if (segment instanceof EncodedText) {
        for (const region of segment.regions) regions.push(Object.freeze({ ...region, start: region.start + text.length, end: region.end + text.length }));
      }
      text += plainText(segment);
    }
    return regions.length === 0 ? text : new EncodedText(text, [], regions);
  }
}

/** A text the filter reads: an encoded text's text, or the fresh text itself. */
export const plainText = (text) => (text instanceof EncodedText ? text.text : text);

/** `text` with each token whose id is in `values` (its own stored entries) written as its value, in one pass; any other
 * token stays as it is (visible, never a leak). `patterns` is the config's `PrivacyPlaceholderPatterns`. */
export function decodeText(text, values, patterns) {
  const entries = entryMap(readValues(values));
  if (entries.size === 0) return text;
  return text.replace(patterns.token, (whole, kind, id, site) => {
    if (site !== undefined && kind !== patterns.siteKind) return whole;
    const value = entries.get(idKey(kind, lowerCasedId(id)));
    return value === undefined ? whole : value;
  });
}
