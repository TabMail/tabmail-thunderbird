/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// jsonValues.js - the string values of a JSON tree, read and written back in one order.
// Follows iOS Shared/AI/PrivacyFilter/PrivacyJSONValues.swift (PrivacyJSONValues and PrivacyPackedFields).

import { EncodedText } from "./encoded.js";

/** Whether `value` stands where a JSON string does: a string, or an encoded text a tool output's pieces assembled to. */
const isStringValue = (value) => typeof value === "string" || value instanceof EncodedText;

/** Whether `value` is a JSON object: a plain object, as `JSON.parse` or a builder's literal makes one. Any other object (a
 * `Pieces` value, an array) is not. */
export function isJSONObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** An object's keys sorted by their UTF-16 code units (the order every app's port uses; JS string comparison is by code
 * unit). */
export function sortedKeys(object) {
  return Object.keys(object).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

/** The string values of `tree` (a `JSON.parse` value or a builder's objects and arrays) in one order: an array's items in
 * order, an object's keys sorted by their UTF-16 code units, and a structural key's value (`structural`, a Set) skipped
 * whole at any depth. Any other value (a number, a boolean, null, a `Pieces` value) holds none. */
export function jsonStrings(tree, structural) {
  const found = [];
  const walk = (value) => {
    if (isStringValue(value)) {
      found.push(value);
    } else if (Array.isArray(value)) {
      value.forEach(walk);
    } else if (isJSONObject(value)) {
      for (const key of sortedKeys(value)) if (!structural.has(key)) walk(value[key]);
    }
  };
  walk(tree);
  return found;
}

/** A new tree: `tree` with its string values, in `jsonStrings` order, replaced by `replacements`, which holds one string
 * for each. `tree` is not changed. */
export function jsonReplacing(tree, structural, replacements) {
  let next = 0;
  const walk = (value) => {
    if (isStringValue(value)) {
      if (next >= replacements.length) throw new Error("one replacement for each string value");
      return replacements[next++];
    }
    if (Array.isArray(value)) return value.map(walk);
    if (isJSONObject(value)) {
      const rebuilt = { ...value };
      for (const key of sortedKeys(value)) if (!structural.has(key)) rebuilt[key] = walk(value[key]);
      return rebuilt;
    }
    return value;
  };
  return walk(tree);
}

/** The request fields that carry JSON a builder serializes into one string, with the keys in their items the filter
 * never touches: the ones the backend reads as data. Every other key's value is filtered before the builder serializes
 * it, decoded, as the backend decodes the field before the model reads it. */
export const PACKED_FIELD_STRUCTURAL_KEYS = Object.freeze({
  user_reminders_json: Object.freeze(new Set(["dueDate", "dueTime", "type", "source", "uniqueId", "messageId"])),
  recipients_json: Object.freeze(new Set()),
});
