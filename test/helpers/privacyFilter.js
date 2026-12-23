/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// privacyFilter.js - shared helpers for the privacy filter's request-side tests.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { decodeConfig } from "../../agent/modules/privacyFilter/config.js";
import { PrivacyFilterContext } from "../../agent/modules/privacyFilter/context.js";
import { idKey, makePlaceholder } from "../../agent/modules/privacyFilter/placeholder.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_TEXT = fs.readFileSync(path.join(HERE, "../../agent/modules/privacyFilter/privacy-filter-config.json"), "utf8");
export const config = decodeConfig(CONFIG_TEXT).config;
export { timed } from "./cpuTime.js";
/** The CPU time a filter call at the bound may take (`timed`). */
export const BUDGET_MS = 5000;
/** The clock time a test at the bound may take: long, since the bound itself is on CPU time. */
export const BOUND_TEST_TIMEOUT_MS = 60_000;
/** A fixed account key for tests: the filter issues keyed ids with it. */
export const TEST_KEY = Uint8Array.from({ length: 32 }, (_, i) => i);

/** The bundled config with its context bound replaced, decoded (so it is checked) as the bundled one is. */
export function boundConfig(maximumEntries, maximumBytes) {
  const text = CONFIG_TEXT.replace("\"maximumEntries\": 4096", `"maximumEntries": ${maximumEntries}`)
    .replace("\"maximumBytes\": 393216", `"maximumBytes": ${maximumBytes}`);
  const decoded = decodeConfig(text);
  if (!decoded.config) throw new Error("the bound config does not decode");
  return decoded.config;
}

/** A seeded random source (mulberry32): `next()` in [0, 1), `below(n)` an integer in [0, n). */
export function seeded(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, below: (count) => Math.floor(next() * count), pick: (choices) => choices[Math.floor(next() * choices.length)] };
}

/** A context holding `values`, each as its own original and spread value, counted once as the search counts it. */
export function contextAtTheBound(withConfig, values) {
  const context = new PrivacyFilterContext(withConfig, TEST_KEY);
  context.transaction((map) => {
    values.forEach((value, number) => {
      const placeholder = makePlaceholder("CODE", `t${String(number).padStart(9, "0")}`);
      map.byOriginal.set(value, placeholder);
      map.bySpread.set(value, placeholder);
      map.ids.set(idKey(placeholder.kind, placeholder.id), value);
      map.bytes += new TextEncoder().encode(value).length;
    });
  });
  return context;
}

export const code = (value) => `Your verification code is ${value}.`;
export const pad6 = (number) => String(number).padStart(6, "0");
export const pad5 = (number) => String(number).padStart(5, "0");

/** A context whose calls count the ids they issue, and can fail at the `failAt`th issue (0: never). */
export function countingContext(withConfig, failAt = 0) {
  const context = new PrivacyFilterContext(withConfig, TEST_KEY);
  const counter = { issued: 0 };
  const transaction = context.transaction.bind(context);
  context.transaction = (change) => transaction((map) => {
    const set = map.ids.set.bind(map.ids);
    map.ids.set = (key, value) => {
      counter.issued += 1;
      if (counter.issued === failAt) throw new Error("issue failed");
      return set(key, value);
    };
    return change(map);
  });
  return { context, counter };
}

/** Expects `run` to throw the context-bound error. */
export const expectContextBound = (run) => expect(run).toThrow(expect.objectContaining({ code: "contextBound" }));

/** Expects two context maps to hold the same entries, ids and bytes. */
export const sameMap = (after, before) => {
  expect([...after.byOriginal]).toEqual([...before.byOriginal]);
  expect([...after.bySpread]).toEqual([...before.bySpread]);
  expect([...after.ids]).toEqual([...before.ids]);
  expect(after.bytes).toBe(before.bytes);
};
