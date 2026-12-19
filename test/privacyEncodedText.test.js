/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// privacyEncodedText.test.js - stored AI text kept encoded (agent/modules/privacyFilter/encoded.js): the `values` entries
// beside a text, provenance (only an encoded text's own tokens are carried; every other token-shaped run is a literal),
// the encoded answer the send step gives for storage, and decode for screens and actions.

import { describe, expect, it } from "vitest";
import { PrivacyFilterContext } from "../agent/modules/privacyFilter/context.js";
import { decodeText, EncodedText, readValues } from "../agent/modules/privacyFilter/encoded.js";
import { PrivacyEngine } from "../agent/modules/privacyFilter/exchange.js";
import { keyedId } from "../agent/modules/privacyFilter/keyedId.js";
import { filterParts } from "../agent/modules/privacyFilter/parts.js";
import { idKey, placeholderText, PrivacyPlaceholderPatterns } from "../agent/modules/privacyFilter/placeholder.js";
import { PrivacyFilterChain } from "../agent/modules/privacyFilter/chain.js";
import { PrivacyCarried } from "../agent/modules/privacyFilter/restore.js";
import { PrivacyToolRound } from "../agent/modules/privacyFilter/toolRound.js";
import { config, sameMap, TEST_KEY } from "./helpers/privacyFilter.js";

const engine = new PrivacyEngine(config, TEST_KEY);
const { filter, restore } = engine;
const patterns = new PrivacyPlaceholderPatterns(config);
/** Another account's key: a stored id made before the devices converged. */
const OTHER_KEY = TEST_KEY.map((byte) => byte ^ 0x5a);
const idOf = (kind, value, key = TEST_KEY) => keyedId(key, kind, value, config.id);
const STORED_ID = idOf("CODE", "482193", OTHER_KEY);
const STORED = `Your code is [CODE_${STORED_ID}].`;
const VALUES = [{ kind: "CODE", id: STORED_ID, value: "482193" }];

/** The filter's call on `texts`, with an answer that repeats every written token restored and encoded. */
function sendAndAnswer(texts, context = engine.newContext()) {
  const result = filter.filterTexts(texts, context);
  const carried = new PrivacyCarried(result.written, context);
  return { result, carried, context };
}

describe("values", () => {
  it("reads entries with ids in lower case, each id once", () => {
    expect(readValues([{ kind: "CODE", id: "H318HM4Q7Z", value: "1" }, { kind: "CODE", id: "h318hm4q7z", value: "1" }]))
      .toEqual([{ kind: "CODE", id: "h318hm4q7z", value: "1" }]);
  });

  it("reads a malformed field as absent, whole", () => {
    const good = { kind: "CODE", id: "h318hm4q7z", value: "1" };
    for (const raw of [undefined, null, "x", {}, [null], [good, { kind: "CODE", id: "k2m9qw5r3t" }], [good, { ...good, value: 2 }],
      [good, { ...good, kind: "" }], [good, { ...good, value: "2" }]]) {
      expect(readValues(raw), JSON.stringify(raw)).toEqual([]);
    }
  });
});

describe("decode", () => {
  it("writes each of the text's own tokens as its value, in any letter case, and leaves any other token as it is", () => {
    const values = [{ kind: "CODE", id: "h318hm4q7z", value: "482193" }, { kind: "LINK", id: "k2m9qw5r3t", value: "https://example.com/r?t=1" }];
    const text = "A [CODE_H318HM4Q7Z], [LINK_k2m9qw5r3t example.com], [LINK_k2m9qw5r3t], [CODE_zz9zzzz9zz], [CODE_k2m9qw5r3t].";
    expect(decodeText(text, values, patterns))
      .toBe("A 482193, https://example.com/r?t=1, https://example.com/r?t=1, [CODE_zz9zzzz9zz], [CODE_k2m9qw5r3t].");
  });

  it("reads no value again, takes no site on a kind without one, and leaves a text with malformed entries unchanged", () => {
    const values = [{ kind: "CODE", id: "h318hm4q7z", value: "[CODE_k2m9qw5r3t]" }, { kind: "CODE", id: "k2m9qw5r3t", value: "x" }];
    expect(decodeText("[CODE_h318hm4q7z] [CODE_h318hm4q7z example.com]", values, patterns)).toBe("[CODE_k2m9qw5r3t] [CODE_h318hm4q7z example.com]");
    expect(decodeText("[CODE_h318hm4q7z]", "not entries", patterns)).toBe("[CODE_h318hm4q7z]");
    expect(engine.decode("[CODE_h318hm4q7z]", values)).toBe("[CODE_k2m9qw5r3t]");
  });
});

