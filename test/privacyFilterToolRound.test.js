/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The tool round's recorder beyond the shared vectors (privacyFilterVectors.test.js runs those): its drawn nonce, the
// nonces it refuses, and the registrations a dropped call leaves behind.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { decodeConfig } from "../agent/modules/privacyFilter/config.js";
import { PrivacyToolRound } from "../agent/modules/privacyFilter/toolRound.js";

const config = decodeConfig(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)),
  "../agent/modules/privacyFilter/privacy-filter-config.json"), "utf8")).config;
const { nonceLength, nonceAlphabet, handleOpen, handleClose } = config.toolRound;

describe("PrivacyToolRound", () => {
  it("draws a nonce of the config's length from its alphabet, a new one per round", () => {
    const nonces = Array.from({ length: 50 }, () => new PrivacyToolRound(config).nonce);
    for (const nonce of nonces) {
      expect(nonce).toHaveLength(nonceLength);
      expect([...nonce].every((letter) => nonceAlphabet.includes(letter))).toBe(true);
    }
    expect(new Set(nonces).size).toBe(nonces.length);
  });

  it.each([["too short", "abc"], ["outside the alphabet", "K".repeat(nonceLength)]])("refuses an injected nonce %s", (_name, nonce) => {
    expect(() => new PrivacyToolRound(config, nonce)).toThrow();
  });

  it("writes a handle as the delimiters around the nonce and the index", () => {
    const round = new PrivacyToolRound(config, "k3x9q2m7w4p8z1v6");
    expect(round.cut("text", 3)).toBe(`${handleOpen}k3x9q2m7w4p8z1v60${handleClose}`);
    expect(round.excerpt("snip", ["snip"], { open: "\u0001", close: "\u0002", ellipsis: "…" }, "(none)"))
      .toBe(`${handleOpen}k3x9q2m7w4p8z1v61${handleClose}`);
  });

  it("counts registrations, and a dropped call's index is never given out again", () => {
    const round = new PrivacyToolRound(config, "k3x9q2m7w4p8z1v6");
    const kept = round.cut("Kept.", 2);
    const before = round.registrationCount;
    const dropped = round.cut("Dropped.", 3);
    round.dropFrom(before);
    expect(round.registrationCount).toBe(2);
    const later = round.cut("Later.", 4);
    expect(later).toBe(round.handle(2));
    expect(round.parts([`${kept} ${later}`])).toEqual([{ pieces: [
      { cut: "Kept.", limit: 2, keepingEnd: false, unheldEnd: false },
      { text: " " },
      { cut: "Later.", limit: 4, keepingEnd: false, unheldEnd: false },
    ] }]);
    expect(() => round.parts([`${kept} ${dropped} ${later}`])).toThrow(expect.objectContaining({ code: "toolRoundHandles" }));
  });

  it("refuses a handle whose index runs past the digits a handle may spell", () => {
    const round = new PrivacyToolRound(config, "k3x9q2m7w4p8z1v6");
    const kept = round.cut("Kept.", 2);
    expect(() => round.parts([`${kept} ${handleOpen}k3x9q2m7w4p8z1v6${"1".repeat(19)}${handleClose}`]))
      .toThrow(expect.objectContaining({ code: "toolRoundHandles" }));
  });
});
