/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// privacyFilterCore.test.js - the privacy filter's core pieces beside the shared vectors: tags are random, hold a digit,
// start with a letter and never repeat in a scope; a context keeps a call's changes only when the call returns within
// its bound; the unresolved-answer patterns; cue matching with ASCII word edges; the reading view's offsets; and the
// Swift-to-JS points (lone surrogates, per-code-point lower case). Follows iOS PrivacyTagDrawerTests and the matching
// parts of PrivacyFilterChainTests and PrivacyRestoreTests.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { decodeConfig, PrivacyFilterError } from "../agent/modules/privacyFilter/config.js";
import { PrivacyFilterContext } from "../agent/modules/privacyFilter/context.js";
import { fold, folded, PrivacyCues, scalarText } from "../agent/modules/privacyFilter/cues.js";
import { makeDetection } from "../agent/modules/privacyFilter/detection.js";
import { fillableSpellings, idKey, makePlaceholder, placeholderKey, PrivacyPlaceholderPatterns } from "../agent/modules/privacyFilter/placeholder.js";
import { PrivacyReadingView } from "../agent/modules/privacyFilter/readingView.js";
import { siteForHost } from "../agent/modules/privacyFilter/site.js";
import { deleteFrom } from "../agent/modules/privacyFilter/textDeletion.js";
import { BOUND_TEST_TIMEOUT_MS, BUDGET_MS, TEST_KEY, timed } from "./helpers/privacyFilter.js";

// The bounds here are on CPU time (`timed`); a busy machine only takes longer on the clock.
vi.setConfig({ testTimeout: BOUND_TEST_TIMEOUT_MS });

const HERE = path.dirname(fileURLToPath(import.meta.url));
const config = decodeConfig(fs.readFileSync(path.join(HERE, "../agent/modules/privacyFilter/privacy-filter-config.json"), "utf8")).config;

describe("filter context", () => {
  const link = makePlaceholder("LINK", "k2m9qw5r3t", "example.com");

  it("keeps a call's changes when it returns within the bound", () => {
    const context = new PrivacyFilterContext(config, TEST_KEY);
    const result = context.transaction((map) => {
      map.byOriginal.set("https://example.com/a", link);
      map.ids.set(idKey(link.kind, link.id), "https://example.com/a");
      map.bytes += 10;
      return "done";
    });
    expect(result).toBe("done");
    expect(context.snapshot.byOriginal.get("https://example.com/a")).toBe(link);
    expect(context.snapshot.bytes).toBe(10);
  });

  it("keeps nothing of a call that throws", () => {
    const context = new PrivacyFilterContext(config, TEST_KEY);
    expect(() => context.transaction((map) => {
      map.byOriginal.set("x", link);
      throw new PrivacyFilterError("idConflict");
    })).toThrow(/idConflict/);
    expect(context.snapshot.byOriginal.size).toBe(0);
  });

  it("keeps nothing of a call past the bound, by entries or by bytes, and fails closed", () => {
    for (const [entries, bytes] of [[2, 0], [0, config.context.maximumBytes + 1]]) {
      const context = new PrivacyFilterContext({ context: { maximumEntries: 1, maximumBytes: config.context.maximumBytes } }, TEST_KEY);
      expect(() => context.transaction((map) => {
        for (let i = 0; i < entries; i++) map.byOriginal.set(`v${i}`, link);
        map.bytes = bytes;
      })).toThrow(/contextBound/);
      expect(context.snapshot.byOriginal.size).toBe(0);
      expect(context.snapshot.bytes).toBe(0);
    }
  });

  it("the bound itself is within: exactly the most entries, or exactly the most bytes, commits", () => {
    for (const [entries, bytes] of [[1, 0], [0, config.context.maximumBytes]]) {
      const context = new PrivacyFilterContext({ context: { maximumEntries: 1, maximumBytes: config.context.maximumBytes } }, TEST_KEY);
      context.transaction((map) => {
        for (let i = 0; i < entries; i++) map.byOriginal.set(`v${i}`, link);
        map.bytes = bytes;
      });
      expect(context.snapshot.byOriginal.size).toBe(entries);
      expect(context.snapshot.bytes).toBe(bytes);
    }
  });

  it("a snapshot is a copy: writing to it never changes the context", () => {
    const context = new PrivacyFilterContext(config, TEST_KEY);
    context.snapshot.byOriginal.set("x", link);
    context.snapshot.ids.set(idKey("CODE", "a1bcdefghj"), "x");
    expect(context.snapshot.byOriginal.size).toBe(0);
    expect(context.snapshot.ids.size).toBe(0);
    expect(context.snapshot.key).toEqual(TEST_KEY);
  });
});

