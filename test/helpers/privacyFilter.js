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
import { makePlaceholder } from "../../agent/modules/privacyFilter/placeholder.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_TEXT = fs.readFileSync(path.join(HERE, "../../agent/modules/privacyFilter/privacy-filter-config.json"), "utf8");
export const config = decodeConfig(CONFIG_TEXT).config;
export const BUDGET_MS = 5000;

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
  const context = new PrivacyFilterContext(withConfig);
  context.transaction((map) => {
    values.forEach((value, number) => {
      const placeholder = makePlaceholder("CODE", `t${number}`);
      map.byOriginal.set(value, placeholder);
      map.bySpread.set(value, placeholder);
      map.bytes += new TextEncoder().encode(value).length;
    });
  });
  return context;
}

export const code = (value) => `Your verification code is ${value}.`;
export const pad6 = (number) => String(number).padStart(6, "0");
export const pad5 = (number) => String(number).padStart(5, "0");

/** `run()`'s result and how long it took, in milliseconds. */
export const timed = (run) => {
  const started = performance.now();
  const result = run();
  return { result, elapsed: performance.now() - started };
};


/** Expects `run` to throw the context-bound error. */
export const expectContextBound = (run) => expect(run).toThrow(expect.objectContaining({ code: "contextBound" }));

/** Expects two context maps to hold the same entries, tags and bytes. */
export const sameMap = (after, before) => {
  expect([...after.byOriginal]).toEqual([...before.byOriginal]);
  expect([...after.bySpread]).toEqual([...before.bySpread]);
  expect([...after.tags]).toEqual([...before.tags]);
  expect(after.bytes).toBe(before.bytes);
};