describe("provenance", () => {
  it("carries an encoded text's own token as it stands, and restores its value", () => {
    const { result, carried } = sendAndAnswer([new EncodedText(STORED, VALUES)]);
    expect(result.texts).toEqual([STORED]);
    expect(result.written.map(placeholderText)).toEqual([`[CODE_${STORED_ID}]`]);
    expect(restore.restoreText(`Use [CODE_${STORED_ID}].`, carried)).toBe("Use 482193.");
  });

  it("sends the same token in a fresh text as a literal, which restores to the literal and never to the value", () => {
    const mail = `A mail quoting [CODE_${STORED_ID}].`;
    const { result, carried } = sendAndAnswer([new EncodedText(STORED, VALUES), mail]);
    const literal = result.written.find((p) => p.kind === config.literalKind);
    expect(literal).toBeDefined();
    expect(result.texts[1]).toBe(`A mail quoting ${placeholderText(literal)}.`);
    expect(restore.restoreText(`Quoted: ${placeholderText(literal)}`, carried)).toBe(`Quoted: [CODE_${STORED_ID}]`);
    // With no encoded text in the request, the mail's token is a literal all the same.
    const alone = sendAndAnswer([mail]);
    expect(alone.result.written.map((p) => p.kind)).toEqual([config.literalKind]);
  });

  it("sends a token of an encoded text whose id is not in its own entries as a literal", () => {
    const { result } = sendAndAnswer([new EncodedText(`${STORED} And [CODE_zz9zzzz9zz].`, VALUES)]);
    expect(result.written.map((p) => p.kind)).toEqual(["CODE", config.literalKind]);
    expect(new EncodedText(STORED, "malformed").values).toEqual([]);
    expect(sendAndAnswer([new EncodedText(STORED, "malformed")]).result.written.map((p) => p.kind)).toEqual([config.literalKind]);
  });

  it("hides a bare repeat of a carried value in a fresh text under the current key's id: one value under two ids", () => {
    const { result, carried } = sendAndAnswer([new EncodedText(STORED, VALUES), "The mail says 482193 too."]);
    const current = idOf("CODE", "482193");
    expect(current).not.toBe(STORED_ID);
    expect(result.texts[1]).toBe(`The mail says [CODE_${current}] too.`);
    expect(restore.restoreText(`[CODE_${STORED_ID}] and [CODE_${current}]`, carried)).toBe("482193 and 482193");
  });

  it("keeps a value seen only under another key's id in the context: a later call hides its bare repeat", () => {
    const later = "Is 482193 still valid?";
    expect(filter.filterTexts([later], engine.newContext()).texts).toEqual([later]);
    const context = engine.newContext();
    expect(filter.filterTexts([new EncodedText(STORED, VALUES)], context).texts).toEqual([STORED]);
    const second = filter.filterTexts([later], context);
    const current = idOf("CODE", "482193");
    expect(second.texts).toEqual([`Is [CODE_${current}] still valid?`]);
    expect(restore.restoreText(`[CODE_${current}]`, new PrivacyCarried(second.written, context))).toBe("482193");
  });

  it("keeps a value a tool round carried under another key's id for the chain's later rounds", () => {
    const later = "Is 482193 still valid?";
    const control = new PrivacyFilterChain(filter, engine.newContext(), [{ text: "Hello." }]);
    expect(control.round([later]).outputs).toEqual([later]);

    const context = engine.newContext();
    const chain = new PrivacyFilterChain(filter, context, [{ text: "Hello." }]);
    const recorder = new PrivacyToolRound(config);
    expect(chain.roundParts(recorder.parts([`Stored: ${recorder.encoded(STORED, VALUES)}`])).outputs).toEqual([`Stored: ${STORED}`]);
    const third = chain.round([later]);
    const current = idOf("CODE", "482193");
    expect(third.outputs).toEqual([`Is [CODE_${current}] still valid?`]);
    expect(restore.restoreText(`[CODE_${current}]`, new PrivacyCarried(third.filtered.written, context))).toBe("482193");
  });

  it("fails closed when two encoded texts give one id different values, and keeps nothing of the call", () => {
    const context = engine.newContext();
    filter.filterTexts(["Your verification code is 615028."], context);
    const before = context.snapshot;
    const other = new EncodedText(`Also [CODE_${STORED_ID}].`, [{ kind: "CODE", id: STORED_ID, value: "999999" }]);
    expect(() => filter.filterTexts([new EncodedText(STORED, VALUES), other], context)).toThrow(expect.objectContaining({ code: "idConflict" }));
    sameMap(context.snapshot, before);
    // An entry whose id the request's context already holds for another value fails the same way.
    const held = idOf("CODE", "615028");
    const clash = new EncodedText(`[CODE_${held}]`, [{ kind: "CODE", id: held, value: "111111" }]);
    expect(() => filter.filterTexts([clash], context)).toThrow(expect.objectContaining({ code: "idConflict" }));
  });

  it("carries an encoded whole text part through filterParts", () => {
    const context = engine.newContext();
    const result = filterParts(filter, [{ text: new EncodedText(STORED, VALUES) }, { text: "fresh" }], context);
    expect(result.parts[0].text).toBe(STORED);
    expect(result.filtered.written.map(placeholderText)).toEqual([`[CODE_${STORED_ID}]`]);
  });
});

