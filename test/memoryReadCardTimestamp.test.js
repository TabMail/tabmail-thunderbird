/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A listed memory timestamp that passes as a card number (13 digits passing the Luhn check, about one in ten) reaches
// the model as a card placeholder. The model copies the placeholder into its memory_read call, which gets it back
// restored, as the timestamp's digits in text; memory_read reads that conversation. Both tool rounds go through the
// chat's privacy loop as `executedToolRound` runs them: the call prepared (its arguments restored), the tool run on the
// round's scope, and the outputs filtered.

import { describe, expect, it, vi } from 'vitest';

// The modules read `browser` as they load; each test gives its own helper.
const PAGE_STORAGE = vi.hoisted(() => {
  const storage = { onChanged: { addListener() {} }, local: { get: async defaults => ({ ...defaults }) } };
  globalThis.browser = { storage, runtime: { sendMessage: async () => null } };
  return storage;
});
vi.mock('../agent/modules/utils.js', async (importOriginal) => ({ ...(await importOriginal()), log: vi.fn() }));

const { singleLoop } = await import('../agent/modules/privacyLoop.js');
const { TEXT_READER } = await import('../agent/modules/privacyFilter/exchange.js');
const memorySearch = await import('../chat/tools/memory_search.js');
const memoryRead = await import('../chat/tools/memory_read.js');

const TOOLS = { memory_search: memorySearch.run, memory_read: memoryRead.run };
const DAY_MS = 86_400_000;
// memory_read's default tolerance.
const TEN_MINUTES_MS = 600_000;

/** Whether the digits pass the Luhn check, as a card number's do. */
function passesLuhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let digit = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

/** A helper holding `entries` that lists them newest first and reads a window around a timestamp. */
function helperWith(entries) {
  globalThis.browser = {
    storage: PAGE_STORAGE,
    runtime: {
      sendMessage: vi.fn(async (msg) => {
        if (msg?.cmd === 'memorySearch') return entries.map((e) => ({ ...e, snippet: null, rank: 0 }));
        if (msg?.cmd === 'memoryRead') return entries.filter((e) => Math.abs(e.dateMs - msg.timestampMs) <= msg.toleranceMs);
        // No sources: a listing's excerpts are withheld, its timestamps still shown.
        return null;
      }),
    },
  };
}

/** One tool round of `loop` for `call`, as `executedToolRound` runs it: the output as the model reads it, and the
 * arguments the tool ran with. */
async function toolRound(loop, call) {
  const recorder = loop.recorder();
  const prepared = loop.preparedCall(call);
  expect(prepared.refused).toBeUndefined();
  const args = JSON.parse(prepared.call.function.arguments);
  const result = await TOOLS[call.function.name](args, { privacyRound: loop.roundScope(recorder) });
  const [output] = loop.round([typeof result === 'string' ? result : JSON.stringify(result)], recorder);
  return { output, args };
}

describe('memory_read and a listed timestamp hidden as a card number', () => {
  it('reads the conversation whose listed timestamp the filter hid, through the call restored', async () => {
    let at = Date.now() - DAY_MS;
    while (!passesLuhn(String(at))) at -= 1;
    helperWith([{ memId: 'masked:1', sessionId: 'persistent_chat', role: 'exchange', content: '[USER]: the harbour plan\n\n[AGENT]: noted', dateMs: at }]);

    const loop = await singleLoop(TEXT_READER);
    loop.prepare({ messages: [{ role: 'user', content: 'What did we talk about yesterday?' }] });

    const listing = await toolRound(loop, { id: 'c1', function: { name: 'memory_search', arguments: JSON.stringify({ query: '' }) } });
    expect(listing.output).not.toContain(String(at));
    const placeholder = /\[timestamp: (\[CARD_[^\]\s]+\])\]/.exec(listing.output)?.[1];
    expect(placeholder).toBeDefined();

    const read = await toolRound(loop, { id: 'c2', function: { name: 'memory_read', arguments: JSON.stringify({ timestamp: placeholder }) } });
    expect(read.args).toEqual({ timestamp: String(at) });
    const listed = browser.runtime.sendMessage.mock.calls.map(([msg]) => msg).filter((msg) => msg.cmd === 'memorySearch');
    expect(listed.at(-1)).toMatchObject({ from: at - TEN_MINUTES_MS, to: at + TEN_MINUTES_MS });
    expect(read.output).toContain('[USER]: the harbour plan');
  });

  it('reads a timestamp given as its digits in text as it reads the number', async () => {
    const at = Date.now() - DAY_MS;
    helperWith([{ memId: 'masked:1', sessionId: 'persistent_chat', role: 'exchange', content: '[USER]: near\n\n[AGENT]: ok', dateMs: at }]);
    const asked = () => browser.runtime.sendMessage.mock.calls.map(([msg]) => msg);
    const asText = await memoryRead.run({ timestamp: String(at) });
    const askedForText = asked();
    browser.runtime.sendMessage.mockClear();
    expect(asText).toContain('[USER]: near');
    expect(asText).toBe(await memoryRead.run({ timestamp: at }));
    // The same window, around that moment: the listing is bounded by the timestamp read as the number.
    expect(askedForText).toEqual(asked());
    expect(askedForText.find((msg) => msg.cmd === 'memorySearch')).toMatchObject({ from: at - TEN_MINUTES_MS, to: at + TEN_MINUTES_MS });
  });

  it.each([[{}], [{ timestamp: 0 }], [{ timestamp: '0' }], [{ timestamp: '' }], [{ timestamp: 'soon' }], [{ timestamp: '12.5' }], [{ timestamp: '-5' }], [{ timestamp: Number.NaN }]])(
    'refuses a missing or unreadable timestamp (%o)',
    async (args) => {
      helperWith([]);
      expect(await memoryRead.run(args)).toEqual({ error: 'Invalid or missing timestamp. Use a timestamp value from memory_search results.' });
    },
  );
});
