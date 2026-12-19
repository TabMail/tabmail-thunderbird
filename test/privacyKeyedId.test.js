/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// privacyKeyedId.test.js - keyedId.js's own SHA-256 and HMAC (written out because the filter runs synchronously),
// checked against node's, and a keyed id checked against one computed with node's HMAC from the id's definition.

import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { hmacSHA256, keyedId, sha256 } from "../agent/modules/privacyFilter/keyedId.js";
import { config, seeded, TEST_KEY } from "./helpers/privacyFilter.js";

const hex = (bytes) => Buffer.from(bytes).toString("hex");

/** `length` pseudo-random bytes from `random` (a `seeded` source). */
const bytesOf = (random, length) => Uint8Array.from({ length }, () => random.below(256));

describe("keyedId.js's SHA-256 and HMAC", () => {
  it("hashes every length through three blocks as node does, the padding edges included", () => {
    const random = seeded(7);
    // Lengths 55 to 64 (mod 64) put the length field in the same block or push it into the next one.
    for (let length = 0; length <= 200; length++) {
      const bytes = bytesOf(random, length);
      expect(hex(sha256(bytes)), `length ${length}`).toBe(createHash("sha256").update(bytes).digest("hex"));
    }
  });

  it("authenticates as node does, with keys shorter than, as long as and longer than a block", () => {
    const random = seeded(11);
    for (const keyLength of [0, 1, 32, 63, 64, 65, 100]) {
      const key = bytesOf(random, keyLength);
      for (const length of [0, 1, 55, 56, 63, 64, 65, 119, 120, 128]) {
        const message = bytesOf(random, length);
        expect(hex(hmacSHA256(key, message)), `key ${keyLength}, message ${length}`)
          .toBe(createHmac("sha256", key).update(message).digest("hex"));
      }
    }
  });
});

describe("a keyed id", () => {
  /** The id by its definition: HMAC-SHA256(key, kind as UTF-8, 0x00, value as UTF-16LE), its first 50 bits, 5 bits per
   * character of the config's alphabet, high bits first. */
  function byDefinition(key, kind, value) {
    const mac = createHmac("sha256", key).update(Buffer.concat([Buffer.from(kind, "utf8"), Buffer.from([0]), Buffer.from(value, "utf16le")])).digest();
    const bits = [...mac].map((byte) => byte.toString(2).padStart(8, "0")).join("").slice(0, 50);
    const alphabet = Array.from(config.id.alphabet);
    return bits.match(/.{5}/g).map((chunk) => alphabet[parseInt(chunk, 2)]).join("");
  }

  it("is the definition's, for plain, accented and astral values", () => {
    for (const [kind, value] of [["CODE", "482193"], ["EMAIL", "reader@example.com"], ["NAME", "Zoë"], ["TEXT", "a😀b"], ["CODE", ""]]) {
      expect(keyedId(TEST_KEY, kind, value, config.id), `${kind} ${value}`).toBe(byDefinition(TEST_KEY, kind, value));
    }
  });
});
