/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// privacyFilterRequest.test.js - a request filtered as a whole against one context: a value keeps one placeholder
// across texts and calls, a call past the bound or a failing call changes nothing, offsets move through the replacements,
// the occurrence search agrees with a plain comparison and stays inside its time budget on hostile input, and JSON values
// are read in one order. Translated from iOS PrivacyRequestFilterTests and the JSON tests of PrivacyFilterChainTests.
// The iOS tests that restore an answer come with the restore step; JS runs one call at a time, so the iOS test of
// parallel calls on one context has no counterpart (a transaction is synchronous). The test at the working map's bound
// measures time only; its heap reading stays on iOS.

import { describe, expect, it, vi } from "vitest";
import { PrivacyFilterContext } from "../agent/modules/privacyFilter/context.js";
import { makeDetection } from "../agent/modules/privacyFilter/detection.js";
import { jsonReplacing, jsonStrings, PACKED_FIELD_STRUCTURAL_KEYS } from "../agent/modules/privacyFilter/jsonValues.js";
import { PrivacyOccurrenceIndex } from "../agent/modules/privacyFilter/occurrenceIndex.js";
import { PrivacyFilterChain } from "../agent/modules/privacyFilter/chain.js";
import { filterParts, filterToolOutputs, partForToolOutput } from "../agent/modules/privacyFilter/parts.js";
import { keyedId } from "../agent/modules/privacyFilter/keyedId.js";
import { idKey, makePlaceholder, placeholderText } from "../agent/modules/privacyFilter/placeholder.js";
import { PrivacyReadingView } from "../agent/modules/privacyFilter/readingView.js";
import { PrivacyRequestFilter } from "../agent/modules/privacyFilter/requestFilter.js";
import { PrivacyCarried, PrivacyRestore } from "../agent/modules/privacyFilter/restore.js";
import { deleteFrom } from "../agent/modules/privacyFilter/textDeletion.js";
import {
  BOUND_TEST_TIMEOUT_MS, boundConfig, BUDGET_MS, code, config, contextAtTheBound, expectContextBound, pad5, pad6, sameMap, seeded, timed, TEST_KEY, countingContext } from "./helpers/privacyFilter.js";

// The bounds here are on CPU time (`timed`); a busy machine only takes longer on the clock.
vi.setConfig({ testTimeout: BOUND_TEST_TIMEOUT_MS });