describe("placeholders", () => {
  const patterns = new PrivacyPlaceholderPatterns(config);

  it("a link placeholder fills its written and its site-less spelling, never another site's", () => {
    expect(fillableSpellings(makePlaceholder("LINK", "k2m9qw5r3t", "example.com"))).toEqual(["[LINK_k2m9qw5r3t example.com]", "[LINK_k2m9qw5r3t]"]);
    expect(fillableSpellings(makePlaceholder("CODE", "h318hm4q7z"))).toEqual(["[CODE_h318hm4q7z]"]);
    expect(placeholderKey(makePlaceholder("LINK", "k2m9qw5r3t", "example.com"))).not.toBe(placeholderKey(makePlaceholder("LINK", "k2m9qw5r3t", "example.org")));
  });

  it("two placeholders have the same key exactly when kind, id and site are equal", () => {
    const key = (kind, id, site) => placeholderKey(makePlaceholder(kind, id, site));
    expect(key("LINK", "k2m9qw5r3t", "example.com")).toBe(key("LINK", "k2m9qw5r3t", "example.com"));
    expect(key("CODE", "h318hm4q7z")).toBe(key("CODE", "h318hm4q7z", null));
    expect(key("CODE", "h318hm4q7z")).not.toBe(key("CARD", "h318hm4q7z"));
    expect(key("CODE", "h318hm4q7z")).not.toBe(key("CODE", "h318hm4q7y"));
    expect(key("LINK", "k2m9qw5r3t", null)).not.toBe(key("LINK", "k2m9qw5r3t", ""));
  });

  it("finds any token-shaped placeholder, issued or not: lower-case runs, or ids in any letter case", () => {
    for (const text of ["x [CODE_ab12c] y", "[LINK_k2m9qw5r3t example.com]", "[CARD_zz9]", "[CODE_H318HM4Q7Z]", "[CODE_h318HM4q7z]"]) {
      expect(patterns.tokenShaped.test(text), text).toBe(true);
    }
    for (const text of ["[CODE_AB12C]", "[CODE_ab_12]", "[OTP_ab12c]", "[CODE_ab12c", "[CODE_]", "[CODE_H318HM4Q7]", "[CODE_H318HM4Q7IL]"]) {
      expect(patterns.tokenShaped.test(text), text).toBe(false);
    }
  });

  it("reads a token's id in lower case and a site only on the site kind", () => {
    expect(patterns.tokens("a [CODE_H318HM4Q7Z] b [LINK_k2m9qw5r3t example.com] c [LINK_k2m9qw5r3t]")).toEqual([
      { kind: "CODE", id: "h318hm4q7z", site: null },
      { kind: "LINK", id: "k2m9qw5r3t", site: "example.com" },
      { kind: "LINK", id: "k2m9qw5r3t", site: null },
    ]);
    // An id holds none of i, l, o, u; a site on a kind that takes none is no token.
    expect(patterns.tokens("[CODE_h318hm4q7i] [CODE_h318hm4q7z example.com]")).toEqual([]);
  });

  it("finds a link placeholder whose tag was dropped, and only one with a dotted host closed by ]", () => {
    expect(patterns.holdsTagDroppedLink("see [LINK example.com] now")).toBe(true);
    expect(patterns.holdsTagDroppedLink("[LINK Example.COM]")).toBe(true);
    for (const text of ["[LINK example]", "[LINK example.com", "[LINK exa mple.com]", "[LINKexample.com]"]) expect(patterns.holdsTagDroppedLink(text), text).toBe(false);
  });

  it("scans a long host run with no closing bracket in linear time", () => {
    const text = "[LINK " + "a.".repeat(400_000);
    const { result, elapsed } = timed(() => patterns.holdsTagDroppedLink(text.repeat(2)));
    expect(result).toBe(false);
    expect(elapsed).toBeLessThan(BUDGET_MS);
  });
});