describe("the encoded answer", () => {
  it("is the model form with the entries of the carried ids standing in it, each once", () => {
    const { result, carried } = sendAndAnswer(["Your verification code is 482193. Open https://example.com/reset?token=8f3k2j9dq7x now."]);
    const [code, link] = result.written;
    const answer = `Code ${placeholderText(code)} again ${placeholderText(code)}; link [LINK_${link.id}].`;
    restore.restoreText(answer, carried);
    const encoded = restore.encode(answer, carried);
    expect(encoded.text).toBe(answer);
    expect(encoded.values).toEqual([
      { kind: "CODE", id: code.id, value: "482193" },
      { kind: "LINK", id: link.id, value: "https://example.com/reset?token=8f3k2j9dq7x" },
    ]);
    expect(engine.decode(encoded.text, encoded.values)).toBe(restore.restoreText(answer, carried));
    // A carried id the answer does not write has no entry.
    expect(restore.encode("No values.", carried)).toEqual({ text: "No values.", values: [] });
  });

  it("keeps a literal as a TEXT id whose entry is the literal, through storage and back into a request", () => {
    const { result, carried } = sendAndAnswer([`Quote [CODE_${STORED_ID}] here.`]);
    const literal = result.written[0];
    const answer = `It said ${placeholderText(literal)}.`;
    const encoded = restore.encode(answer, carried);
    expect(encoded.values).toEqual([{ kind: config.literalKind, id: literal.id, value: `[CODE_${STORED_ID}]` }]);
    expect(engine.decode(encoded.text, encoded.values)).toBe(`It said [CODE_${STORED_ID}].`);
    // Read back from storage, its TEXT id is carried, and the answer restores the literal again.
    const again = sendAndAnswer([new EncodedText(encoded.text, encoded.values)]);
    expect(again.result.written).toEqual([literal]);
    expect(restore.restoreText(answer, again.carried)).toBe(`It said [CODE_${STORED_ID}].`);
    // A literal is never searched for, carried or fresh: the context holds no search form for it.
    expect(again.context.snapshot.bySpread.size).toBe(0);
  });

  it("drops a token cut at the end, as the restored answer does", () => {
    const { result, carried } = sendAndAnswer(["Your verification code is 482193."]);
    const cut = `Code ${placeholderText(result.written[0])} and ${placeholderText(result.written[0]).slice(0, 8)}`;
    expect(restore.encode(cut, carried).text).toBe(`Code ${placeholderText(result.written[0])} and `);
  });
});

