/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// privacyFilterParts.test.js - cuts and excerpts that never leave part of a hidden value, pieces resolved and filtered in
// one call, and a request chain's rounds against one context (the frozen-prefix check). Translated from iOS
// PrivacyCutTests, PrivacyExcerptTests, PrivacyPiecesTests and PrivacyFilterChainTests; the placeholder-safe cut tests
// come with the answer check.

import { describe, expect, it, vi } from "vitest";
import { PrivacyFilterChain } from "../agent/modules/privacyFilter/chain.js";
import { PrivacyFilterContext } from "../agent/modules/privacyFilter/context.js";
import { EncodedText } from "../agent/modules/privacyFilter/encoded.js";
import { unheldEndLookAhead } from "../agent/modules/privacyFilter/config.js";
import { safeCut } from "../agent/modules/privacyFilter/cuts.js";
import { alignedExcerpt } from "../agent/modules/privacyFilter/excerpts.js";
import { keyedId } from "../agent/modules/privacyFilter/keyedId.js";
import { filterParts, Pieces } from "../agent/modules/privacyFilter/parts.js";
import { placeholderText } from "../agent/modules/privacyFilter/placeholder.js";
import { PrivacyRequestFilter } from "../agent/modules/privacyFilter/requestFilter.js";
import {
  BOUND_TEST_TIMEOUT_MS, boundConfig, BUDGET_MS, code, config, contextAtTheBound, expectContextBound, pad5, sameMap, seeded, timed, TEST_KEY } from "./helpers/privacyFilter.js";

// The bounds here are on CPU time (`timed`); a busy machine only takes longer on the clock.
vi.setConfig({ testTimeout: BOUND_TEST_TIMEOUT_MS });

// The value sweeps walk every shared vector's values through every cut or window: a few seconds alone, more on a
// loaded runner, so they get more than vitest's 5 s default (as the calendar sweeps do).
const SWEEP_TIMEOUT_MS = 60_000;

const filter = new PrivacyRequestFilter(config);
const marks = { open: "\u0001", close: "\u0002", ellipsis: "…" };
const cue = "Your verification code is 482193.";
const repeatText = "Reminder: 482193 expires soon.";
const expectFrozenPrefix = (run) => expect(run).toThrow(expect.objectContaining({ code: "frozenPrefix" }));
const atTheBound = () => contextAtTheBound(config, Array.from({ length: config.context.maximumEntries - 1 }, (_, i) => `a${pad5(i)}`));

// A text with codes, passwords and links, and every piece of four or more characters of every value it hides when sent
// whole.
const valueText = "Hello there. Your verification code is 482193. Later: 482193 again. See "
  + "https://example.com/page?ref=482193 and https://example.com/t?uid=8f3a9c2e71b4d605 here. "
  + "[Open your file](https://example.com/f\\;jsessionid=1A2B3C?uid=8f3a9c2e71b4d605) then. "
  + "Password: Xk7/mQ2p9 done. Password: QzKmbTrwPLsx end.";
const valuePieces = () => {
  const whole = new PrivacyFilterContext(config, TEST_KEY);
  filter.filterTexts([valueText], whole);
  const originals = [...whole.snapshot.byOriginal.keys()];
  expect(originals.length).toBeGreaterThanOrEqual(6);
  return new Set(originals.flatMap((original) => (original.length < 4 ? [original]
    : Array.from({ length: original.length - 3 }, (_, i) => original.slice(i, i + 4)))));
};
// The filtered text with every placeholder written replaced by U+0000, so a piece left beside one is still found.
const withoutPlaceholders = (text, written) => written.reduce((rest, p) => rest.replaceAll(placeholderText(p), "\u0000"), text);

