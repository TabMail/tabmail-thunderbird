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
import { describe, expect, it } from "vitest";
import { decodeConfig, PrivacyFilterError } from "../agent/modules/privacyFilter/config.js";
import { PrivacyFilterContext } from "../agent/modules/privacyFilter/context.js";
import { fold, folded, PrivacyCues, scalarText } from "../agent/modules/privacyFilter/cues.js";
import { makeDetection } from "../agent/modules/privacyFilter/detection.js";
import { fillableSpellings, makePlaceholder, placeholderKey, PrivacyPlaceholderPatterns } from "../agent/modules/privacyFilter/placeholder.js";
import { PrivacyReadingView } from "../agent/modules/privacyFilter/readingView.js";
import { siteForHost } from "../agent/modules/privacyFilter/site.js";
import { drawTag, secureRandomBelow } from "../agent/modules/privacyFilter/tagDrawer.js";
import { deleteFrom } from "../agent/modules/privacyFilter/textDeletion.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const config = decodeConfig(fs.readFileSync(path.join(HERE, "../agent/modules/privacyFilter/privacy-filter-config.json"), "utf8")).config;

/** A random source that answers the scripted indexes in order, then the last one again. */
function scripted(indexes) {
  let i = 0;
  return (bound) => {
    const index = indexes[Math.min(i, indexes.length - 1)];
    i += 1;
    expect(index).toBeLessThan(bound);
    return index;
  };
}

/** The indexes that draw `tag` with the bundled alphabets. */
const indexesFor = (tag) => [config.tag.firstAlphabet.indexOf(tag[0]), ...Array.from(tag.slice(1), (c) => config.tag.alphabet.indexOf(c))];

describe("tag drawer", () => {
  it("draws tags of the configured shape", () => {
    const used = new Set();
    for (let i = 0; i < 200; i++) {
      const tag = drawTag(config.tag, used);
      expect(tag).toMatch(/^[a-z][a-z0-9]{4}$/);
      expect(tag).toMatch(/[0-9]/);
      expect(used.has(tag)).toBe(false);
      used.add(tag);
    }
  });

  it("draws a used tag and a digit-free tag again", () => {
    const used = new Set(["a1bcd"]);
    const tag = drawTag(config.tag, used, scripted([...indexesFor("a1bcd"), ...indexesFor("abcde"), ...indexesFor("k2m9q")]));
    expect(tag).toBe("k2m9q");
  });

  it("can draw the last character of each alphabet", () => {
    expect(drawTag(config.tag, new Set(), scripted(indexesFor("z9999")))).toBe("z9999");
  });

  it("accepts a tag with exactly the minimum digits", () => {
    expect(drawTag(config.tag, new Set(), scripted(indexesFor("abcd0")))).toBe("abcd0");
  });

  it("fails at the cap when no draw is usable, and only then", () => {
    let draws = 0;
    const noDigit = (bound) => {
      draws += 1;
      return bound === config.tag.firstAlphabet.length ? 0 : 0; // always "aaaaa"
    };
    expect(() => drawTag(config.tag, new Set(), noDigit)).toThrow(PrivacyFilterError);
    expect(draws).toBe(config.tag.maximumDraws * config.tag.length);
    try {
      drawTag(config.tag, new Set(), noDigit);
    } catch (error) {
      expect(error.code).toBe("tagDrawExhausted");
    }
  });

  it("the secure source excludes issued tags: with one possible tag, already issued, it fails at the cap", () => {
    const one = { ...config.tag, firstAlphabet: "a", alphabet: "1", digits: "1" };
    expect(drawTag(one, new Set(), secureRandomBelow)).toBe("a1111");
    expect(() => drawTag(one, new Set(["a1111"]), secureRandomBelow)).toThrow(/tagDrawExhausted/);
  });

  it("the secure source is uniform enough to reach every index, and never past the bound", () => {
    const seen = new Set();
    for (let i = 0; i < 2000; i++) {
      const value = secureRandomBelow(36);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(36);
      seen.add(value);
    }
    expect(seen.size).toBe(36);
  });
});