describe("contexts", () => {
  it("never sends an encoded text's entries: a fresh context holds only what the call carried", () => {
    const context = new PrivacyFilterContext(config, TEST_KEY);
    filter.filterTexts([new EncodedText(`${STORED} [CODE_k2m9qw5r3t]`, [...VALUES, { kind: "CODE", id: "k2m9qw5r3t", value: "777777" }])], context);
    // Both ids stand in the text, so both are carried, each value also under the current key's id; an entry whose id
    // does not stand in the text never joins.
    expect(new Map(context.snapshot.ids)).toEqual(new Map([
      [idKey("CODE", STORED_ID), "482193"], [idKey("CODE", idOf("CODE", "482193")), "482193"],
      [idKey("CODE", "k2m9qw5r3t"), "777777"], [idKey("CODE", idOf("CODE", "777777")), "777777"],
    ]));
    const unused = new PrivacyFilterContext(config, TEST_KEY);
    filter.filterTexts([new EncodedText("No tokens.", VALUES)], unused);
    expect(unused.snapshot.ids.size).toBe(0);
  });
});

describe("a tool's stored argument", () => {
  it("takes the round context's entries for the ids standing in it, even ones the final answer never writes", () => {
    const context = engine.newContext();
    const { written } = filter.filterTexts(["Your verification code is 482193. Your verification code is 739104."], context);
    const [first] = written;
    const argument = `Remember ${placeholderText(first)} and [CODE_${first.id.toUpperCase()}] and [CODE_zz9zzzz9zz].`;
    expect(engine.contextValues([argument], context)).toEqual([{ kind: "CODE", id: first.id, value: "482193" }]);
    expect(engine.contextValues(["no ids"], context)).toEqual([]);
  });
});

describe("stored text in a tool's result", () => {
  /** The round's outputs filtered as one call, with `build(recorder)` making the outputs. */
  function round(build) {
    const recorder = new PrivacyToolRound(config);
    const context = engine.newContext();
    const parts = recorder.parts(build(recorder));
    const result = filterParts(filter, parts, context);
    return { result, carried: new PrivacyCarried(result.filtered.written, context) };
  }

  it("carries a recorded summary's own ids and keeps the mail fields beside it fresh", () => {
    const { result, carried } = round((recorder) => [JSON.stringify({
      subject: `Quoting [CODE_${STORED_ID}]`,
      summary: `Summary: ${recorder.encoded(STORED, VALUES)} (stored)`,
    })]);
    const json = result.parts[0].json;
    expect(json.summary).toBe(`Summary: ${STORED} (stored)`);
    const literal = result.filtered.written.find((p) => p.kind === config.literalKind);
    expect(json.subject).toBe(`Quoting ${placeholderText(literal)}`);
    expect(restore.restoreText(`[CODE_${STORED_ID}] / ${placeholderText(literal)}`, carried)).toBe(`482193 / [CODE_${STORED_ID}]`);
  });

  it("reads a token next to a recorded piece, outside its region, as a literal", () => {
    const { result } = round((recorder) => [`[CODE_${STORED_ID}]${recorder.encoded(STORED, VALUES)}`]);
    expect(result.filtered.written.map((p) => p.kind)).toEqual([config.literalKind, "CODE"]);
  });

  it("maps a recorded region through deletion: a fresh token right after it stays a literal", () => {
    // Deleted characters before the piece shift it left in the sent text by as many units as a token is long; a region
    // left in given units would then cover the fresh token after it.
    const token = `[CODE_${STORED_ID}]`;
    const deleted = "\u0001".repeat(token.length);
    const piece = `${"Stored summary, then "}${token}`;
    const { result } = round((recorder) => [`${deleted}${recorder.encoded(piece, VALUES)}${token}`]);
    expect(result.parts[0].text.startsWith(`Stored summary, then ${token}[TEXT_`)).toBe(true);
    expect(result.filtered.written.map((p) => p.kind)).toEqual(["CODE", config.literalKind]);
  });

  it("carries a recorded text that is a whole text output", () => {
    const { result } = round((recorder) => [recorder.encoded(STORED, VALUES)]);
    expect(result.parts[0].text).toBe(STORED);
    expect(result.filtered.written.map(placeholderText)).toEqual([`[CODE_${STORED_ID}]`]);
  });
});
