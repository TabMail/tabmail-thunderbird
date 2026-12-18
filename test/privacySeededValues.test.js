/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A value an earlier request hid, stored beside the text its answer was stored as, is hidden again by a later request
// that sends that text in another context: through a tool loop's rounds, a single exchange and a cut. A seed never fails
// a request. Follows iOS TabMailTests/PrivacyFilter/PrivacySeededValuesTests.swift.

import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  globalThis.browser = { storage: { onChanged: { addListener() {} }, local: { get: async (defaults) => ({ ...defaults }) } } };
});

const { bundledEngine, singleLoop } = await import("../agent/modules/privacyLoop.js");
const { PrivacyExchange, TEXT_READER } = await import("../agent/modules/privacyFilter/exchange.js");
const { PrivacyFilterChain } = await import("../agent/modules/privacyFilter/chain.js");
const { PrivacyFilterContext } = await import("../agent/modules/privacyFilter/context.js");
const { decodedHiddenList, encodedHiddenList } = await import("../agent/modules/privacyFilter/hiddenValue.js");
const { filterParts } = await import("../agent/modules/privacyFilter/parts.js");
const { placeholderText } = await import("../agent/modules/privacyFilter/placeholder.js");
const { PrivacyToolRound } = await import("../agent/modules/privacyFilter/toolRound.js");

const CODE = Object.freeze({ kind: "CODE", value: "482193" });

const request = (knowledgeBase) => ({
  messages: [{ role: "user", content: "chat_converse", user_message: "What is in my inbox?", user_kb_content: knowledgeBase }],
});