describe("filter context", () => {
  const link = makePlaceholder("LINK", "k2m9q", "example.com");

  it("keeps a call's changes when it returns within the bound", () => {
    const context = new PrivacyFilterContext(config);
    const result = context.transaction((map) => {
      map.byOriginal.set("https://example.com/a", link);
      map.tags.add(link.tag);
      map.bytes += 10;
      return "done";
    });
    expect(result).toBe("done");
    expect(context.snapshot.byOriginal.get("https://example.com/a")).toBe(link);
    expect(context.snapshot.bytes).toBe(10);
  });

  it("keeps nothing of a call that throws", () => {
    const context = new PrivacyFilterContext(config);
    expect(() => context.transaction((map) => {
      map.byOriginal.set("x", link);
      throw new PrivacyFilterError("tagDrawExhausted");
    })).toThrow(/tagDrawExhausted/);
    expect(context.snapshot.byOriginal.size).toBe(0);
  });

  it("keeps nothing of a call past the bound, by entries or by bytes, and fails closed", () => {
    for (const [entries, bytes] of [[2, 0], [0, config.context.maximumBytes + 1]]) {
      const context = new PrivacyFilterContext({ context: { maximumEntries: 1, maximumBytes: config.context.maximumBytes } });
      expect(() => context.transaction((map) => {
        for (let i = 0; i < entries; i++) map.byOriginal.set(`v${i}`, link);
        map.bytes = bytes;
      })).toThrow(/contextBound/);
      expect(context.snapshot.byOriginal.size).toBe(0);
      expect(context.snapshot.bytes).toBe(0);
    }
  });

  it("a snapshot is a copy: writing to it never changes the context", () => {
    const context = new PrivacyFilterContext(config);
    context.snapshot.byOriginal.set("x", link);
    context.snapshot.tags.add("a1bcd");
    expect(context.snapshot.byOriginal.size).toBe(0);
    expect(context.snapshot.tags.size).toBe(0);
  });
});

describe("placeholders", () => {
  const patterns = new PrivacyPlaceholderPatterns(config);

  it("a link placeholder fills its written and its site-less spelling, never another site's", () => {
    expect(fillableSpellings(makePlaceholder("LINK", "k2m9q", "example.com"))).toEqual(["[LINK_k2m9q example.com]", "[LINK_k2m9q]"]);
    expect(fillableSpellings(makePlaceholder("CODE", "h318h"))).toEqual(["[CODE_h318h]"]);
    expect(placeholderKey(makePlaceholder("LINK", "k2m9q", "example.com"))).not.toBe(placeholderKey(makePlaceholder("LINK", "k2m9q", "example.org")));
  });

  it("finds any tag-shaped placeholder, issued or not, and nothing upper-case or underscored after the kind", () => {
    for (const text of ["x [CODE_ab12c] y", "[LINK_k2m9q example.com]", "[CARD_zz9]"]) expect(patterns.tagShaped.test(text), text).toBe(true);
    for (const text of ["[CODE_AB12C]", "[CODE_ab_12]", "[OTP_ab12c]", "[CODE_ab12c", "[CODE_]"]) expect(patterns.tagShaped.test(text), text).toBe(false);
  });

  it("finds a link placeholder whose tag was dropped, and only one with a dotted host closed by ]", () => {
    expect(patterns.holdsTagDroppedLink("see [LINK example.com] now")).toBe(true);
    expect(patterns.holdsTagDroppedLink("[LINK Example.COM]")).toBe(true);
    for (const text of ["[LINK example]", "[LINK example.com", "[LINK exa mple.com]", "[LINKexample.com]"]) expect(patterns.holdsTagDroppedLink(text), text).toBe(false);
  });

  it("scans a long host run with no closing bracket in linear time", () => {
    const text = "[LINK " + "a.".repeat(400_000);
    const start = performance.now();
    expect(patterns.holdsTagDroppedLink(text.repeat(2))).toBe(false);
    expect(performance.now() - start).toBeLessThan(5000);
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
