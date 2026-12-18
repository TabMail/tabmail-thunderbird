/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// hiddenValue.js - the values an AI request hid that stand in the text its answer was stored as.
// Follows iOS Shared/AI/PrivacyFilter/PrivacyHiddenValue.swift. An entry is `{ kind, value }`: its kind is one of the
// config's kinds (never the literal kind), its value the original exactly as the stored text holds it. A list is stored
// beside that text (a summary, the knowledge base), so a later request that sends the text, in any context, hides the
// value again (`PrivacyRequestFilter.seeding`). No placeholder is stored: a seeding context issues its own.
//
// Two entries are equal only when their kinds and values have the same UTF-16 code units (`===`), never by canonical
// equivalence: two spellings that only render alike are two values, as they are two originals in a context.

import { PrivacyOccurrenceIndex } from "./occurrenceIndex.js";

/** Whether `left` sorts before `right`: by kind, then by value, each by UTF-16 code units (JavaScript's string order),
 * as every app sorts a list, so equal lists encode to equal strings. */
function precedes(left, right) {
  if (left.kind !== right.kind) return left.kind < right.kind;
  return left.value < right.value;
}

/** `values` (any iterable of entries) sorted and without duplicates: the one form a list is stored, compared and sent
 * in. */
export function hiddenList(values) {
  const unique = new Map();
  for (const { kind, value } of values) unique.set(JSON.stringify([kind, value]), { kind, value });
  return [...unique.values()].sort((left, right) => (precedes(left, right) ? -1 : precedes(right, left) ? 1 : 0));
}

/** A list as stored: a JSON array of `{"kind": K, "value": V}` objects in `hiddenList` order, slashes as written; null
 * for an empty list (an absent list and an empty one are the same). */
export function encodedHiddenList(values) {
  const sorted = hiddenList(values);
  if (sorted.length === 0) return null;
  return JSON.stringify(sorted.map(({ kind, value }) => ({ kind, value })));
}

/** A stored list read back, in `hiddenList` form. Whatever does not read as a list is no list (an empty one), and an
 * entry that is not an object with a string kind and a string value is left out; any other entry is kept as it is (a
 * kind this build does not know included), and `seeding` judges it when a request is filtered. */
export function decodedHiddenList(text) {
  if (typeof text !== "string") return [];
  let array;
  try {
    array = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(array)) return [];
  return hiddenList(array.filter((item) => typeof item === "object" && item !== null && !Array.isArray(item)
    && typeof item.kind === "string" && typeof item.value === "string"));
}

/** The entries of `values` that stand whole in one of `texts`, each found on its own (the occurrence search gives the
 * longest value at a place, so a value standing only inside a longer one is still found), in `hiddenList` form: a list
 * received with texts (a peer's summary) keeps only the values its texts hold, as every writer's list does. */
export function hiddenStandingIn(values, texts) {
  return hiddenList(values.filter((entry) => texts.some((text) => new PrivacyOccurrenceIndex([entry.value]).wholeOccurrences(text).length > 0)));
}