describe("cuts", () => {
  it("read the context and leave it as it was", () => {
    const context = new PrivacyFilterContext(config, TEST_KEY);
    filter.filterTexts([cue], context);
    const before = context.snapshot;
    safeCut(filter, "Password: Xk7/mQ2p9 and Reminder: 482193 expires soon.", 20, context, { scanOnly: ["Your code is 739104."] });
    sameMap(context.snapshot, before);
  });

  it("keep only what filtering the cut text sends", () => {
    const bound = boundConfig(2, 1 << 20);
    const bounded = new PrivacyRequestFilter(bound);
    const context = new PrivacyFilterContext(bound, TEST_KEY);
    const cut = safeCut(bounded, "Password: Xk7/mQ2p9 and your verification code is 482193.", 10, context);
    expect(context.snapshot.byOriginal.size).toBe(0);
    expect(bounded.filterTexts([cut.text], context, { scanOnly: cut.scanOnly }).texts).toEqual([""]);
    expect(context.snapshot.byOriginal.size).toBe(0);
  });

  it("never leave part of a value, wherever the limit falls, keeping either end", () => {
    const pieces = valuePieces();
    for (const keepingEnd of [false, true]) {
      for (let limit = 0; limit <= valueText.length; limit++) {
        const result = filterParts(filter, [{ pieces: [{ cut: valueText, limit, keepingEnd }] }], new PrivacyFilterContext(config, TEST_KEY));
        const rest = withoutPlaceholders(result.filtered.texts[0], result.filtered.written);
        const left = [...pieces].filter((piece) => rest.includes(piece));
        if (left.length > 0) expect.unreachable(`limit ${limit} keepingEnd ${keepingEnd}: ${rest}`);
        expect(result.cuts[0].end - result.cuts[0].start).toBeLessThanOrEqual(limit);
      }
    }
  }, SWEEP_TIMEOUT_MS);

  it("count no random-looking value of a source past the cut, and never split one", () => {
    const bound = boundConfig(2, 1 << 20);
    const bounded = new PrivacyRequestFilter(bound);
    const ids = ["a", "b", "c", "d"].map((last) => `q7Zx9Lm2Pw8Rt4Kv${last}`);
    const text = ids.join(" ");
    for (const keepingEnd of [false, true]) {
      // The limit falls inside the second value from the kept end: the cut keeps one value whole.
      const limit = ids[0].length + 4;
      const context = new PrivacyFilterContext(bound, TEST_KEY);
      const result = filterParts(bounded, [{ pieces: [{ cut: text, limit, keepingEnd }] }], context);
      const kept = keepingEnd ? ids[3] : ids[0];
      expect(result.cuts[0].end - result.cuts[0].start).toBe(kept.length + 1);
      expect(result.filtered.written.map((placeholder) => placeholder.kind)).toEqual(["ID"]);
      const rest = withoutPlaceholders(result.filtered.texts[0], result.filtered.written);
      expect(ids.some((id) => rest.includes(id.slice(0, 4)) || rest.includes(id.slice(-4)))).toBe(false);
      expect(context.snapshot.byOriginal.size).toBe(1);
    }
  });

  it("land on a character boundary", () => {
    // An emoji with a skin tone is one character of four units; a limit inside it keeps it whole or drops it whole.
    const text = `ab\u{1F44D}\u{1F3FD}cd`;
    for (let limit = 2; limit <= 6; limit++) {
      const cut = safeCut(filter, text, limit, new PrivacyFilterContext(config, TEST_KEY));
      expect([`ab`, `ab\u{1F44D}\u{1F3FD}`]).toContain(cut.text);
      const end = safeCut(filter, text, limit, new PrivacyFilterContext(config, TEST_KEY), { keepingEnd: true });
      expect([`cd`, `\u{1F44D}\u{1F3FD}cd`]).toContain(end.text);
    }
  });

  it("cut and filter about 100,000 characters at the bound inside the budget", () => {
    const context = atTheBound();
    const text = "a09999 ".repeat(14_285);
    const { result, elapsed } = timed(() => {
      const cut = safeCut(filter, text, 50_000, context);
      return filter.filterTexts([cut.text], context, { scanOnly: cut.scanOnly }).texts;
    });
    expect(elapsed).toBeLessThan(BUDGET_MS);
    expect(result[0].length).toBeLessThanOrEqual(50_000);
  });
});