describe("values stored beside an AI answer, seeded into a later request", () => {
  // Round one sends the knowledge base with a value the user typed there, with no cue, so it goes as typed. Round two's
  // tool returns a stored summary whose list holds that value and another one. The turn goes on: the seed the chain
  // already sent is dropped, so the frozen-prefix check has nothing to fail, and the other seed is hidden in the tool
  // output and restored in the answer.
  it("drops a seed the chain already sent and the turn goes on", async () => {
    const loop = await singleLoop(TEXT_READER);
    loop.prepare(request("- Gym locker 739104\n- Prefers mornings"));
    const recorder = loop.recorder();
    recorder.seed([{ kind: "CODE", value: "739104" }, CODE]);
    const outputs = loop.round(["Summary: put 739104 in the locker, then sign in with 482193."], recorder);

    expect(outputs).toHaveLength(1);
    expect(outputs[0]).not.toContain("482193");
    const placeholder = loop.carried.placeholders.find((candidate) => candidate.kind === "CODE");
    expect(placeholder).toBeDefined();
    expect(outputs[0]).toContain(placeholderText(placeholder));
    expect(loop.flagged).toBe(true);
    const answer = loop.scope.engine.restore.restoreText(`Sign in with ${placeholderText(placeholder)}.`, loop.carried);
    expect(answer).toBe("Sign in with 482193.");
    expect(() => loop.check()).not.toThrow();
  });

  // A first round seeds what its request holds: the knowledge base's stored values are hidden with no cue.
  it("hides a first round's seeds", async () => {
    const loop = await singleLoop(TEXT_READER, { seeded: [CODE] });
    const sent = loop.prepare(request("- Door code at the office 482193"));
    expect(typeof sent.messages[0].user_kb_content).toBe("string");
    expect(sent.messages[0].user_kb_content).not.toContain("482193");
    expect(loop.flagged).toBe(true);
  });

  // A call that does not return normally takes its seeds with it, as it takes its pieces.
  it("drops a dropped call's seeds", async () => {
    const recorder = new PrivacyToolRound((await bundledEngine()).config);
    recorder.seed([CODE]);
    const before = recorder.registrationCount;
    recorder.seed([{ kind: "CODE", value: "739104" }]);
    recorder.dropFrom(before);
    expect(recorder.seeded).toEqual([CODE]);
  });

  // An empty list records nothing and draws no index.
  it("records nothing for an empty list", async () => {
    const recorder = new PrivacyToolRound((await bundledEngine()).config);
    recorder.seed([]);
    expect(recorder.registrationCount).toBe(0);
    expect(recorder.seeded).toEqual([]);
  });

  // A single exchange (a summary, a rule update) seeds its request, restores the answer, and lists what the stored answer
  // still holds.
  it("seeds a single exchange's request and lists what it stores", async () => {
    const exchange = new PrivacyExchange(TEXT_READER, await bundledEngine(), [], [CODE]);
    const { texts, sent } = exchange.filter(["Earlier summary: use 482193 to sign in."]);
    expect(texts[0]).not.toContain("482193");
    expect(sent.flagged).toBe(true);
    const placeholder = sent.carried.placeholders[0];
    const answer = exchange.restoreText(`Sign in with ${placeholderText(placeholder)} today.`, sent);
    expect(answer).toBe("Sign in with 482193 today.");
    expect(exchange.hiddenValues([answer], sent)).toEqual([CODE]);
    expect(exchange.hiddenValues(["Nothing to sign in with."], sent)).toEqual([]);
  });

  // A cut never splits a seeded value: the kept text ends before it.
  it("never splits a seed with a cut", async () => {
    const { config, filter } = await bundledEngine();
    const result = filterParts(filter, [{ pieces: [{ cut: "Use 482193 now", limit: 7, keepingEnd: false }] }],
      new PrivacyFilterContext(config), { seeded: [CODE] });
    expect(result.filtered.texts.every((text) => !text.includes("482"))).toBe(true);
  });

  // A malformed list stored beside a text is read as no list, and the request is sent.
  it("sends a request whose stored list is malformed as with no list", async () => {
    const exchange = new PrivacyExchange(TEXT_READER, await bundledEngine(), [], decodedHiddenList("[{\"kind\":\"CODE\"}"));
    const { texts, sent } = exchange.filter(["Hello there."]);
    expect(texts).toEqual(["Hello there."]);
    expect(sent.flagged).toBe(false);
  });

  // A list sorts by kind before value, and the same value under two kinds is two entries.
  it("sorts a list by kind before value and keeps one value under two kinds", () => {
    const encoded = encodedHiddenList([
      { kind: "PASSWORD", value: "a1234567" }, { kind: "CODE", value: "z9876543" }, { kind: "PASSWORD", value: "z9876543" },
    ]);
    expect(encoded).toBe('[{"kind":"CODE","value":"z9876543"},{"kind":"PASSWORD","value":"a1234567"},'
      + '{"kind":"PASSWORD","value":"z9876543"}]');
  });

  // A null entry in a stored list is left out like any other entry that is not an object.
  it("leaves a null entry out of a stored list", () => {
    expect(decodedHiddenList('[null,{"kind":"CODE","value":"739104"}]')).toEqual([{ kind: "CODE", value: "739104" }]);
  });

  // Each kind's shortest value is seeded, a card number one digit shorter than a card is not, and only a code is
  // judged a year; a request whose link seed is only a scheme goes out.
  it("seeds each kind down to its minimum and judges only a code as a year", async () => {
    const { config, filter } = await bundledEngine();
    const hides = (value, kind, text) => {
      const result = filter.filterTexts([text], new PrivacyFilterContext(config), { seeded: [{ kind, value }] });
      return !result.texts[0].includes(value) && result.written.some((placeholder) => placeholder.kind === kind);
    };
    expect(hides("4821", "CODE", "Locker 4821 is free.")).toBe(true);
    expect(hides("b2c3d4", "PASSWORD", "Use b2c3d4 at the desk.")).toBe(true);
    expect(hides("1234567890123", "CARD", "Number 1234567890123 on file.")).toBe(true);
    expect(hides("123456789012", "CARD", "Number 123456789012 on file.")).toBe(false);
    expect(hides("555-2026", "PHONE", "Call 555-2026 later.")).toBe(true);
    const link = filter.filterTexts(["Open https:// now."], new PrivacyFilterContext(config),
      { seeded: [{ kind: "LINK", value: "https://" }] });
    expect(link.texts).toHaveLength(1);
  });

  // A round whose text sits beside a cut hides a seed standing in the text, in the call's final filter.
  it("hides a seed in a text beside a cut", async () => {
    const { config, filter } = await bundledEngine();
    const body = "An ordinary email body that goes on for a while and is cut well before its end. ".repeat(4);
    const result = filterParts(filter, [{ pieces: [{ text: "Summary: use 482193. " }, { cut: body, limit: 40, keepingEnd: false }] }],
      new PrivacyFilterContext(config), { seeded: [CODE] });
    expect(result.filtered.texts.every((text) => !text.includes("482193"))).toBe(true);
    expect(result.filtered.written.some((placeholder) => placeholder.kind === "CODE")).toBe(true);
  });

  // A seed the chain already sent inside a kept link, percent-encoded so only the link's decoded reading holds it, is
  // dropped, so the round passes.
  it("drops a seed the chain already sent inside a link", async () => {
    const { config, filter } = await bundledEngine();
    const chain = new PrivacyFilterChain(filter, new PrivacyFilterContext(config), [{ text: "See https://example.com/page?ref=%3482193" }]);
    expect(() => chain.round(["Use 482193 at the desk."], { seeded: [CODE] })).not.toThrow();
  });
});