describe("the context", () => {
  const filter = new PrivacyRequestFilter(config);

  it("keeps one placeholder for the same original across calls", () => {
    const context = new PrivacyFilterContext(config, TEST_KEY);
    const first = filter.filterTexts([code("482193")], context);
    const second = filter.filterTexts(["Again: 482193", code("739104")], context);
    const placeholder = first.written[0];
    expect(second.texts[0]).toBe(`Again: ${placeholderText(placeholder)}`);
    expect(second.written[0]).toEqual(placeholder);
    // A later call writes a known placeholder it did not issue, and a new one under its own id.
    expect(second.written.length).toBe(2);
    expect(new Set(second.written.map((p) => p.id)).size).toBe(2);
    const map = context.snapshot;
    expect(map.ids.size).toBe(2);
    expect(new Set([...map.byOriginal.values()].map((p) => idKey(p.kind, p.id)))).toEqual(new Set(map.ids.keys()));
    for (const [original, p] of map.byOriginal) expect(map.ids.get(idKey(p.kind, p.id))).toBe(original);
    // A placeholder the context holds from an earlier call is carried only by a call that writes it, and a call that
    // finds it again only in a scan-only text leaves the entry it found where it was.
    const beforeThird = context.snapshot;
    const third = filter.filterTexts(["Nothing to hide here."], context, { scanOnly: [code("482193")] });
    expect(third.written).toEqual([]);
    expect(third.texts).toEqual(["Nothing to hide here."]);
    sameMap(context.snapshot, beforeThird);
    expect(filter.filterTexts(["Again: 482193"], context).texts).toEqual([`Again: ${placeholderText(placeholder)}`]);
  });

  it("issues each value the account key's id for it, the same in one call, across calls and across contexts", () => {
    const together = new PrivacyFilterContext(config, TEST_KEY);
    filter.filterTexts([code("482193"), code("739104")], together);
    const apart = new PrivacyFilterContext(config, TEST_KEY);
    filter.filterTexts([code("482193")], apart);
    filter.filterTexts([code("739104")], apart);
    const expected = ["482193", "739104"].map((value) => keyedId(TEST_KEY, "CODE", value, config.id));
    for (const context of [together, apart]) {
      expect([...context.snapshot.byOriginal.values()].map((p) => p.id)).toEqual(expected);
    }
    // Another account's key gives the same value another id.
    const otherKey = TEST_KEY.map((byte) => byte ^ 0xff);
    const other = new PrivacyFilterContext(config, otherKey);
    expect(filter.filterTexts([code("482193")], other).written[0].id).not.toBe(expected[0]);
  });

  it("fails closed when another value already stands under a value's id, and keeps nothing of the call", () => {
    const context = new PrivacyFilterContext(config, TEST_KEY);
    filter.filterTexts([code("482193")], context);
    context.transaction((map) => map.ids.set(idKey("CODE", keyedId(TEST_KEY, "CODE", "615028", config.id)), "999999"));
    const before = context.snapshot;
    expect(() => filter.filterTexts([code("739104"), code("615028")], context)).toThrow(expect.objectContaining({ code: "idConflict" }));
    sameMap(context.snapshot, before);
  });

  it("counts originals for the entry bound: two spellings sharing one spread value fail with room for one", () => {
    const bound = boundConfig(1, 1_048_576);
    const context = new PrivacyFilterContext(bound, TEST_KEY);
    const before = context.snapshot;
    expectContextBound(() => new PrivacyRequestFilter(bound).filterTexts(["Your code is 482​193", "Your verification code is 482193"], context));
    sameMap(context.snapshot, before);
  });

  it("hides a held value's JSON string form with the same placeholder", () => {
    const password = "Qv8\"Tn3\\w2", escaped = "Qv8\\\"Tn3\\\\w2";
    const result = filter.filterTexts([`Password: ${password}`, `{"note":"see ${escaped} later"}`, `Again ${password} here`],
      new PrivacyFilterContext(config, TEST_KEY));
    const placeholder = placeholderText(result.written[0]);
    expect(result.texts[1]).toBe(`{"note":"see ${placeholder} later"}`);
    expect(result.texts[2]).toBe(`Again ${placeholder} here`);
  });

  it("keeps a link it hides as read for its spread value, and counts no bytes for it", () => {
    const context = new PrivacyFilterContext(config, TEST_KEY);
    const password = "Xk7(mQ2p9", written = "https://example.com/start?p=Xk7\\(mQ2p9", read = "https://example.com/start?p=Xk7(mQ2p9";
    const result = filter.filterTexts([`Password: ${password}`, `[help](${written})`], context);
    const link = result.written[result.written.length - 1];
    const map = context.snapshot;
    expect(link.kind).toBe(config.siteKind);
    expect(map.byOriginal.get(written)).toEqual(link);
    expect(map.bySpread.get(read)).toEqual(link);
    expect(map.bytes).toBe(password.length);
  });

  it.each([
    ["tok3n\"Zq9xY2", "Open https://example.com/verify?token=tok3n\"Zq9xY2 now", "Open  now"],
    ["Kq7:https", "Open Kq7:https://example.com/verify?token=abc now", "Open  now"],
    ["Xk7#48219", "your code Xk7#48219", "your code "],
    ["Xk7#48219", "Your verification code is Xk7#48219.", "Your verification code is ."],
    ["Pw#4821", "your code Pw#4821 9302 today", "your code  today"],
  ])("hides an occurrence running into a hidden span together with it (%s)", (password, text, bare) => {
    // The fixture reaches the overlap: detection in the second text finds a span that runs into the password's
    // occurrence without being it.
    const at = text.indexOf(password);
    const occurrence = { start: at, end: at + password.length };
    const detections = filter.prepare([`Password: ${password}`, text], []).detections[1];
    expect(detections.some((d) => d.span.start < occurrence.end && occurrence.start < d.span.end
      && !(d.span.start === occurrence.start && d.span.end === occurrence.end))).toBe(true);
    const result = filter.filterTexts([`Password: ${password}`, text], new PrivacyFilterContext(config, TEST_KEY));
    const filtered = result.texts[1];
    const rest = result.written.reduce((t, p) => t.replaceAll(placeholderText(p), ""), filtered);
    expect(rest).toBe(bare);
    expect(result.written.filter((p) => filtered.includes(placeholderText(p))).length).toBe(1);
  });

  it.each([7, 0xbadc0de, 0x0ddba11])("never splits a known value with a replaced span (seed %i)", (seed) => {
    const random = seeded(seed);
    for (let round = 0; round < 150; round++) {
      const password = random.pick(["Xk7/", "Kq7:", "Zq7-", "tok3n\"", "Pw#"]) + random.pick(["48219", "482193", "73910462", "Pw9k"])
        + random.pick(["", "/x", "-9q"]);
      const text = random.pick(["your code ", "Your verification code is ", "Open ", "code: ", "see "])
        + random.pick(["", "https://example.com/verify?token=", "https://example.com/a/"]) + password
        + random.pick(["", " now", "\"tail", "/739104", ". Code 615028", " 93", " 9302"]);
      const texts = [`Password: ${password}`, text];
      const prepared = filter.prepare(texts, []);
      const map = new PrivacyFilterContext(config, TEST_KEY).snapshot;
      const rewritten = filter.rewrite(prepared, map);
      const index = new PrivacyOccurrenceIndex([...filter.searchedValues(map).keys()]);
      rewritten.replaced.forEach((spans, position) => {
        const label = `seed ${seed} round ${round} text ${position}: ${texts[position]}`;
        for (let i = 1; i < spans.length; i++) expect(spans[i - 1].end <= spans[i].start, label).toBe(true);
        const view = prepared.views[position];
        for (const occurrence of index.wholeOccurrences(view.text)) {
          const span = view.sentRange(occurrence.range.start, occurrence.range.end);
          expect(spans.filter((s) => s.start <= span.start && span.end <= s.end).length, label).toBe(1);
        }
      });
    }
  });

  it("throws past the bound and keeps no change", () => {
    const bound = boundConfig(2, 1_048_576);
    const bounded = new PrivacyRequestFilter(bound);
    const context = new PrivacyFilterContext(bound, TEST_KEY);
    bounded.filterTexts([code("482193")], context);
    const before = context.snapshot;
    expectContextBound(() => bounded.filterTexts([code("739104"), code("615028")], context));
    sameMap(context.snapshot, before);
    // One more entry still fits.
    bounded.filterTexts([code("739104")], context);
    expect(context.snapshot.byOriginal.size).toBe(2);
  });

  it("counts the searched value once for the byte bound", () => {
    // "482193" is searched for again as 6 bytes; its original does not count: 6 fits, 5 does not.
    const fits = boundConfig(4096, 6);
    const context = new PrivacyFilterContext(fits, TEST_KEY);
    new PrivacyRequestFilter(fits).filterTexts([code("482193")], context);
    expect(context.snapshot.bytes).toBe(6);
    const tight = boundConfig(4096, 5);
    expectContextBound(() => new PrivacyRequestFilter(tight).filterTexts([code("482193")], new PrivacyFilterContext(tight, TEST_KEY)));
  });

  it("keeps an original found only in a scan-only text only when a sent text carries its placeholder", () => {
    const context = new PrivacyFilterContext(config, TEST_KEY);
    const unsent = filter.filterTexts(["Nothing to hide here."], context, { scanOnly: [code("482193")] });
    expect(unsent.written).toEqual([]);
    const empty = context.snapshot;
    expect(empty.byOriginal.size + empty.bySpread.size + empty.ids.size + empty.bytes).toBe(0);
    const sent = filter.filterTexts(["Bring 482193 today."], context, { scanOnly: [code("482193")] });
    const placeholder = sent.written[0];
    expect(sent.texts).toEqual([`Bring ${placeholderText(placeholder)} today.`]);
    const kept = context.snapshot;
    expect(kept.byOriginal.get("482193")).toEqual(placeholder);
    expect(kept.bySpread.get("482193")).toEqual(placeholder);
    expect([...kept.ids]).toEqual([[idKey(placeholder.kind, placeholder.id), "482193"]]);
    expect(kept.bytes).toBe(6);
    // A later call reads what the context kept: the value sent before is hidden with no cue of its own.
    expect(filter.filterTexts(["Again: 482193"], context).texts).toEqual([`Again: ${placeholderText(placeholder)}`]);
  });

  it("keeps a spread value shared with a scan-only spelling with the sent spelling", () => {
    const context = new PrivacyFilterContext(config, TEST_KEY);
    const sent = filter.filterTexts([code("482193")], context, { scanOnly: ["Your code is 482​193"] });
    const placeholder = sent.written[0];
    expect(sent.written.length).toBe(1);
    const map = context.snapshot;
    expect(map.bySpread.get("482193")).toEqual(placeholder);
    expect(map.byOriginal.get("482193")).toEqual(placeholder);
    expect(map.byOriginal.has("482​193")).toBe(false);
    expect(map.byOriginal.size).toBe(1);
    expect([...map.ids]).toEqual([[idKey(placeholder.kind, placeholder.id), "482193"]]);
    expect(map.bytes).toBe(6);
    expect(filter.filterTexts(["Again: 482193"], context).texts).toEqual([`Again: ${placeholderText(placeholder)}`]);
  });

  it("keeps a value a merge hides under a wider span's placeholder", () => {
    const text = "ab 482193-Kq7z cd";
    const sent = deleteFrom(text, config.deletion);
    const view = new PrivacyReadingView(sent, config.detection.readThroughRanges);
    const wide = makeDetection({ kind: "PASSWORD", span: { start: 3, end: 14 }, evidence: { start: 3, end: 14 }, original: "482193-Kq7z", spread: "482193-Kq7z" });
    const inner = makeDetection({ kind: "CODE", span: { start: 3, end: 9 }, evidence: { start: 3, end: 9 }, original: "482193", spread: "482193" });
    const prepared = { texts: [text], sent: [sent], views: [view], detections: [[wide, inner]], extents: [[]], placeholders: [[]], scanned: [], entries: [null] };
    const map = new PrivacyFilterContext(config, TEST_KEY).snapshot;
    const result = filter.rewrite(prepared, map);
    const written = result.filtered.written;
    expect(written.length).toBe(1);
    expect(result.filtered.texts).toEqual([`ab ${placeholderText(written[0])} cd`]);
    expect(map.byOriginal.has("482193")).toBe(true);
    expect(map.bySpread.has("482193")).toBe(true);
    expect(filter.searchedValues(map).has("482193")).toBe(true);
  });

  it("reads the bound's worth of scan-only codes inside the budget and keeps none", () => {
    const context = new PrivacyFilterContext(config, TEST_KEY);
    const count = config.context.maximumEntries;
    const sources = [];
    for (let start = 0; start < count; start += 100) {
      const codes = [];
      for (let i = start; i < Math.min(start + 100, count); i++) codes.push(code(pad6(100_000 + i)));
      sources.push(codes.join(" "));
    }
    const { result, elapsed } = timed(() => filter.filterTexts(["Nothing to hide here."], context, { scanOnly: sources }).texts);
    expect(elapsed).toBeLessThan(BUDGET_MS);
    expect(result).toEqual(["Nothing to hide here."]);
    expect(context.snapshot.byOriginal.size).toBe(0);
  });

  it("holds the working map's bytes to the bound, both sides", () => {
    const bound = boundConfig(1_000_000, 60);
    const bounded = new PrivacyRequestFilter(bound);
    const context = new PrivacyFilterContext(bound, TEST_KEY);
    const codes = bound.context.maximumBytes / 6;
    const within = Array.from({ length: codes }, (_, i) => code(pad6(400_000 + i)));
    expect(bounded.filterTexts(["Nothing to hide here."], context, { scanOnly: within }).texts).toEqual(["Nothing to hide here."]);
    expect(context.snapshot.byOriginal.size).toBe(0);
    const past = Array.from({ length: codes + 1 }, (_, i) => code(pad6(500_000 + i)));
    expectContextBound(() => bounded.filterTexts(["Nothing to hide here."], context, { scanOnly: past }));
    expect(context.snapshot.byOriginal.size).toBe(0);
    expect(context.snapshot.bytes).toBe(0);
  });

  it("checks the working map before the search is built or a link is hidden", () => {
    const bound = boundConfig(1, 1_048_576);
    const codes = bound.context.maximumEntries + 1;
    // The link pass would issue one more id: the call stops at the bound before it.
    const { context, counter } = countingContext(bound, codes + 1);
    const texts = [...Array.from({ length: codes }, (_, i) => code(pad6(600_000 + i))), "See https://example.com/page?ref=600000 today"];
    expectContextBound(() => new PrivacyRequestFilter(bound).filterTexts(texts, context));
    expect(counter.issued).toBe(codes);
    expect(context.snapshot.byOriginal.size).toBe(0);
  });

  it("holds the working map's entries to the bound, both sides", () => {
    const bound = boundConfig(2, 1_048_576);
    const bounded = new PrivacyRequestFilter(bound);
    const context = new PrivacyFilterContext(bound, TEST_KEY);
    const within = Array.from({ length: 2 }, (_, i) => code(pad6(200_000 + i)));
    bounded.filterTexts(["Nothing to hide here."], context, { scanOnly: within });
    const past = Array.from({ length: 3 }, (_, i) => code(pad6(300_000 + i)));
    expectContextBound(() => bounded.filterTexts(["Nothing to hide here."], context, { scanOnly: past }));
    expect(context.snapshot.byOriginal.size).toBe(0);
  });

  it("drops unsent values, so calls reading nearly the bound do not pile up", () => {
    const bound = boundConfig(24, 1_048_576);
    const bounded = new PrivacyRequestFilter(bound);
    const context = new PrivacyFilterContext(bound, TEST_KEY);
    ["739104", "615028"].forEach((other, round) => {
      const links = Array.from({ length: 20 }, (_, i) => `Open https://example.com/track?token=a1b2c3d4e5f6r${round}n${i} now`);
      const result = bounded.filterTexts([code("482193")], context, { scanOnly: [...links, code(other)] });
      expect(result.written.length).toBe(1);
      const map = context.snapshot;
      expect([map.byOriginal.size, map.bySpread.size, map.ids.size, map.bytes]).toEqual([1, 1, 1, 6]);
    });
  });

  it("counts no source-only link before the search, while the same number of codes throws", () => {
    const bound = boundConfig(2, 1_048_576);
    const bounded = new PrivacyRequestFilter(bound);
    const past = bound.context.maximumEntries + 1;
    const links = Array.from({ length: past }, (_, i) => `Open https://example.com/track?token=a1b2c3d4e5f6s${i} now`);
    const context = new PrivacyFilterContext(bound, TEST_KEY);
    expect(bounded.filterTexts(["Nothing to hide here."], context, { scanOnly: links }).texts).toEqual(["Nothing to hide here."]);
    const map = context.snapshot;
    expect(map.byOriginal.size + map.bySpread.size + map.ids.size).toBe(0);
    const codes = Array.from({ length: past }, (_, i) => code(pad6(700_000 + i)));
    expectContextBound(() => bounded.filterTexts(["Nothing to hide here."], context, { scanOnly: codes }));
    expect(context.snapshot.byOriginal.size).toBe(0);
  });

  it("checks the bound when the call ends: a link hidden for a known value adds an entry", () => {
    const bound = boundConfig(1, 1_048_576);
    const context = new PrivacyFilterContext(bound, TEST_KEY);
    const before = context.snapshot;
    expectContextBound(() => new PrivacyRequestFilter(bound).filterTexts([code("482193"), "See https://example.com/page?ref=482193 today"], context));
    sameMap(context.snapshot, before);
  });

  it("counts UTF-8 bytes", () => {
    const context = new PrivacyFilterContext(config, TEST_KEY);
    const word = "café-a1b2c3d4";
    filter.filterTexts([`Open [${word}](https://example.com/start?token=abc123def) now`], context);
    const map = context.snapshot;
    expect(map.bySpread.has(word)).toBe(true);
    expect(map.bytes).toBe(word.length + 1);
  });

  it("counts no bytes for hidden links: the search is built from the counted values only", () => {
    const word = "café-a1b2c3d4";
    const bound = boundConfig(4096, 6 + word.length + 1);
    const bounded = new PrivacyRequestFilter(bound);
    const context = new PrivacyFilterContext(bound, TEST_KEY);
    const links = Array.from({ length: 50 }, (_, i) => `https://example.com/track?token=${"a1b2c3d4".repeat(40)}${i}`);
    bounded.filterTexts([code("482193"), `Open [${word}](https://example.com/start?token=abc123def) now`, links.join(" ")], context);
    const map = context.snapshot;
    // The code, the label word, its link and the 50 links.
    expect(map.byOriginal.size).toBe(53);
    expect(map.bytes).toBe(6 + word.length + 1);
    expect(new Set(bounded.searchedValues(map).keys())).toEqual(new Set(["482193", word]));
  });

  it("counts the value as read, not as written", () => {
    const bound = boundConfig(4096, 6);
    const context = new PrivacyFilterContext(bound, TEST_KEY);
    new PrivacyRequestFilter(bound).filterTexts([code("482​193")], context);
    expect(context.snapshot.byOriginal.has("482​193")).toBe(true);
    expect(context.snapshot.bytes).toBe(6);
  });

  it("adds no bytes for a value already held", () => {
    const bound = boundConfig(4096, 6);
    const bounded = new PrivacyRequestFilter(bound);
    const context = new PrivacyFilterContext(bound, TEST_KEY);
    bounded.filterTexts([code("482193")], context);
    bounded.filterTexts([code("482193"), "Again 482193"], context);
    expect(context.snapshot.bytes).toBe(6);
  });

  it("sends placeholder-shaped text whole as a TEXT placeholder whose original is the literal, even where it holds a known value whole", () => {
    const context = new PrivacyFilterContext(config, TEST_KEY);
    const held = makePlaceholder("CODE", "q7rstq7rst");
    context.transaction((map) => {
      map.bySpread.set("a1b2c", held);
      map.byOriginal.set("a1b2c", held);
    });
    const result = filter.filterTexts(["See [CODE_a1b2c] and a1b2c"], context);
    const literal = result.written.find((placeholder) => placeholder.kind === config.literalKind);
    expect(literal).toBeDefined();
    expect(result.texts[0]).toBe(`See ${placeholderText(literal)} and ${placeholderText(held)}`);
    expect(context.snapshot.byOriginal.get("[CODE_a1b2c]")).toEqual(literal);
  });

  // A token-shaped literal inside a personalized link stays inside the link's original: one link placeholder, no literal
  // entry of its own, and restore writes the link back exactly (iOS aLiteralInsideAPersonalizedLinkStaysInTheLink).
  it("keeps a literal inside a personalized link in the link's original", () => {
    const context = new PrivacyFilterContext(config, TEST_KEY);
    const link = "https://example.com/reset?token=8f3k2j9dq7&next=[CODE_a1b2c]";
    const text = `Reset your password: ${link}`;
    const result = filter.filterTexts([text], context);
    expect(result.written.map((placeholder) => placeholder.kind)).toEqual([config.siteKind]);
    const map = context.snapshot.byOriginal;
    expect(map.size).toBe(1);
    expect([...map.values()].some((placeholder) => placeholder.kind === config.literalKind)).toBe(false);
    expect(map.get(link)).toEqual(result.written[0]);
    const carried = new PrivacyCarried(result.written, context);
    expect(new PrivacyRestore(config).restoreText(result.texts[0], carried)).toBe(text);
  });

  it("leaves the context unchanged when a call fails", () => {
    const { context, counter } = countingContext(config, 3);
    filter.filterTexts([code("482193")], context);
    const before = context.snapshot;
    expect(() => filter.filterTexts([code("739104"), code("615028")], context)).toThrow("issue failed");
    expect(counter.issued).toBe(3);
    sameMap(context.snapshot, before);
  });
});