describe("excerpts", () => {
  it("read the context and leave it as it was", () => {
    const context = new PrivacyFilterContext(config, TEST_KEY);
    filter.filterTexts([cue], context);
    const before = context.snapshot;
    const cut = alignedExcerpt(filter, "…Reminder: 739104 \u0001expires\u0002 soon.",
      ["Password: Xk7/mQ2p9 and Reminder: 739104 expires soon."], marks, ["Your code is 739104."], context);
    expect(cut).not.toBeNull();
    sameMap(context.snapshot, before);
  });

  it("keep only the value the excerpt sends", () => {
    const bound = boundConfig(2, 1 << 20);
    const bounded = new PrivacyRequestFilter(bound);
    const context = new PrivacyFilterContext(bound, TEST_KEY);
    const aligned = alignedExcerpt(bounded, "…your verification code is \u0001482193\u0002.",
      ["Password: Xk7/mQ2p9 and your verification code is 482193."], marks, [], context);
    expect(context.snapshot.byOriginal.size).toBe(0);
    const sent = bounded.filterTexts([aligned.text], context, { scanOnly: aligned.scanOnly });
    expect(sent.texts).toEqual([`…your verification code is ${placeholderText(sent.written[0])}.`]);
    expect([...context.snapshot.byOriginal.keys()]).toEqual(["482193"]);
  });

  it("are withheld when their marks are unusable or they hold no text", () => {
    const context = new PrivacyFilterContext(config, TEST_KEY);
    const align = (excerpt, sources, withMarks) => alignedExcerpt(filter, excerpt, sources, withMarks, [], context);
    expect(align("[Hello] there", ["[Hello] there"], { open: "[", close: "]", ellipsis: "…" })).toBeNull();
    expect(align("\u0001Hello] there", ["Hello] there"], { open: "\u0001", close: "]", ellipsis: "…" })).toBeNull();
    expect(align("[Hello\u0002 there", ["[Hello there"], { open: "[", close: "\u0002", ellipsis: "…" })).toBeNull();
    expect(align("\u0001Hello\u0002 there", ["Hello there"], { open: "\u0001", close: "\u0002", ellipsis: "\u{1F600}" })).toBeNull();
    expect(align("\u0001Hello\u0002 there", ["Hello there"], { open: "\u0001", close: "\u0002", ellipsis: "\u0003" })).toBeNull();
    // A mark of more than one character (iOS types each as one scalar).
    expect(align("\u0001\u0001Hello\u0002 there", ["Hello there"], { open: "\u0001\u0001", close: "\u0002", ellipsis: "…" })).toBeNull();
    expect(align("…\u0001\u0002…", ["Hello there"], marks)).toBeNull();
    expect(alignedExcerpt(filter, "\u0001Hello\u0002 there", ["Hello there"], marks, ["Hi"], context))
      .toEqual({ text: "Hello there", scanOnly: ["Hi", "Hello there"] });
  });

  it("never leave part of a value, for every window SQLite could cut", () => {
    const pieces = valuePieces();
    // Tokens as SQLite's unicode61 tokenizer reads them: runs of letters and digits.
    const tokens = [];
    let offset = 0;
    for (const c of valueText) {
      if (/[\p{Alphabetic}\p{N}]/u.test(c)) {
        const last = tokens[tokens.length - 1];
        if (last && last.end === offset) last.end = offset + c.length;
        else tokens.push({ start: offset, end: offset + c.length });
      }
      offset += c.length;
    }
    const string = (start, end) => valueText.slice(start, end);
    const snippetTokens = 16;
    let sentCount = 0;
    for (let first = 0; first < tokens.length; first++) {
      for (let last = first; last < Math.min(first + snippetTokens, tokens.length); last++) {
        const start = first === 0 ? 0 : tokens[first].start;
        const end = last === tokens.length - 1 ? valueText.length : tokens[last].end;
        // Each marking: the marked runs of tokens (index pairs), in order.
        const markings = [...new Set([first, Math.floor((first + last) / 2), last])].map((marked) => {
          const word = string(tokens[marked].start, tokens[marked].end).toLowerCase();
          const runs = [];
          for (let i = first; i <= last; i++) if (string(tokens[i].start, tokens[i].end).toLowerCase() === word) runs.push([i, i]);
          return runs;
        });
        if (last > first) markings.push([[first, first + 1]]);
        for (const marking of markings) {
          let excerpt = first === 0 ? "" : "…";
          let at = start;
          for (const [from, to] of marking) {
            excerpt += `${string(at, tokens[from].start)}\u0001${string(tokens[from].start, tokens[to].end)}\u0002`;
            at = tokens[to].end;
          }
          excerpt += string(at, end) + (last === tokens.length - 1 ? "" : "…");
          const result = filterParts(filter, [{ pieces: [{ excerpt, sources: [valueText], marks, withheld: "" }] }], new PrivacyFilterContext(config, TEST_KEY));
          if (result.withheld[0]) continue;
          sentCount += 1;
          const rest = withoutPlaceholders(result.filtered.texts[0], result.filtered.written);
          const left = [...pieces].filter((piece) => rest.includes(piece));
          if (left.length > 0) expect.unreachable(`${excerpt} -> ${rest}`);
        }
      }
    }
    // Most windows are sent: withholding is for an excerpt with nothing outside a protected range.
    expect(sentCount).toBeGreaterThan(tokens.length * 2);
  }, SWEEP_TIMEOUT_MS);

  it("align and filter at the bound inside the budget, found at every place of the source", () => {
    const context = atTheBound();
    const source = "a09999 ".repeat(14_285);
    const excerpt = "…a09999 a09999 \u0001a09999\u0002 a09999 a09999 a09999 a09999 a09999…";
    const { result, elapsed } = timed(() => {
      const aligned = alignedExcerpt(filter, excerpt, [source], marks, [], context);
      return filter.filterTexts([aligned.text], context, { scanOnly: aligned.scanOnly }).texts;
    });
    expect(elapsed).toBeLessThan(BUDGET_MS);
    expect(result[0]).toBe(excerpt.replaceAll("\u0001", "").replaceAll("\u0002", ""));
  });

  it("align against ranges at every place inside the budget, keeping only what lies between two codes", () => {
    const context = atTheBound();
    const source = "Code: 482 193. ".repeat(6_666);
    const excerpt = "…482 193. \u0001Code\u0002: 482 193. \u0001Code\u0002: 482…";
    const { result, elapsed } = timed(() => {
      const cut = alignedExcerpt(filter, excerpt, [source], marks, [], context);
      return { cut, sent: cut ? filter.filterTexts([cut.text], context, { scanOnly: cut.scanOnly }).texts : [] };
    });
    expect(elapsed).toBeLessThan(BUDGET_MS);
    expect(result.cut?.text).toBe("…. Code: 482 193. …");
    expect(result.sent.some((text) => text.includes("482"))).toBe(false);
  });

  it("find bracket-heavy shapes in time linear in the source", () => {
    const context = atTheBound();
    const column = `${"[,".repeat(50_000)}x`;
    const markedColumn = `${"[,".repeat(50_000)}\u0001x\u0002`;
    const gap = ",,[".repeat(33_000);
    const source = `a[b[c[d x${gap} y[z`;
    const window = `…c[d \u0001x\u0002${gap} y…`;
    const periodic = `…${",,[".repeat(1000)}…`;
    const { result, elapsed } = timed(() => [[markedColumn, column], [window, source], [periodic, source]]
      .map(([excerpt, text]) => alignedExcerpt(filter, excerpt, [text], marks, [], context)?.text ?? null));
    expect(elapsed).toBeLessThan(BUDGET_MS);
    expect(result).toEqual([column, `…c[d x${gap} y…`, periodic]);
  });
});