describe("cues", () => {
  it("match with case ignored, on an ASCII word edge only where the word has one", () => {
    const cues = new PrivacyCues(["code", "パスワード"]);
    const found = cues.matches(scalarText("Your CODE is 1234, not barcode; パスワードは"));
    expect(found.map((m) => m.word)).toEqual([0, 1]);
    expect(found[0]).toEqual({ start: 5, end: 9, word: 0 });
  });

  it("fold lower-cases per code point, with no final-sigma rule", () => {
    expect(folded("ΟΔΟΣ")).toBe("οδοσ");
    expect("ΟΔΟΣ".toLowerCase()).toBe("οδος"); // the whole-string rule the module must not use
    expect(fold("İ".codePointAt(0))).toBe("İ".codePointAt(0)); // its lower case is two code points: kept
  });

  it("checks each ASCII edge on its own, folds the words, and keeps every word that shares a first character", () => {
    const text = "codes1 code9 xotp your otp: abcパスワードdef code codes";
    const cues = new PrivacyCues(["code", "codes", "OTP", "パスワード"]);
    // Nothing in "codes1" or "code9" (a digit follows) or "xotp" (a letter comes before); "otp" matches the word "OTP";
    // パスワード has no ASCII edge, so it matches between letters; in "code codes" both words match, and "code" inside
    // "codes" does not.
    expect(cues.matches(scalarText(text))).toEqual([
      { start: 23, end: 26, word: 2 },
      { start: 31, end: 36, word: 3 },
      { start: 40, end: 44, word: 0 },
      { start: 45, end: 50, word: 1 },
    ]);
    expect(text.slice(23, 26)).toBe("otp");
    expect(text.slice(45, 50)).toBe("codes");
  });

  it("offsets count UTF-16 units across characters beyond the BMP", () => {
    const cues = new PrivacyCues(["code"]);
    expect(cues.matches(scalarText("😀 code"))).toEqual([{ start: 3, end: 7, word: 0 }]);
  });
});

describe("text pieces", () => {
  it("the deletion removes unpaired surrogates and the configured controls, and keeps pairs", () => {
    expect(deleteFrom("a\uD800b\uDC00c\u0001d😀", config.deletion)).toBe("abcd😀");
  });

  it("the reading view leaves read-through characters out and maps a view range back over them", () => {
    const view = new PrivacyReadingView("48​2911 x", config.detection.readThroughRanges);
    expect(view.text).toBe("482911 x");
    expect(view.sentRange(0, 6)).toEqual({ start: 0, end: 7 });
    expect(view.sentRange(7, 8)).toEqual({ start: 8, end: 9 });
  });

  it("the reading view counts UTF-16 units through characters beyond the BMP, kept or read through", () => {
    // U+E0020 is in the read-through ranges (the tag block, U+E0000-U+E0FFF).
    const view = new PrivacyReadingView("😀1\u{E0020}2", config.detection.readThroughRanges);
    expect(view.text).toBe("😀12");
    expect(view.sentRange(0, 2)).toEqual({ start: 0, end: 2 });
    expect(view.sentRange(2, 4)).toEqual({ start: 2, end: 6 });
  });

  it("a host with a colon has no site", () => {
    expect(siteForHost("a:b.example.com", config.site)).toBe(null);
  });

  it("a site lower-cases per code point and ends a label at an ideographic full stop", () => {
    expect(siteForHost("WWW.EXAMPLE。COM", config.site)).toBe("example.com");
    expect(siteForHost("mail.example.co.uk", config.site)).toBe("example.co.uk");
  });

  it("a detection is frozen", () => {
    const detection = makeDetection({ kind: "CODE", span: { start: 1, end: 5 }, evidence: { start: 0, end: 5 }, original: "1234" });
    expect(Object.isFrozen(detection) && Object.isFrozen(detection.span)).toBe(true);
    expect(detection.site).toBe(null);
  });
});