describe("offsets", () => {
  const filter = new PrivacyRequestFilter(config);

  it("move through several replacements", () => {
    const text = "Code 482193, again 482193 end";
    const result = filter.filterTexts(["Your code is 482193", text], new PrivacyFilterContext(config, TEST_KEY));
    const placeholder = placeholderText(result.written[0]);
    const filtered = result.texts[1];
    expect(filtered).toBe(`Code ${placeholder}, again ${placeholder} end`);
    const map = result.offsets[1];
    const grow = placeholder.length - 6;
    expect(map.filteredOffset(0)).toBe(0);
    expect(map.filteredOffset(5)).toBe(5);
    expect(map.filteredOffset(8)).toBe(5 + placeholder.length);
    expect(map.filteredOffset(19)).toBe(19 + grow);
    expect(map.filteredOffset(22)).toBe(19 + grow + placeholder.length);
    expect(map.filteredOffset(text.length)).toBe(filtered.length);
    // Out of range offsets are held to the text.
    expect(map.filteredOffset(-3)).toBe(0);
    expect(map.filteredOffset(text.length + 9)).toBe(filtered.length);
  });

  it("move an offset inside a surrogate pair to its start, and one inside a read-through value past its placeholder", () => {
    const text = "\u{1F600} Your code is 482​193.";
    const result = filter.filterTexts([text], new PrivacyFilterContext(config, TEST_KEY));
    const placeholder = placeholderText(result.written[0]);
    expect(result.texts[0]).toBe(`\u{1F600} Your code is ${placeholder}.`);
    const map = result.offsets[0];
    expect(map.filteredOffset(1)).toBe(0);
    // 482 starts at 16; the read-through character is at 19, inside the replaced span.
    expect(map.filteredOffset(16)).toBe(16);
    expect(map.filteredOffset(19)).toBe(16 + placeholder.length);
    expect(map.filteredOffset(text.length)).toBe(result.texts[0].length);
  });

  it("count a lone surrogate the deletion removes as deleted", () => {
    const text = "a\uD800 Your code is 482193.";
    const result = filter.filterTexts([text], new PrivacyFilterContext(config, TEST_KEY));
    const placeholder = placeholderText(result.written[0]);
    expect(result.texts[0]).toBe(`a Your code is ${placeholder}.`);
    expect(result.offsets[0].filteredOffset(2)).toBe(1);
    expect(result.offsets[0].filteredOffset(text.length)).toBe(result.texts[0].length);
  });

  it.each([7, 0x5eed, 0xbadc0de])("never trap on link edges and never move backwards (seed %i)", (seed) => {
    const random = seeded(seed);
    const loose = ["[", "]", "(", ")", "<", ">", "​", "�", "https://", "mailto:", "example.com", "/", "?x=", "#", "@",
      "482193", "%34%38", " ", "\\", "&amp;", "\u{1F600}", "a", "\n"];
    const inner = ["<", ">", "​", "­", "https://example.com/a?x=", "482193", "%34", "\\", "("];
    const draw = (pieces, upTo) => Array.from({ length: random.below(upTo + 1) }, () => random.pick(pieces)).join("");
    for (let round = 0; round < 1000; round++) {
      let text = "";
      for (let i = 0, n = 1 + random.below(6); i < n; i++) {
        text += random.next() < 0.5 ? `[${draw(inner, 2)}](${draw(inner, 3)})` : draw(loose, 4);
      }
      const result = filter.filterTexts([code("482193"), text], new PrivacyFilterContext(config, TEST_KEY));
      const filtered = result.texts[1];
      const map = result.offsets[1];
      let previous = 0;
      for (let offset = 0; offset <= text.length; offset++) {
        const moved = map.filteredOffset(offset);
        if (!(moved >= previous && moved <= filtered.length)) {
          expect.unreachable(`seed ${seed} round ${round} offset ${offset}: ${JSON.stringify(text)}`);
        }
        previous = moved;
      }
    }
  });
});