describe("pieces", () => {
  it("cut and align in one call exactly as the steps do", () => {
    const text = "Your verification code is 482193. Use 482193 now.";
    const source = "Your verification code is 482193. Thanks.";
    const excerpt = "…\u0001482193\u0002. Thanks.";
    const sibling = "Reminder: the code 482193 expires soon.";
    const steps = new PrivacyFilterContext(config, TEST_KEY);
    const cut = safeCut(filter, text, 12, steps, { keepingEnd: true, scanOnly: [sibling, source] });
    const aligned = alignedExcerpt(filter, excerpt, [source], marks, [sibling, text], steps);
    const stepped = filter.filterTexts([sibling, cut.text + aligned.text], steps, { scanOnly: [text, source] });
    const oneCall = filterParts(filter, [{ text: sibling }, {
      pieces: [{ cut: text, limit: 12, keepingEnd: true }, { excerpt, sources: [source], marks, withheld: "" }],
    }], new PrivacyFilterContext(config, TEST_KEY));
    const numbered = (texts, written) => texts.map((t) => written.reduce((s, p, i) => s.replaceAll(placeholderText(p), `{${i + 1}}`), t));
    expect(numbered(oneCall.filtered.texts, oneCall.filtered.written)).toEqual(numbered(stepped.texts, stepped.written));
    expect(oneCall.cuts[0].end - oneCall.cuts[0].start).toBe(cut.text.length);
    expect(oneCall.withheld).toEqual([false]);
  });

  it("under a structural key are assembled plainly and never reach the context", () => {
    const context = new PrivacyFilterContext(config, TEST_KEY);
    const pieces = new Pieces([{ text: "token: " }, { cut: "Ab3dE9fK2q77", limit: 30, keepingEnd: false }]);
    const deeper = new Pieces([{ text: "password: " }, { cut: "Xk7mQ2p9Lw", limit: 30, keepingEnd: false }]);
    const tree = { uniqueId: pieces, meta: { inner: [{ value: deeper }] }, body: "plain" };
    const result = filterParts(filter, [{ json: tree, structural: new Set(["uniqueId", "meta"]) }], context);
    expect(context.snapshot.byOriginal.size + context.snapshot.bySpread.size).toBe(0);
    expect(result.filtered.texts).toEqual(["plain"]);
    expect(result.cuts).toEqual([{ start: 0, end: 10 }, { start: 0, end: 12 }]);
    // Sent as assembled, in the tree given back; the tree given is not changed.
    expect(result.parts[0].json).toEqual({ uniqueId: "token: Ab3dE9fK2q77", meta: { inner: [{ value: "password: Xk7mQ2p9Lw" }] }, body: "plain" });
    expect(tree.uniqueId).toBe(pieces);
  });

  it("never leave part of a value beside a neighbouring piece", () => {
    const value = "482193";
    const fragments = Array.from({ length: value.length - 2 }, (_, i) => value.slice(i, i + 3));
    const shapes = [
      (limit, keepingEnd) => [{ text: "Your verification code is " }, { cut: "482193 expires in ten minutes.", limit, keepingEnd }],
      (limit, keepingEnd) => [{ cut: "Please note: 482193", limit, keepingEnd }, { text: " is your verification code." }],
      (limit, keepingEnd) => [{ text: "482193 " }, { cut: "is your verification code. More text follows.", limit, keepingEnd }],
      (limit, keepingEnd) => [{ cut: "More text first. Your verification code is", limit, keepingEnd }, { text: " 482193" }],
    ];
    shapes.forEach((shape, index) => {
      const uncut = shape(Infinity, false).map((piece) => piece.text ?? piece.cut).join("");
      const whole = filter.filterTexts([uncut], new PrivacyFilterContext(config, TEST_KEY));
      expect(whole.texts.every((t) => !t.includes(value)), `shape ${index} is hidden when sent uncut`).toBe(true);
      for (const keepingEnd of [false, true]) {
        for (let limit = 0; limit <= uncut.length; limit++) {
          const result = filterParts(filter, [{ pieces: shape(limit, keepingEnd) }], new PrivacyFilterContext(config, TEST_KEY));
          const rest = withoutPlaceholders(result.filtered.texts[0], result.filtered.written);
          if (fragments.some((f) => rest.includes(f))) expect.unreachable(`shape ${index} limit ${limit} keepingEnd ${keepingEnd}: ${rest}`);
        }
      }
    });
  });

  // A stored text's values are known to a cut by its entries, not only by its cues: a value it holds with no cue (an
  // answer "It is [CODE_…]."), standing bare in a cut text, is kept whole, wherever the limit falls, on a context that
  // has never seen it, exactly as when a text in the call cues it.
  it("never leave part of a value a stored text in the call holds, with or without its cue", () => {
    const value = "482193";
    const id = keyedId(TEST_KEY, "CODE", value, config.id);
    const values = [{ kind: "CODE", id, value }];
    const fragments = Array.from({ length: value.length - 2 }, (_, i) => value.slice(i, i + 3));
    const cutText = "Reminder 482193 tail. More text follows here.";
    // The stored text as a part of its own, as a piece of another part, and as an excerpt of stored AI text.
    const holders = (stored) => [
      ["a part", { text: new EncodedText(stored, values) }],
      ["a piece", { pieces: [{ text: new EncodedText(stored, values) }] }],
      ["an excerpt", { pieces: [{ excerpt: `\u0001Memory\u0002 note. ${stored}`, sources: [`Memory note. ${stored}`], marks, withheld: "", values }] }],
    ];
    let compared = 0;
    for (const stored of [`It is [CODE_${id}].`, `Your verification code is [CODE_${id}].`]) {
      for (const [as, holder] of holders(stored)) {
        for (const keepingEnd of [false, true]) {
          for (let limit = 0; limit <= cutText.length; limit++) {
            const cutPart = { pieces: [{ cut: cutText, limit, keepingEnd }] };
            const result = filterParts(filter, [holder, cutPart], new PrivacyFilterContext(config, TEST_KEY));
            const rest = withoutPlaceholders(result.filtered.texts[1], result.filtered.written);
            if (fragments.some((f) => rest.includes(f))) expect.unreachable(`${stored} as ${as}, limit ${limit} keepingEnd ${keepingEnd}: ${rest}`);
            // The cut kept is the one made when a text in the call cues the value.
            const cued = filterParts(filter, [{ text: cue }, cutPart], new PrivacyFilterContext(config, TEST_KEY));
            expect(result.cuts.at(-1), `${stored} as ${as}, limit ${limit} keepingEnd ${keepingEnd}`).toEqual(cued.cuts[0]);
            compared += 1;
          }
        }
      }
    }
    expect(compared).toBe(2 * 3 * 2 * (cutText.length + 1));
  }, SWEEP_TIMEOUT_MS);

  it("keep an unheld end's look-ahead before the end", () => {
    const lookAhead = unheldEndLookAhead(config);
    // The code's cue lies inside the look-ahead, and its value runs on past the read: kept whole, it would go out bare.
    const text = `Notes. ${"word ".repeat(lookAhead)}Your verification code is 4821`;
    const limit = text.length;
    const result = filterParts(filter, [{ pieces: [{ cut: text, limit, keepingEnd: false, unheldEnd: true }] }], new PrivacyFilterContext(config, TEST_KEY));
    expect(result.cuts[0].end).toBeLessThanOrEqual(text.length - lookAhead);
    expect(result.cuts[0].end).toBeGreaterThan(0);
    expect(result.filtered.texts[0].includes("4821")).toBe(false);
    // Without an unheld end the same limit keeps the text whole.
    const held = filterParts(filter, [{ pieces: [{ cut: text, limit, keepingEnd: false }] }], new PrivacyFilterContext(config, TEST_KEY));
    expect(held.cuts[0].end).toBe(text.length);
    expect(() => filterParts(filter, [{ pieces: [{ cut: text, limit: 10, keepingEnd: true, unheldEnd: true }] }],
      new PrivacyFilterContext(config, TEST_KEY))).toThrow("only a prefix has an unheld end");
  });

  it("keep nothing of link-heavy pages in the context", () => {
    const context = new PrivacyFilterContext(config, TEST_KEY);
    const perSource = Math.floor(config.context.maximumEntries / 21);
    for (let page = 0; page < 2; page++) {
      const results = Array.from({ length: 20 }, (_, number) => {
        const links = Array.from({ length: perSource }, (_, i) => `Open https://example.com/track?token=a1b2c3d4e5f6p${page}r${number}n${i} now.`);
        return { excerpt: "\u0001Hello\u0002 kinkajou there.…", sources: [`Notes ${number}`, `Hello kinkajou there. ${links.join(" ")}`], marks, withheld: "" };
      });
      // A cut of a link-heavy text runs the dry run over its links too.
      const cutText = `Hello kinkajou there. ${Array.from({ length: perSource }, (_, i) => `Open https://example.com/track?token=a1b2c3d4e5f6p${page}c${i} now.`).join(" ")}`;
      const parts = [...results.map((piece) => ({ pieces: [piece] })), { pieces: [{ cut: cutText, limit: 15, keepingEnd: false }] }];
      const result = filterParts(filter, parts, context);
      expect(result.withheld).toEqual(Array(20).fill(false));
      expect(result.filtered.texts).toEqual([...Array(20).fill("Hello kinkajou there.…"), "Hello kinkajou "]);
      const map = context.snapshot;
      expect(map.byOriginal.size + map.bySpread.size + map.ids.size).toBe(0);
    }
  });

  it("leave the context unchanged when a call fails", () => {
    const bound = boundConfig(1, 1 << 20);
    const bounded = new PrivacyRequestFilter(bound);
    const context = new PrivacyFilterContext(bound, TEST_KEY);
    bounded.filterTexts(["Your verification code is 482193."], context);
    const before = context.snapshot;
    expectContextBound(() => filterParts(bounded, [{ pieces: [{ cut: "Password: Xk7/mQ2p9 and the code 482193.", limit: 30, keepingEnd: false }] }], context));
    sameMap(context.snapshot, before);
  });

  it("filter a search page at the bound inside the budget", () => {
    const context = atTheBound();
    const body = "a09999 ".repeat(14_285);
    const excerpt = "…a09999 a09999 \u0001a09999\u0002 a09999 a09999 a09999 a09999 a09999…";
    const results = Array.from({ length: 20 }, (_, number) => ({
      excerpt, marks, withheld: "",
      sources: [`msg${number}@example.com`, `Notes ${number}`, "Sam <sam@example.com>", "Alex <alex@example.com>", "", "invoice.pdf", body],
    }));
    const { result, elapsed } = timed(() => filterParts(filter, results.map((piece) => ({ json: new Pieces([piece]), structural: [] })), context));
    expect(elapsed).toBeLessThan(BUDGET_MS);
    expect(result.withheld).toEqual(Array(20).fill(false));
  });
});

