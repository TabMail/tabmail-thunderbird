/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// privacyFilterVectors.test.js - the shared privacy filter vectors. The same file runs in every app that has the
// filter (iOS PrivacyFilterVectorTests), against the same config bytes, so the apps write, check and restore
// placeholders identically. Both files are byte-identical copies of iOS main's; their hashes are written here because
// the public CI has no iOS checkout. Each later privacy PR adds the sections its code runs.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { decodeConfig } from "../agent/modules/privacyFilter/config.js";
import { PrivacyDetector } from "../agent/modules/privacyFilter/detector.js";
import { makePlaceholder, placeholderText } from "../agent/modules/privacyFilter/placeholder.js";
import { siteForHost } from "../agent/modules/privacyFilter/site.js";
import { deleteFrom } from "../agent/modules/privacyFilter/textDeletion.js";

// Thunderbird's HTML converter (utils.js `stripHtml`) for the HTML vectors, with the add-on modules it loads stubbed.
vi.mock("../agent/modules/config.js", () => ({
  SETTINGS: { verboseLogging: false, debugLogging: false, debugMode: false, logTruncateLength: 100, getFullDiag: {} },
}));
vi.mock("../agent/modules/thinkBuffer.js", () => ({ getAndClearThink: vi.fn(() => null) }));
vi.mock("../agent/modules/quoteAndSignature.js", () => ({}));
const { stripHtml } = await import("../agent/modules/utils.js");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(HERE, "../agent/modules/privacyFilter/privacy-filter-config.json");
const VECTORS_PATH = path.join(HERE, "fixtures/privacy-filter-vectors.json");
// iOS main's files at the time of the copy. A changed copy fails here first: update both files from iOS together.
const CONFIG_SHA256 = "c79ce981b258a430c9f972831336625333af52e59d14faa300e784cc9487bf0e";
const VECTORS_SHA256 = "c2bdd5f047c2a26b75dd7ddb41f1bd690415fe03eaba0facc188b1654ff8049e";

const sha256 = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const vectors = JSON.parse(fs.readFileSync(VECTORS_PATH, "utf8"));
const config = decodeConfig(fs.readFileSync(CONFIG_PATH, "utf8")).config;

describe("shared privacy filter vectors", () => {
  it("are the recorded copies, made for exactly this config", () => {
    expect(sha256(VECTORS_PATH)).toBe(VECTORS_SHA256);
    expect(sha256(CONFIG_PATH)).toBe(CONFIG_SHA256);
    expect(vectors.configSHA256).toBe(CONFIG_SHA256);
  });

  it("deletion", () => {
    expect(vectors.deletion.length).toBeGreaterThan(0);
    for (const vector of vectors.deletion) {
      // A vector given by code units may hold an unpaired surrogate, which a JS string keeps and the deletion removes.
      const input = vector.inputUTF16 ? String.fromCharCode(...vector.inputUTF16) : vector.input;
      expect(deleteFrom(input, config.deletion), vector.name).toBe(vector.output);
    }
  });

  it("site", () => {
    expect(vectors.site.length).toBeGreaterThan(0);
    for (const vector of vectors.site) {
      expect(siteForHost(vector.host, config.site), vector.host).toBe(vector.site ?? null);
    }
  });

  it("placeholder spelling", () => {
    expect(vectors.placeholders.length).toBeGreaterThan(0);
    for (const vector of vectors.placeholders) {
      expect(placeholderText(makePlaceholder(vector.kind, vector.tag, vector.site ?? null))).toBe(vector.text);
    }
  });

  // Each input goes through the deletion, then detection: exactly the listed spans are found, as written, with their
  // evidence ranges, sites and spread values, and nothing else.
  it("detection", () => {
    const detector = new PrivacyDetector(config);
    expect(vectors.detection.length).toBeGreaterThan(0);
    for (const vector of vectors.detection) {
      const sent = deleteFrom(vector.input, config.deletion);
      const found = detector.detectInSentText(sent).map((d) => ({
        kind: d.kind, span: [d.span.start, d.span.end], evidence: [d.evidence.start, d.evidence.end],
        original: d.original, site: d.site, spread: d.spread,
      }));
      const expected = vector.detections.map((d) => ({ ...d, site: d.site ?? null, spread: d.spread ?? null }));
      expect(found, vector.name).toEqual(expected);
    }
  });

  // HTML through Thunderbird's own converter, then detection: kinds and originals only, since each app's converter
  // writes its own text.
  describe("HTML detection", () => {
    let savedNode;
    beforeAll(() => {
      const { window } = new JSDOM("");
      savedNode = globalThis.Node;
      globalThis.Node = window.Node;
      globalThis.DOMParser = window.DOMParser;
    });
    afterAll(() => {
      globalThis.Node = savedNode;
      delete globalThis.DOMParser;
    });

    it("htmlDetection", () => {
      const detector = new PrivacyDetector(config);
      expect(vectors.htmlDetection.length).toBeGreaterThan(0);
      for (const vector of vectors.htmlDetection) {
        const sent = deleteFrom(stripHtml(vector.html), config.deletion);
        const found = detector.detectInSentText(sent).map((d) => ({ kind: d.kind, original: d.original }));
        expect(found, vector.name).toEqual(vector.detections.map((d) => ({ kind: d.kind, original: d.original })));
      }
    });
  });
});