describe("the occurrence search", () => {
  // The plain comparison the automaton replaced, kept as its oracle: at each start whose left side is not a letter or
  // digit, the longest value that matches and is whole there; then past it. Its own letter-or-digit test, so a boundary
  // slip in the automaton's is caught.
  const plainOccurrences = (values, units) => {
    const isWord = (c) => c !== undefined && /[0-9A-Za-z]/.test(c);
    const ordered = values.filter((v) => v.length > 0).sort((a, b) => b.length - a.length);
    const found = [];
    let start = 0;
    while (start < units.length) {
      const value = start === 0 || !isWord(units[start - 1])
        ? ordered.find((v) => units.startsWith(v, start) && !isWord(units[start + v.length])) : undefined;
      if (value !== undefined) {
        found.push({ range: { start, end: start + value.length }, value });
        start += value.length;
      } else {
        start += 1;
      }
    }
    return found;
  };

  it.each([1, 0x5eed, 0xc0ffee, 0xfeedface])("agrees with the plain comparison (seed %i)", (seed) => {
    const random = seeded(seed);
    const pieces = ["a", "b", "1", "-", " ", ".", "é", "\u{1F600}"];
    const randomUnits = (count) => Array.from({ length: count }, () => random.pick(pieces)).join("");
    for (let round = 0; round < 600; round++) {
      const values = Array.from({ length: 1 + random.below(12) }, () => randomUnits(1 + random.below(5)));
      // A suffix and a prefix of an existing value, so one value ends inside or starts another (by code unit).
      if (values[0].length > 1) values.push(values[0].slice(1), values[0].slice(0, -1));
      let text = randomUnits(random.below(121));
      // Plant some values so matches are common, not luck.
      for (let i = 0, n = random.below(7); i < n; i++) {
        const at = random.below(text.length + 1);
        text = text.slice(0, at) + random.pick(values) + text.slice(at);
      }
      const automaton = new PrivacyOccurrenceIndex(values).wholeOccurrences(text);
      const oracle = plainOccurrences(values, text);
      expect(automaton.map((o) => o.range), `seed ${seed} round ${round}`).toEqual(oracle.map((o) => o.range));
      expect(automaton.map((o) => values[o.value]), `seed ${seed} round ${round}`).toEqual(oracle.map((o) => o.value));
    }
  });

  it.each([["a0000x ", 14_285], ["a09999 ", 14_285], ["a ", 50_000]])("scans 4096 values sharing a first character inside the budget (%j)", (piece, count) => {
    const index = new PrivacyOccurrenceIndex(Array.from({ length: 4096 }, (_, i) => `a${pad5(i)}`));
    const text = piece.repeat(count);
    expect(timed(() => index.wholeOccurrences(text)).elapsed).toBeLessThan(BUDGET_MS);
  });

  it("scans values that end inside one another inside the budget", () => {
    let chain = 0;
    while ((chain + 1) * (chain + 1) <= config.context.maximumBytes) chain += 1;
    const index = new PrivacyOccurrenceIndex(Array.from({ length: chain }, (_, i) => `${"1!".repeat(i)}1`));
    expect(timed(() => index.wholeOccurrences("1!".repeat(50_000))).elapsed).toBeLessThan(BUDGET_MS);
  });

  it.each(["https://example.com/?q=", "https://example.com/", "https://example.com/?q=%2D",
    "https://example.com/#a=%21?q=%21&amp;b=1", "https://example.com/#/x?q=%21&amp;b=1"])("filters a chain of values inside a kept link inside the budget (%s)", (prefix) => {
    const values = [];
    for (let n = 3; n <= config.detection.password.maximumLength / 2; n++) values.push("!1".repeat(n));
    const context = contextAtTheBound(config, values);
    const text = prefix + "1!".repeat(50_000);
    const filter = new PrivacyRequestFilter(config);
    const { result, elapsed } = timed(() => filter.filterTexts([text], context).texts);
    expect(elapsed).toBeLessThan(BUDGET_MS);
    expect(result).toEqual([text]);
  });

  it.each(["a/".repeat(50_000), `?${"a=b&".repeat(25_000)}`])("reads a link of thousands of components once (%#)", (tail) => {
    const filter = new PrivacyRequestFilter(config);
    const text = `https://example.com/${tail}`;
    const { result, elapsed } = timed(() => filter.filterTexts([code("482193"), text], new PrivacyFilterContext(config, TEST_KEY)).texts);
    expect(elapsed).toBeLessThan(BUDGET_MS);
    expect(result[1]).toBe(text);
  });

  it.each([0, 1, 2, 3])("filters about 100,000 characters at the bound inside the budget (shape %i)", (shape) => {
    const values = Array.from({ length: config.context.maximumEntries - 1 }, (_, i) => `a${pad5(i)}`);
    const context = contextAtTheBound(config, values);
    const text = [
      "a0000x ".repeat(14_285),
      `${values.join(" ")} `.repeat(4),
      "PIN 4829 ".repeat(11_111),
      // Thousands of kept links, each read, decoded and searched.
      Array.from({ length: 3000 }, (_, i) => `https://example.com/docs/page-${i} `).join(""),
    ][shape];
    const filter = new PrivacyRequestFilter(config);
    expect(timed(() => filter.filterTexts([text], context)).elapsed).toBeLessThan(BUDGET_MS);
  });

  it("never builds the search from held links", () => {
    const filler = "a".repeat(6000);
    const context = new PrivacyFilterContext(config, TEST_KEY);
    context.transaction((map) => {
      for (let number = 0; number < config.context.maximumEntries - 1; number++) {
        const link = `https://example.com/track?token=${number}-${filler}`.slice(0, 6000);
        const placeholder = makePlaceholder(config.siteKind, `t${String(number).padStart(9, "0")}`, "example.com");
        map.byOriginal.set(link, placeholder);
        map.bySpread.set(link, placeholder);
      }
    });
    const filter = new PrivacyRequestFilter(config);
    expect(timed(() => filter.filterTexts(["a0000x ".repeat(14_285)], context)).elapsed).toBeLessThan(BUDGET_MS);
    expect(context.snapshot.bytes).toBe(0);
  });

  it("counts no random-looking value read only in a scan-only text, and hides one a sent text carries", () => {
    const bound = boundConfig(2, 1_048_576);
    const bounded = new PrivacyRequestFilter(bound);
    const context = new PrivacyFilterContext(bound, TEST_KEY);
    const ids = ["a", "b", "c"].map((last) => `q7Zx9Lm2Pw8Rt4Kv${last}`);
    const sources = ids.map((id) => `Ref ${id} here`);
    expect(bounded.filterTexts(["Nothing to hide here."], context, { scanOnly: sources }).texts).toEqual(["Nothing to hide here."]);
    expect(context.snapshot.byOriginal.size).toBe(0);
    const sent = bounded.filterTexts([`Use ${ids[0]} now.`], context, { scanOnly: sources });
    expect(sent.written.map((placeholder) => placeholder.kind)).toEqual(["ID"]);
    expect(sent.texts[0]).not.toContain(ids[0]);
    expect(context.snapshot.byOriginal.size).toBe(1);
  });

  it("filters with the byte bound full of long values inside the budget", () => {
    const random = seeded(0x5eed);
    // Letters and dots only: a run of letters and digits can be a random-looking value, and a `_` or `-` can end a
    // key prefix (`hf_`), so either could make new values that pass the bound and refuse the request; this measures
    // the occurrence search over known values.
    const alphabet = "abcdefghijklmnopqrstuvwxyz.";
    const length = config.context.maximumBytes / config.context.maximumEntries;
    const values = Array.from({ length: config.context.maximumEntries }, () => Array.from({ length }, () => random.pick(alphabet)).join(""));
    const context = contextAtTheBound(config, values);
    expect(context.snapshot.bytes).toBe(config.context.maximumBytes);
    const text = values.slice(0, Math.floor(100_000 / (length + 1))).join(" ");
    const filter = new PrivacyRequestFilter(config);
    expect(timed(() => filter.filterTexts([text], context)).elapsed).toBeLessThan(BUDGET_MS);
  });
});

