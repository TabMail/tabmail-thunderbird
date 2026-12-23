/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// privacyFilterRestore.test.js - an answer given its real values back: only carried placeholders are filled, in one
// pass, and anything else placeholder-like refuses the answer; a tool call restored on a copy or refused; a filtered text
// cut without splitting a placeholder; one request's exchange. Translated from iOS PrivacyRestoreTests, the answer-check
// tests of PrivacyFilterVectorTests, PrivacyToolCallTests and the placeholderSafeCut tests of PrivacyCutTests; what the
// shared vectors pin (answers, restore, toolCalls) runs in privacyFilterVectors.test.js.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { PrivacyAnswerCheck } from "../agent/modules/privacyFilter/answerCheck.js";
import { PrivacyFilterContext } from "../agent/modules/privacyFilter/context.js";
import { placeholderSafeCut } from "../agent/modules/privacyFilter/cuts.js";
import { jsonReader, PrivacyEngine, PrivacyExchange, TEXT_READER } from "../agent/modules/privacyFilter/exchange.js";
import { idKey, makePlaceholder, placeholderText } from "../agent/modules/privacyFilter/placeholder.js";
import { PrivacyCarried, PrivacyRestore } from "../agent/modules/privacyFilter/restore.js";
import { PrivacyToolCall, TOOL_CALL_REFUSALS } from "../agent/modules/privacyFilter/toolCall.js";
import { BOUND_TEST_TIMEOUT_MS, BUDGET_MS, config, timed, TEST_KEY } from "./helpers/privacyFilter.js";

// The bounds here are on CPU time (`timed`); a busy machine only takes longer on the clock.
vi.setConfig({ testTimeout: BOUND_TEST_TIMEOUT_MS });

const HERE = path.dirname(fileURLToPath(import.meta.url));
const code = makePlaceholder("CODE", "h318hm4q7z");
const other = makePlaceholder("CODE", "k2m9qw5r3t");
const link = makePlaceholder("LINK", "k2m9qw5r3t", "example.com");
const restore = new PrivacyRestore(config);
const expectUnresolved = (run) => expect(run).toThrow(expect.objectContaining({ code: "unresolvedAnswer" }));

/** A context holding `originals` (original to placeholder), as the filter would leave it. */
function contextHolding(originals) {
  const context = new PrivacyFilterContext(config, TEST_KEY);
  context.transaction((map) => {
    for (const [original, placeholder] of originals) {
      map.byOriginal.set(original, placeholder);
      map.ids.set(idKey(placeholder.kind, placeholder.id), original);
    }
  });
  return context;
}

