/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// privacyFilterSeedVectors.test.js - the shared vectors of the values stored beside an AI answer, against the add-on's
// filter: which values a request hid that its stored text holds (`hiddenValues`), how a later request seeds them
// (`seeds`), and the one form a list is stored and compared in (`hiddenListEncoding`, `hiddenListDecoding`). Follows iOS
// TabMailTests/PrivacyFilter/PrivacySeedVectorTests.swift; the fixture's hash is pinned in privacyFilterVectors.test.js.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { decodeConfig } from "../agent/modules/privacyFilter/config.js";
import { PrivacyFilterContext } from "../agent/modules/privacyFilter/context.js";
import { decodedHiddenList, encodedHiddenList, hiddenList } from "../agent/modules/privacyFilter/hiddenValue.js";
import { filterParts } from "../agent/modules/privacyFilter/parts.js";
import { placeholderKey, placeholderText } from "../agent/modules/privacyFilter/placeholder.js";
import { PrivacyRequestFilter } from "../agent/modules/privacyFilter/requestFilter.js";
import { PrivacyCarried, PrivacyRestore } from "../agent/modules/privacyFilter/restore.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const config = decodeConfig(fs.readFileSync(path.join(HERE, "../agent/modules/privacyFilter/privacy-filter-config.json"), "utf8")).config;
const vectors = JSON.parse(fs.readFileSync(path.join(HERE, "fixtures/privacy-filter-vectors.json"), "utf8"));

// Lists compared exactly, in order: the stored form.
const entries = (list) => list.map(({ kind, value }) => [kind, value]);

/** A seeds vector's result against its expectations: the texts with each written placeholder numbered `{n}` in
 * first-written order, the written kinds, originals and sites, and where given the context's number of originals. */
function check(result, context, vector, label) {
  const originals = new Map([...context.snapshot.byOriginal].map(([original, placeholder]) => [placeholderKey(placeholder), original]));
  let texts = result.texts;
  result.written.forEach((placeholder, number) => {
    texts = texts.map((text) => text.split(placeholderText(placeholder)).join(`{${number + 1}}`));
  });
  expect(texts, label).toEqual(vector.filtered);
  expect(result.written.map((placeholder) => placeholder.kind), label).toEqual(vector.written.map((written) => written.kind));
  expect(result.written.map((placeholder) => originals.get(placeholderKey(placeholder))), label)
    .toEqual(vector.written.map((written) => written.original));
  expect(result.written.map((placeholder) => placeholder.site), label).toEqual(vector.written.map((written) => written.site));
  if (vector.contextEntries !== undefined) expect(context.snapshot.byOriginal.size, label).toBe(vector.contextEntries);
}

describe("shared vectors of the values stored beside an AI answer", () => {
  const filter = new PrivacyRequestFilter(config);
  const restore = new PrivacyRestore(config);

  it("hiddenValues", () => {
    expect(vectors.hiddenValues.length).toBeGreaterThan(0);
    for (const vector of vectors.hiddenValues) {
      const context = new PrivacyFilterContext(config);
      const { written } = filter.filterTexts(vector.texts, context);
      const listed = restore.hiddenValues(vector.stored, new PrivacyCarried(written, context));
      expect(entries(listed), vector.name).toEqual(entries(vector.hidden));
    }
  });

  // Each vector through the parts path a chain uses, and, with no earlier texts, through the plain texts path too.
  it("seeds", () => {
    expect(vectors.seeds.length).toBeGreaterThan(0);
    for (const vector of vectors.seeds) {
      const context = new PrivacyFilterContext(config);
      const result = filterParts(filter, vector.texts.map((text) => ({ text })), context, {
        seeded: vector.seeded, sentBefore: vector.sentBefore ?? [],
      }).filtered;
      check(result, context, vector, `${vector.name} (parts)`);
      if (vector.sentBefore === undefined) {
        const plain = new PrivacyFilterContext(config);
        check(filter.filterTexts(vector.texts, plain, { seeded: vector.seeded }), plain, vector, `${vector.name} (texts)`);
      }
    }
  });

  it("hiddenListEncoding", () => {
    expect(vectors.hiddenListEncoding.length).toBeGreaterThan(0);
    for (const vector of vectors.hiddenListEncoding) {
      const encoded = encodedHiddenList(vector.entries);
      expect(encoded, vector.name).toBe(vector.encoded);
      // A stored list reads back as the same list.
      expect(entries(decodedHiddenList(encoded)), vector.name).toEqual(entries(hiddenList(vector.entries)));
    }
  });

  it("hiddenListDecoding", () => {
    expect(vectors.hiddenListDecoding.length).toBeGreaterThan(0);
    for (const vector of vectors.hiddenListDecoding) {
      expect(entries(decodedHiddenList(vector.stored)), vector.name).toEqual(entries(vector.entries));
    }
  });
});