describe("JSON values", () => {
  it("are read and written back in one order, a structural key's value skipped at any depth", () => {
    const tree = { b: ["x", 1, { c: "y", dueDate: "z" }], a: "w", n: null, t: true };
    const structural = new Set(["dueDate"]);
    expect(jsonStrings(tree, structural)).toEqual(["w", "x", "y"]);
    const rebuilt = jsonReplacing(tree, structural, ["W", "X", "Y"]);
    expect(rebuilt).toEqual({ b: ["X", 1, { c: "Y", dueDate: "z" }], a: "W", n: null, t: true });
    // The tree given is not changed.
    expect(tree).toEqual({ b: ["x", 1, { c: "y", dueDate: "z" }], a: "w", n: null, t: true });
  });

  it("sort keys by their UTF-16 code units", () => {
    // U+1F600 (a surrogate pair starting at 0xD83D) comes before U+FF21 (one unit).
    expect(jsonStrings({ "\u{1F600}": "astral", "Ａ": "wide" }, new Set())).toEqual(["astral", "wide"]);
    // Many keys, an integer-like one included, which a JS object enumerates first whatever its order.
    const order = ["1", "B", "Z", "_", "a", "c", "é", "\u{1F600}", "Ａ"];
    const tree = {};
    for (const key of [...order].reverse()) tree[key] = `value ${key}`;
    expect(jsonStrings(tree, new Set())).toEqual(order.map((key) => `value ${key}`));
  });

  it("encode a many-key tool output again with sorted keys", () => {
    const filter = new PrivacyRequestFilter(config);
    const output = "{\"h\":\"8\",\"c\":\"3\",\"f\":\"6\",\"a\":\"1\",\"g\":\"7\",\"b\":\"2\",\"e\":\"5\",\"d\":\"4\",\"10\":\"x\",\"9\":\"y\"}";
    expect(filterToolOutputs(filter, [output], new PrivacyFilterContext(config, TEST_KEY)).outputs)
      .toEqual(["{\"10\":\"x\",\"9\":\"y\",\"a\":\"1\",\"b\":\"2\",\"c\":\"3\",\"d\":\"4\",\"e\":\"5\",\"f\":\"6\",\"g\":\"7\",\"h\":\"8\"}"]);
  });

  it("encode every JSON tool output again from the values the filter read", () => {
    const filter = new PrivacyRequestFilter(config);
    const untouched = "{ \"b\" : 1,   \"a\":\"hello\\/world\" }";
    const changed = "{\"b\":\"Your verification code is 482193.\",\"a\":\"x\"}";
    // Parsers differ on which copy of a duplicated key they keep (first or last); every one drops the middle copy.
    const duplicated = "{\"a\":\"x\",\"a\":\"Reminder: 482193 expires soon.\",\"a\":\"x\"}";
    const result = filterToolOutputs(filter, [untouched, changed, duplicated], new PrivacyFilterContext(config, TEST_KEY));
    const placeholder = placeholderText(result.filtered.written[0]);
    // Slashes are written unescaped (iOS escapes them); the decoded values are the same.
    expect(result.outputs).toEqual([
      "{\"a\":\"hello/world\",\"b\":1}",
      `{"a":"x","b":"Your verification code is ${placeholder}."}`,
      "{\"a\":\"x\"}",
    ]);
  });

  it("read only an object or array tool output as JSON", () => {
    for (const output of ["482193", "\"482193\"", "true", "null", "Plain text"]) expect(partForToolOutput(output)).toEqual({ text: output });
    for (const output of ["[1]", "{\"a\":\"b\"}", " [\"x\"] "]) expect(partForToolOutput(output).json).toBeDefined();
  });

  it("list the packed fields and the keys of their items the filter keeps", () => {
    expect(Object.keys(PACKED_FIELD_STRUCTURAL_KEYS)).toEqual(["user_reminders_json", "recipients_json"]);
    expect([...PACKED_FIELD_STRUCTURAL_KEYS.user_reminders_json]).toEqual(["dueDate", "dueTime", "type", "source", "uniqueId", "messageId"]);
    expect([...PACKED_FIELD_STRUCTURAL_KEYS.recipients_json]).toEqual([]);
  });
});