describe("restore", () => {
  it("refuses a carried placeholder the context holds no original for", () => {
    const context = contextHolding([["482193", code]]);
    expectUnresolved(() => new PrivacyCarried([code, other], context));
  });

  it("does not read a restored value again", () => {
    const context = contextHolding([[placeholderText(other), code], ["482193", other]]);
    const carried = new PrivacyCarried([code, other], context);
    expect(restore.restoreText(`Value: ${placeholderText(code)}`, carried)).toBe(`Value: ${placeholderText(other)}`);
  });

  it("refuses an answer whose projection holds what the answer does not", () => {
    const carried = new PrivacyCarried([code], contextHolding([["482193", code]]));
    expect(restore.restoreText(`Code ${placeholderText(code)}`, carried, (text) => text)).toBe("Code 482193");
    expectUnresolved(() => restore.restoreText(`Code ${placeholderText(code)}`, carried, (text) => `${text} [CODE_zz9zzzz9zz]`));
  });

  it("projects the trimmed answer", () => {
    const carried = new PrivacyCarried([link], contextHolding([["https://example.com/start?token=abc123", link]]));
    expect(restore.restoreText("Open [LINK_k2m9qw5r3t exa", carried, (text) => text)).toBe("Open ");
  });

  it("returns an answer that was blank before any trim, and refuses one a trim leaves blank", () => {
    const carried = new PrivacyCarried([code], contextHolding([["482193", code]]));
    expect(restore.restoreText("", carried)).toBe("");
    expect(restore.restoreText("  \n", carried)).toBe("  \n");
    expectUnresolved(() => restore.restoreText(" \u2028[CODE_h3", carried));
    // Each member of Swift's whitespace set left alone by a trim refuses; U+FEFF and U+200B are no members, so the trim
    // leaves text.
    for (const blank of [" ", "\t", "\n", "\v", "\f", "\r", "\u0085", "\u00a0", "\u3000", "\u2028", "\u2029"]) {
      expectUnresolved(() => restore.restoreText(`${blank}[CODE_h3`, carried));
    }
    for (const text of ["\ufeff", "\u200b"]) expect(restore.restoreText(`${text}[CODE_h3`, carried)).toBe(text);
  });

  it("restores an original holding a placeholder shape on every path", () => {
    const original = "pw[CODE_zz9zzzz9zz]x";
    const carried = new PrivacyCarried([code], contextHolding([[original, code]]));
    expect(restore.restoreText(`Value: ${placeholderText(code)}`, carried)).toBe(`Value: ${original}`);
    const raw = '{"summary": "Value: [CODE_h318hm4q7z]"}';
    expect(restore.restoreDecoded(`Value: ${placeholderText(code)}`, raw, carried)).toBe(`Value: ${original}`);
    expect(restore.restoreJSON(JSON.parse(raw), raw, carried)).toEqual({ summary: `Value: ${original}` });
  });

  it("checks a decoded string and its raw answer each on their own", () => {
    const carried = new PrivacyCarried([code], contextHolding([["482193", code]]));
    expectUnresolved(() => restore.restoreDecoded("[CODE_zz9zzzz9zz]", '{"summary": "\\u005bCODE_zz9zz]"}', carried));
    expectUnresolved(() => restore.restoreDecoded("ok", '{"summary": "ok", "note": "[CODE_zz9zzzz9zz]"}', carried));
    expect(restore.restoreDecoded(`Code ${placeholderText(code)}`, '{"summary": "Code [CODE_h318hm4q7z]"}', carried)).toBe("Code 482193");
  });

  it("checks a tree's raw answer", () => {
    const carried = new PrivacyCarried([code], contextHolding([["482193", code]]));
    const raw = '{"summary": "Code [CODE_h318hm4q7z\\u005d"}';
    const tree = JSON.parse(raw);
    expect(tree).toEqual({ summary: `Code ${placeholderText(code)}` });
    expectUnresolved(() => restore.restoreJSON(tree, raw, carried));
  });

  it("refuses a JSON key holding anything placeholder-like, and keeps a plain key", () => {
    const carried = new PrivacyCarried([code], contextHolding([["482193", code]]));
    expect(restore.restoreJSON({ summary: [`Code ${placeholderText(code)}`] }, "", carried)).toEqual({ summary: ["Code 482193"] });
    expectUnresolved(() => restore.restoreJSON({ [placeholderText(code)]: 1 }, "", carried));
    expectUnresolved(() => restore.restoreJSON({ "[CODE_zz9zzzz9zz]": 1 }, "", carried));
  });

  it("refuses an id the scope issued but this request did not carry", () => {
    const carried = new PrivacyCarried([code], contextHolding([["482193", code], ["551234", other]]));
    expectUnresolved(() => restore.restoreText(`Code ${placeholderText(code)}, see ${other.id}`, carried));
    expectUnresolved(() => restore.restoreJSON({ [code.id]: 1 }, "", carried));
  });

  it("trims only a carried token's start at the last bracket", () => {
    expect(restore.trimCutToken("Code [CODE_h3", [])).toBe("Code [CODE_h3");
    expect(restore.trimCutToken("Code [CODE_h3", [code])).toBe("Code ");
    expect(restore.trimCutToken("Code [CODE_k2", [code])).toBe("Code [CODE_k2");
    expect(restore.trimCutToken(`Code ${placeholderText(code)}`, [code])).toBe(`Code ${placeholderText(code)}`);
    expect(restore.trimCutToken(`Code ${placeholderText(code)}, again [CODE_h3`, [code])).toBe(`Code ${placeholderText(code)}, again `);
  });

  // JS passes trees by reference where Swift copies them: the restored tree is a new one.
  it("leaves the given tree unchanged and keeps a __proto__ key as a key", () => {
    const carried = new PrivacyCarried([code], contextHolding([["482193", code]]));
    const tree = JSON.parse('{"__proto__": "Code [CODE_h318hm4q7z]", "list": ["[CODE_h318hm4q7z]"], "n": 2, "none": null}');
    const before = structuredClone(tree);
    const restored = restore.restoreJSON(tree, "", carried);
    expect(tree).toEqual(before);
    expect(Object.hasOwn(restored, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(restored)).toBe(Object.prototype);
    expect(restored).toEqual(JSON.parse('{"__proto__": "Code 482193", "list": ["482193"], "n": 2, "none": null}'));
  });
});

describe("the answer check", () => {
  const check = new PrivacyAnswerCheck(config);

  it("names the placeholder each exact match spells, the site-less link spelling included", () => {
    const matches = PrivacyAnswerCheck.exactMatches("[LINK_k2m9qw5r3t] [CODE_h318hm4q7z] [LINK_k2m9qw5r3t example.com]", [code, link]);
    expect(matches.map((m) => m.placeholder)).toEqual([link, code, link]);
  });

  // The `]` is looked for only as far as the longest carried spelling reaches. A million brackets between two-byte
  // characters take milliseconds that way; a scan to the end from every bracket takes far past the budget.
  it("reads a long bracket run in linear time", () => {
    const answer = `\u00e9${"[".repeat(1_000_000)}\u4e00`;
    const { elapsed } = timed(() => {
      PrivacyAnswerCheck.exactMatches(answer, [code]);
      check.isUnresolved(answer, [code], new Set([code.id]));
    });
    expect(elapsed).toBeLessThan(BUDGET_MS);
  });

  // Swift reads the answer's units as a String first, so a lone surrogate is U+FFFD there: either way it joins no id run.
  it("reads a lone surrogate beside an id as a boundary", () => {
    expect(check.isUnresolved(`\uD800${code.id}\uDC00`, [], new Set([code.id]))).toBe(true);
    expect(check.isUnresolved(`x${code.id}`, [], new Set([code.id]))).toBe(false);
  });
});

describe("tool calls", () => {
  const calls = new PrivacyToolCall(config);

  it("return each refusal's own fixed result, none repeating what the model wrote", () => {
    const results = TOOL_CALL_REFUSALS.map((refusal) => calls.result(refusal));
    expect(results).toEqual(TOOL_CALL_REFUSALS.map((refusal) => config.toolCalls.results[refusal]));
    expect(new Set(results).size).toBe(4);
    for (const result of results) expect(result.includes("[")).toBe(false);
  });

  it("refuse arguments that are not a JSON object", () => {
    const carried = new PrivacyCarried([], new PrivacyFilterContext(config, TEST_KEY));
    for (const text of ["not json", "[1]", '"text"', "null", "3"]) {
      expect(calls.prepare("email_compose", text, carried), text).toEqual({ refused: "undecodable" });
    }
  });

  it("list nothing for a tool named like an object property", () => {
    const carried = new PrivacyCarried([code], contextHolding([["482193", code]]));
    for (const tool of ["constructor", "toString", "__proto__"]) {
      expect(calls.prepare(tool, '{"url": "[CODE_h318hm4q7z]"}', carried), tool).toEqual({ run: { arguments: { url: "482193" }, forwarded: {} } });
    }
  });

  it("refuse a ruled argument when any one of its strings holds a placeholder", () => {
    const carried = new PrivacyCarried([code], contextHolding([["482193", code]]));
    const hidden = `https://example.com/?c=${placeholderText(code)}`;
    for (const url of [["https://example.com/page", hidden], { home: "https://example.com/page", next: hidden }]) {
      expect(calls.prepare("web_read", JSON.stringify({ url }), carried)).toEqual({ refused: "privateLink" });
    }
    expect(calls.prepare("template_read", JSON.stringify({ template_id: ["plain", placeholderText(code)] }), carried))
      .toEqual({ refused: "privateName" });
    expect(calls.prepare("web_read", JSON.stringify({ url: ["https://example.com/a", "https://example.com/b"] }), carried).run)
      .toBeDefined();
  });

  it("check the raw argument text, not only what it decodes to", () => {
    const carried = new PrivacyCarried([code], contextHolding([["482193", code]]));
    expect(calls.prepare("email_compose", '{"body": "Use [CODE_h318hm4q7z\\u005d"}', carried)).toEqual({ refused: "unavailable" });
    expect(calls.prepare("email_compose", '{"body": "Use [CODE_h318hm4q7z]"}', carried))
      .toEqual({ run: { arguments: { body: "Use 482193" }, forwarded: {} } });
  });

  // The rules name tools by the backend's names. Every name they list for Thunderbird is a tool Thunderbird registers,
  // so a renamed tool cannot fall out of its rule unnoticed (`web_open` is Voice's).
  it("are ruled by names Thunderbird registers", () => {
    const core = fs.readFileSync(path.join(HERE, "../chat/tools/core.js"), "utf8");
    const table = core.slice(core.indexOf("const TOOL_IMPL = {"), core.indexOf("};", core.indexOf("const TOOL_IMPL = {")));
    const registered = new Set([...table.matchAll(/^\s*([a-z_]+):/gm)].map((m) => m[1]));
    expect(registered.has("web_read")).toBe(true);
    const rules = config.toolCalls;
    const named = new Set([...Object.keys(rules.deviceURLArguments), ...Object.keys(rules.nameArguments), ...Object.keys(rules.modelFormArguments)]);
    named.delete("web_open");
    expect([...named].filter((tool) => !registered.has(tool))).toEqual([]);
  });
});

describe("the placeholder-safe cut", () => {
  const cut = (text, limit, written, keepingEnd = false) => placeholderSafeCut(text, limit, { keepingEnd, written });
  const codeText = placeholderText(code);
  const linkText = placeholderText(link);

  it("keeps a placeholder whole or drops it whole, carrying only the kept ones", () => {
    const text = `Code ${codeText} now`;
    expect(cut(text, 8, [code])).toEqual({ text: "Code ", kept: [] });
    expect(cut(text, 8, [code], true)).toEqual({ text: " now", kept: [] });
    expect(cut(text, text.length - 2, [code])).toEqual({ text: `Code ${codeText} n`, kept: [code] });
  });

  it("leaves a text within the limit unchanged, carrying its placeholders in the order given", () => {
    const text = `Open ${codeText} and ${linkText} now`;
    expect(cut(text, 1000, [link, code])).toEqual({ text, kept: [link, code] });
    expect(cut(text, 1000, [makePlaceholder("CODE", "z7z7z7z7z7")]).kept).toEqual([]);
  });

  it("keeps or drops a placeholder after a stray bracket whole", () => {
    const text = `[See ${codeText} now`;
    expect(cut(text, 8, [code])).toEqual({ text: "[See ", kept: [] });
    expect(cut(text, 8, [code], true)).toEqual({ text: " now", kept: [] });
    expect(cut(text, 1000, [code]).kept).toEqual([code]);
  });

  it("carries a placeholder at the window's edge", () => {
    expect(cut(`${codeText} and ${linkText}`, 1000, [code, link]).kept).toEqual([code, link]);
    expect(cut(`${codeText}${linkText} end`, codeText.length + 3, [code, link])).toEqual({ text: codeText, kept: [code] });
    expect(cut(`start ${codeText}${linkText}`, linkText.length + 3, [code, link], true)).toEqual({ text: linkText, kept: [link] });
  });

  it("moves past a combining mark after a placeholder when keeping the end", () => {
    expect(cut(`pre ${codeText}\u0301 more`, 10, [code], true)).toEqual({ text: " more", kept: [] });
  });

  it("carries a placeholder written twice once, and when one copy is kept", () => {
    const text = `A ${codeText} then B ${codeText} end`;
    expect(cut(text, 1000, [code]).kept).toEqual([code]);
    expect(cut(text, text.length - 8, [code])).toEqual({ text: `A ${codeText} then B `, kept: [code] });
  });

  it("carries a placeholder before a combining mark", () => {
    const text = `Password: ${codeText}\u0301 more`;
    expect(cut(text, 1000, [code]).kept).toEqual([code]);
    expect(cut(text, text.length - 2, [code]).kept).toEqual([code]);
  });

  // 4096 written placeholders (the context's bound) against about 100,000 units of placeholders, open brackets or one
  // long bracketed run: each cut is one pass and finishes inside the budget.
  it.each([0, 1, 2])("stays inside the budget on hostile shape %i", (shape) => {
    const many = Array.from({ length: 4096 }, (_, i) => makePlaceholder("CODE", `t${String(i).padStart(9, "0")}`));
    const text = shape === 0 ? many.map(placeholderText).join(" ").repeat(2)
      : shape === 1 ? "[".repeat(100_000) : `[${"a".repeat(100_000)}]`;
    const { result, elapsed } = timed(() => cut(text, 20_000, many));
    expect(elapsed).toBeLessThan(BUDGET_MS);
    if (shape === 0) expect(result.kept.length).toBeGreaterThan(0);
  });

  it("lands on a character boundary", () => {
    expect(cut("ab\u{1F600}cd", 3, [])).toEqual({ text: "ab", kept: [] });
  });

  it("handles a placeholder longer than the text and a text of brackets", () => {
    expect(cut("ab", 1, [link])).toEqual({ text: "a", kept: [] });
    expect(cut("[[]]][", 3, [code])).toEqual({ text: "[[]", kept: [] });
  });
});

describe("the exchange", () => {
  const engine = new PrivacyEngine(config, TEST_KEY);

  it("filters a request and restores its answer against what it carried", () => {
    const exchange = new PrivacyExchange(TEXT_READER, engine);
    const { texts, sent } = exchange.filter(["Your verification code is 482193.", "Repeat: 482193"]);
    expect(texts.every((text) => !text.includes("482193"))).toBe(true);
    expect(sent.flagged).toBe(true);
    const placeholder = sent.carried.placeholders[0];
    expect(exchange.restoreAnswer(`Use ${placeholderText(placeholder)}.`, sent)).toBe("Use 482193.");
    expectUnresolved(() => exchange.restoreText("Use [CODE_zz9zzzz9zz].", sent));
  });

  it("flags nothing when nothing was hidden", () => {
    const exchange = new PrivacyExchange(TEXT_READER, engine);
    const { texts, sent } = exchange.filter(["Lunch at noon?"]);
    expect(texts).toEqual(["Lunch at noon?"]);
    expect(sent.flagged).toBe(false);
    expect(exchange.restoreAnswer("Sounds good.", sent)).toBe("Sounds good.");
  });

  it("restores a JSON answer's exact characters and writes slashes as they are", () => {
    const exchange = new PrivacyExchange(jsonReader((text) => JSON.parse(text)), engine);
    const { sent } = exchange.filter(['Password: Xk7"mQ2\\p', "See https://example.com/r?token=a1b2c3d4e5f6 today"]);
    const [password, hidden] = sent.carried.placeholders.slice().sort((a, b) => a.kind.localeCompare(b.kind)).reverse();
    expect([password.kind, hidden.kind]).toEqual(["PASSWORD", "LINK"]);
    const answer = JSON.stringify({ summary: `Password: ${placeholderText(password)}`, links: [placeholderText(hidden)] });
    const restored = exchange.restoreAnswer(answer, sent);
    expect(JSON.parse(restored)).toEqual({ summary: 'Password: Xk7"mQ2\\p', links: ["https://example.com/r?token=a1b2c3d4e5f6"] });
    expect(restored.includes("https://example.com/")).toBe(true);
  });

  it("restores a JSON array answer, and reports an unresolved answer as an error on both readers", () => {
    const json = new PrivacyExchange(jsonReader((text) => JSON.parse(text)), engine);
    const { sent } = json.filter(["Your verification code is 482193."]);
    const token = placeholderText(sent.carried.placeholders[0]);
    expect(json.restoreAnswer(JSON.stringify([`Use ${token}`]), sent)).toBe('["Use 482193"]');
    expectUnresolved(() => json.restoreAnswer('["[CODE_zz9zzzz9zz]"]', sent));
    const text = new PrivacyExchange(TEXT_READER, engine);
    const textSent = text.filter(["Your verification code is 482193."]).sent;
    expectUnresolved(() => text.restoreAnswer("Use [CODE_zz9zzzz9zz].", textSent));
  });

  it("gives no answer when the caller's reader decodes no tree", () => {
    const exchange = new PrivacyExchange(jsonReader((text) => { try { return JSON.parse(text); } catch { return null; } }), engine);
    const { sent } = exchange.filter(["Your verification code is 482193."]);
    expect(exchange.restoreAnswer(`Use ${placeholderText(sent.carried.placeholders[0])}`, sent)).toBeNull();
    expect(exchange.restoreAnswer('"a string"', sent)).toBeNull();
  });

  it("names every original it holds and every value its scan-only texts find, without changing the context", () => {
    const exchange = new PrivacyExchange(TEXT_READER, engine, ["Password: Xk7/mQ2p9"]);
    exchange.filter(["Your verification code is 482193."]);
    const before = exchange.context.snapshot;
    expect([...exchange.originals()].sort()).toEqual(["482193", "Xk7/mQ2p9"]);
    expect(exchange.context.snapshot).toEqual(before);
  });

  it("hides a value its scan-only texts cue wherever the request repeats it", () => {
    const bare = new PrivacyExchange(TEXT_READER, engine);
    expect(bare.filter(["Repeat: Xk7/mQ2p9"]).sent.flagged).toBe(false);
    const cued = new PrivacyExchange(TEXT_READER, engine, ["Password: Xk7/mQ2p9"]);
    const { texts, sent } = cued.filter(["Repeat: Xk7/mQ2p9"]);
    expect(sent.flagged).toBe(true);
    expect(texts).toEqual([`Repeat: ${placeholderText(sent.carried.placeholders[0])}`]);
  });

  // An escaped Markdown destination is written with its backslash and read without it: both spellings are named, from
  // the context and from a scan-only text.
  it("names a value as written and as read", () => {
    const written = "https://example.com/a\\)b?token=a1b2c3d4e5f6";
    const read = "https://example.com/a)b?token=a1b2c3d4e5f6";
    const held = new PrivacyExchange(TEXT_READER, engine);
    held.filter([`[x](${written})`]);
    expect([...held.originals()].sort()).toEqual([written, read].sort());
    const scanned = new PrivacyExchange(TEXT_READER, engine, [`[x](${written})`]);
    expect([...scanned.originals()].sort()).toEqual([written, read].sort());
  });

  it("keeps a context of its own", () => {
    const first = new PrivacyExchange(TEXT_READER, engine);
    const second = new PrivacyExchange(TEXT_READER, engine);
    first.filter(["Your verification code is 482193."]);
    expect(second.context.snapshot.byOriginal.size).toBe(0);
    expect(() => second.sent(first.filter(["Again 482193"]).sent.carried.placeholders)).toThrow(expect.objectContaining({ code: "unresolvedAnswer" }));
  });
});
