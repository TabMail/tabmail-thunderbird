/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// context.js - one scope's map between the values the filter hid and their placeholders.
// Follows iOS Shared/AI/PrivacyFilter/PrivacyFilterContext.swift. A chat session, a reply or edit job, or one request.
// It lives in memory only and is never stored, logged, synced or sent. Each filter call runs as one synchronous
// transaction on it, so no other code runs between its read and its write.

import { PrivacyFilterError } from "./config.js";

/** An empty map. Keys are JS strings, which are UTF-16: two spellings that only render alike are two keys.
 * - `byOriginal`: the original as written to its placeholder; the same original always gets the same placeholder.
 * - `bySpread`: a value as read (a detection's `spread`) to the placeholder that hides its other whole occurrences.
 * - `tags`: every tag the scope issued, so no tag is issued twice.
 * - `bytes`: UTF-8 bytes of the spread values the occurrence search is built from, for the bound. */
function emptyMap() {
  return { byOriginal: new Map(), bySpread: new Map(), tags: new Set(), bytes: 0 };
}

/** A copy of `map` a caller may change without touching the original. */
export function copyMap(map) {
  return { byOriginal: new Map(map.byOriginal), bySpread: new Map(map.bySpread), tags: new Set(map.tags), bytes: map.bytes };
}

export class PrivacyFilterContext {
  constructor(config) {
    this.bound = config.context;
    this.map = emptyMap();
  }

  /** Runs `change` on a copy of the map and keeps the copy only if `change` returns and the copy is within the bound, so
   * a failed call leaves the context as it was. The bound limits the map, never the content stored or sent: a call
   * past it sends nothing and fails closed. `change` must be synchronous. */
  transaction(change) {
    const copy = copyMap(this.map);
    const result = change(copy);
    this.checkBound(copy);
    this.map = copy;
    return result;
  }

  /** Throws when `map` is past the bound. */
  checkBound(map) {
    if (map.byOriginal.size > this.bound.maximumEntries || map.bytes > this.bound.maximumBytes) {
      throw new PrivacyFilterError("contextBound");
    }
  }

  /** A copy of the map, for tests and the later restore step. */
  get snapshot() {
    return copyMap(this.map);
  }
}