describe("an excerpt after an earlier text", () => {
  const filter = new PrivacyRequestFilter(config);
  const marks = { open: "\u0001", close: "\u0002", ellipsis: "\u2026" };
  const source = "Meeting notes kinkajou. Your verification code is 482193.";
  const piece = () => ({ excerpt: "\u0001Meeting\u0002 notes kinkajou\u2026", sources: [source], marks, withheld: "" });

  // An excerpt's source alone cues a value an earlier text sent bare: the value stays, so a chain's check fails its
  // round. With no earlier text it leaves.
  it("keeps a value its source cues when an earlier text sent it", () => {
    const earlier = new PrivacyFilterContext(config, TEST_KEY);
    const kept = filterParts(filter, [{ pieces: [piece()] }], earlier, { sentBefore: ["Reminder: 482193 expires soon."] });
    expect(kept.withheld).toEqual([false]);
    expect([...earlier.snapshot.byOriginal.keys()]).toEqual(["482193"]);
    const none = new PrivacyFilterContext(config, TEST_KEY);
    const dropped = filterParts(filter, [{ pieces: [piece()] }], none);
    expect(dropped.withheld).toEqual([false]);
    expect(none.snapshot.byOriginal.size).toBe(0);
  });

  it("fails a chain's round that sends such an excerpt", () => {
    const context = new PrivacyFilterContext(config, TEST_KEY);
    const chain = new PrivacyFilterChain(filter, context, [{ text: "Hello." }]);
    chain.round(["Reminder: 482193 expires soon."]);
    expect(() => chain.roundParts([{ pieces: [piece()] }])).toThrow(expect.objectContaining({ code: "frozenPrefix" }));
    expect(chain.sent).toEqual(["Hello.", "Reminder: 482193 expires soon."]);
  });
});