describe("the chain", () => {
  it("records nothing of a failed round and keeps its values", () => {
    const context = new PrivacyFilterContext(config, TEST_KEY);
    const chain = new PrivacyFilterChain(filter, context, [{ text: "Hello." }]);
    expect(chain.round([repeatText]).outputs).toEqual([repeatText]);
    expect(chain.sent).toEqual(["Hello.", repeatText]);
    expectFrozenPrefix(() => chain.round([cue]));
    expect(chain.sent).toEqual(["Hello.", repeatText]);
    const placeholder = context.snapshot.byOriginal.get("482193");
    expect(placeholder).toBeDefined();
    const retry = new PrivacyFilterChain(filter, context, [{ text: repeatText }]);
    expect(retry.first.filtered.texts).toEqual([`Reminder: ${placeholderText(placeholder)} expires soon.`]);
  });

  it("keeps a value only a round's source cues when an earlier round sent it bare", () => {
    const bare = new PrivacyFilterContext(config, TEST_KEY);
    const chain = new PrivacyFilterChain(filter, bare, [{ text: "Hello." }]);
    chain.round([repeatText]);
    expectFrozenPrefix(() => chain.round(["Nothing to hide here."], { scanOnly: [cue] }));
    expect(chain.sent).toEqual(["Hello.", repeatText]);
    const placeholder = bare.snapshot.byOriginal.get("482193");
    const retry = new PrivacyFilterChain(filter, bare, [{ text: repeatText }]);
    expect(retry.first.filtered.texts).toEqual([`Reminder: ${placeholderText(placeholder)} expires soon.`]);

    const clean = new PrivacyFilterContext(config, TEST_KEY);
    const passing = new PrivacyFilterChain(filter, clean, [{ text: "Hello." }]);
    passing.round(["Nothing to hide here."], { scanOnly: [cue] });
    expect(passing.sent).toEqual(["Hello.", "Nothing to hide here."]);
    expect(clean.snapshot.byOriginal.size).toBe(0);
  });

  it("keeps only the value an earlier link holds", () => {
    const bound = boundConfig(32, 1_048_576);
    const bounded = new PrivacyRequestFilter(bound);
    const link = "See https://example.com/help/%34%38%32%31%39%33 today.";
    const tracked = Array.from({ length: 20 }, (_, i) => `Open https://example.com/track?token=a1b2c3d4e5f6${i} now.`).join(" ");
    const context = new PrivacyFilterContext(bound, TEST_KEY);
    const chain = new PrivacyFilterChain(bounded, context, [{ text: "Hello." }]);
    chain.round([link]);
    expect(chain.sent).toEqual(["Hello.", link]);
    expectFrozenPrefix(() => chain.round(["Nothing to hide here."], { scanOnly: [`${cue} ${tracked} Your verification code is 739104.`] }));
    const map = context.snapshot;
    expect([...map.byOriginal.keys()]).toEqual(["482193"]);
    expect([...map.bySpread.keys()]).toEqual(["482193"]);
    expect(map.ids.size).toBe(1);
    expect(map.bytes).toBe(6);
    const retry = new PrivacyFilterChain(bounded, context, [{ text: link }]);
    expect(retry.first.filtered.texts[0].includes("%34%38%32%31%39%33")).toBe(false);

    const clean = new PrivacyFilterContext(bound, TEST_KEY);
    const passing = new PrivacyFilterChain(bounded, clean, [{ text: "Hello." }]);
    passing.round(["See https://example.com/help/start today."]);
    passing.round(["Nothing to hide here."], { scanOnly: [`${cue} ${tracked}`] });
    expect(clean.snapshot.byOriginal.size).toBe(0);
  });

  it("keeps, in a nested chain, a value the outer chain sent bare", () => {
    const bare = "Reminder: 482193 expires soon.";
    const context = new PrivacyFilterContext(config, TEST_KEY);
    const outer = new PrivacyFilterChain(filter, context, [{ text: bare }]);
    expect(outer.sent).toEqual([bare]);
    const nested = new PrivacyFilterChain(filter, context, [{ text: "Draft a reply." }], { scanOnly: [cue], outer: outer.sent });
    expect(nested.first.filtered.texts).toEqual(["Draft a reply."]);
    expect([...context.snapshot.byOriginal.keys()]).toEqual(["482193"]);
    expectFrozenPrefix(() => outer.round(["Done."]));

    const alone = new PrivacyFilterContext(config, TEST_KEY);
    const passing = new PrivacyFilterChain(filter, alone, [{ text: bare }]);
    new PrivacyFilterChain(filter, alone, [{ text: "Draft a reply." }], { scanOnly: [cue] });
    expect(alone.snapshot.byOriginal.size).toBe(0);
    passing.round(["Done."]);
    expect(passing.sent).toEqual([bare, "Done."]);
  });

  it("keeps a value hidden only inside a link it sent", () => {
    const encoded = "%34%38%32%31%39%33";
    const link = `See https://example.com/help/${encoded} today.`;
    const context = new PrivacyFilterContext(config, TEST_KEY);
    const chain = new PrivacyFilterChain(filter, context, [{ text: "Hello." }]);
    const first = chain.round([link], { scanOnly: [cue] });
    expect(first.outputs.length).toBe(1);
    expect(first.outputs[0].includes(encoded)).toBe(false);
    expect(context.snapshot.byOriginal.has("482193")).toBe(true);
    const second = chain.round([link]);
    expect(second.outputs.length).toBe(1);
    expect(second.outputs[0].includes(encoded)).toBe(false);
  });

  it("keeps, in a nested chain's later round, a value the outer chain sent bare", () => {
    const bare = "Reminder: 482193 expires soon.";
    const context = new PrivacyFilterContext(config, TEST_KEY);
    const outer = new PrivacyFilterChain(filter, context, [{ text: bare }]);
    const nested = new PrivacyFilterChain(filter, context, [{ text: "Draft a reply." }], { outer: outer.sent });
    expect(context.snapshot.byOriginal.size).toBe(0);
    nested.round(["Nothing to hide here."], { scanOnly: [cue] });
    expect([...context.snapshot.byOriginal.keys()]).toEqual(["482193"]);
    expectFrozenPrefix(() => outer.round(["Done."]));

    const alone = new PrivacyFilterContext(config, TEST_KEY);
    const passing = new PrivacyFilterChain(filter, alone, [{ text: bare }]);
    const unlinked = new PrivacyFilterChain(filter, alone, [{ text: "Draft a reply." }]);
    unlinked.round(["Nothing to hide here."], { scanOnly: [cue] });
    expect(alone.snapshot.byOriginal.size).toBe(0);
    passing.round(["Done."]);
    expect(passing.sent).toEqual([bare, "Done."]);
  });

  it("sees, in the check alone, a value another call added", () => {
    const context = new PrivacyFilterContext(config, TEST_KEY);
    const chain = new PrivacyFilterChain(filter, context, [{ text: "Hello." }]);
    chain.round([repeatText]);
    chain.check();
    filter.filterTexts([cue], context);
    expectFrozenPrefix(() => chain.check());
  });

  // A placeholder-shaped literal the second pass sends as a TEXT placeholder is no value (the check never looks for one),
  // so the change is read with those literals written back.
  it("agrees with a second filter pass", () => {
    // Ids are keyed, so the held code's placeholder spelling is known before the call.
    const heldId = keyedId(TEST_KEY, "CODE", "482193", config.id);
    const held = () => {
      const context = new PrivacyFilterContext(config, TEST_KEY);
      filter.filterTexts([cue, "Password: Xk7/mQ2p9"], context);
      return context;
    };
    const pieces = ["Hello", "again,", "482193", "4821930", "482​193", "A482193", "Xk7/mQ2p9", "Xk7", "739104",
      "https://example.com/page?ref=482193", "https://example.com/help/%34%38%32%31%39%33",
      "https://example.com/page?ref=739104", `[CODE_${heldId}]`, "[CODE_a1b2c]", "[LINK_q9zzzq9zzz 482193.example]", "(482193)", "now."];
    const random = seeded(0x2b);
    let flagged = 0, clear = 0;
    for (let i = 0; i < 300; i++) {
      const text = Array.from({ length: 1 + random.below(6) }, () => random.pick(pieces)).join(" ");
      const holds = filter.holdsKnownValue([text], held());
      const againContext = held();
      let unliteral = filter.filterTexts([text], againContext).texts[0];
      for (const [original, placeholder] of againContext.snapshot.byOriginal) {
        if (placeholder.kind === config.literalKind) unliteral = unliteral.split(placeholderText(placeholder)).join(original);
      }
      const changed = unliteral !== text;
      const detects = filter.detector.detectInSentText(text).length > 0;
      if (holds) {
        flagged += 1;
        expect(changed, text).toBe(true);
      } else {
        clear += 1;
        expect(!changed || detects, text).toBe(true);
      }
    }
    expect(flagged).toBeGreaterThan(0);
    expect(clear).toBeGreaterThan(0);
  });
});