// Scan-only passwords of the longest length, each one different (a five-digit number then a rotation of one alphabet),
// whose bytes reach the bound exactly: the largest search a call can build. On each path (a plain call, a chain's later
// round, an excerpt whose sources hold the load) it finishes inside the time budget; one password more fails closed.
describe("the working map at the bound", () => {
  const filter = new PrivacyRequestFilter(config);
  const length = config.detection.password.maximumLength;
  const count = Math.floor(config.context.maximumBytes / length);
  const alphabet = "aB3dE5gH7jK9mN2pQ4sT6vW8yZ";
  const passwords = Array.from({ length: count }, (_, index) => String(index).padStart(5, "0")
    + Array.from({ length: length - 5 }, (_, i) => alphabet[(i + index) % alphabet.length]).join(""));
  const sources = [];
  for (let start = 0; start < count; start += 64) sources.push(passwords.slice(start, start + 64).map((p) => `Password: ${p}`).join("\n"));
  const plain = "Nothing to hide here.";
  const marks = { open: "\u0001", close: "\u0002", ellipsis: "\u2026" };
  const call = (path, load) => {
    const context = new PrivacyFilterContext(config, TEST_KEY);
    if (path === "texts") return () => filter.filterTexts([plain], context, { scanOnly: load }).texts;
    if (path === "chainRound") {
      const chain = new PrivacyFilterChain(filter, context, [{ text: "Hello there." }]);
      return () => chain.round([plain], { scanOnly: load }).outputs;
    }
    const piece = { excerpt: "\u0001Nothing\u0002 to hide here.", sources: [plain, ...load], marks, withheld: "" };
    return () => filterParts(filter, [{ pieces: [piece] }], context).filtered.texts;
  };

  it.each(["texts", "chainRound", "excerpt"])("stays inside the time budget on the %s path, and one more fails", (path) => {
    expect(count * length).toBe(config.context.maximumBytes);
    const { result, elapsed } = timed(call(path, sources));
    expect(result).toEqual([plain]);
    expect(elapsed).toBeLessThan(BUDGET_MS);
    const extra = `Password: 99999${passwords[0].slice(5)}`;
    expectContextBound(call(path, [...sources, extra]));
  });
});
