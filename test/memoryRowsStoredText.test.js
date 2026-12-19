/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A memory row is stored AI text: its hidden values stand as keyed ids, and the search helper returns the row's own
// entries (`privacyValues`) with it. memory_read writes each row, and memory_search each hit's excerpt, through the
// round's privacy recorder with those entries, so its ids are carried: the model reads the id, never the value, and the
// answer naming it decodes. A row with no entries (an older helper, or a row indexed before) goes as fresh text. The
// round runs as `executedToolRound` runs it, on the chat's privacy loop.

import { describe, expect, it, vi } from 'vitest';
import { TEST_KEY } from './helpers/privacyFilter.js';

const PAGE_STORAGE = vi.hoisted(() => {
  const storage = { onChanged: { addListener() {} }, local: { get: async defaults => ({ ...defaults }) } };
  globalThis.browser = { storage, runtime: { sendMessage: async () => null } };
  return storage;
});
vi.mock('../agent/modules/utils.js', async (importOriginal) => ({ ...(await importOriginal()), log: vi.fn() }));

const { singleLoop } = await import('../agent/modules/privacyLoop.js');
const { TEXT_READER } = await import('../agent/modules/privacyFilter/exchange.js');
const { keyedId } = await import('../agent/modules/privacyFilter/keyedId.js');
const { config } = await import('./helpers/privacyFilter.js');
const memoryRead = await import('../chat/tools/memory_read.js');
const memorySearch = await import('../chat/tools/memory_search.js');

const DAY_MS = 86_400_000;
// An id made under another key (another device's row): carried only because the row holds its entry.
const id = keyedId(TEST_KEY.map((byte) => byte ^ 0x5a), 'CODE', '482193', config.id);
const CODE = { kind: 'CODE', id, value: '482193' };

/** A helper holding `rows` that lists and reads them, each with what it holds. */
function helperWith(rows) {
  globalThis.browser = {
    storage: PAGE_STORAGE,
    runtime: {
      sendMessage: vi.fn(async (msg) => {
        // A query's hit carries its excerpt, the matched word marked, as the helper writes it.
        if (msg?.cmd === 'memorySearch') {
          return rows.map((r) => ({ ...r, rank: 0, snippet: msg.q ? r.content.replace(msg.q, `\u0001${msg.q}\u0002`) : null }));
        }
        if (msg?.cmd === 'memoryRead') return rows.filter((r) => Math.abs(r.dateMs - msg.timestampMs) <= msg.toleranceMs);
        if (msg?.cmd === 'readSources') return { results: rows.filter((r) => msg.memIds.includes(r.memId)).map((r) => ({ memId: r.memId, content: r.content })) };
        return null;
      }),
    },
  };
}

/** A memory tool's output as the model reads it, after one tool round of the chat's loop. */
async function readAsTheModel(timestamp, run = (scope) => memoryRead.run({ timestamp }, scope)) {
  const loop = await singleLoop(TEXT_READER);
  loop.prepare({ messages: [{ role: 'user', content: 'What did we talk about yesterday?' }] });
  const recorder = loop.recorder();
  const result = await run({ privacyRound: loop.roundScope(recorder) });
  const [output] = loop.round([typeof result === 'string' ? result : JSON.stringify(result)], recorder);
  return { result, output: typeof output === 'string' ? output : JSON.stringify(output) };
}

describe('memory_read of a stored row', () => {
  it('carries the row\'s own ids, and sends no value', async () => {
    const at = Date.now() - DAY_MS;
    helperWith([{ memId: 'turn:1', role: 'exchange', content: `[USER]: what was it?\n\n[AGENT]: Your code is [CODE_${id}].`, privacyValues: [CODE], dateMs: at }]);
    const { output } = await readAsTheModel(at);
    expect(output).toContain(`Your code is [CODE_${id}].`);
    expect(output).not.toContain('482193');
  });

  it('sends a row with no entries as fresh text: a value in it is hidden', async () => {
    const at = Date.now() - DAY_MS;
    helperWith([{ memId: 'turn:1', role: 'exchange', content: '[USER]: Your verification code is 482193.\n\n[AGENT]: noted', dateMs: at }]);
    const { output } = await readAsTheModel(at);
    expect(output).toContain('[USER]: Your verification code is [CODE_');
    expect(output).not.toContain('482193');
  });

  it('fails closed for a row with entries when the call has no recorder', async () => {
    const at = Date.now() - DAY_MS;
    helperWith([{ memId: 'turn:1', role: 'exchange', content: `[AGENT]: [CODE_${id}]`, privacyValues: [CODE], dateMs: at }]);
    const result = await memoryRead.run({ timestamp: at });
    expect(JSON.stringify(result)).not.toContain('482193');
    expect(result).toMatchObject({ error: expect.any(String) });
  });
});

describe('memory_search of a stored row', () => {
  it('carries the row\'s own ids in the excerpt, and sends no value', async () => {
    const at = Date.now() - DAY_MS;
    helperWith([{ memId: 'turn:1', role: 'exchange', content: `[USER]: what was it?\n\n[AGENT]: Your code is [CODE_${id}].`, privacyValues: [CODE], dateMs: at }]);
    const { output } = await readAsTheModel(at, (scope) => memorySearch.run({ query: 'code' }, scope));
    expect(output).toContain(`Your code is [CODE_${id}].`);
    expect(output).not.toContain('482193');
  });

  it('sends an id a row holds no entry for as a literal', async () => {
    const at = Date.now() - DAY_MS;
    helperWith([{ memId: 'turn:1', role: 'exchange', content: `[USER]: what was it?\n\n[AGENT]: Your code is [CODE_${id}].`, dateMs: at }]);
    // Another query: the tool keeps a query's hits for its later pages.
    const { output } = await readAsTheModel(at, (scope) => memorySearch.run({ query: 'was' }, scope));
    expect(output).not.toContain(`[CODE_${id}]`);
    expect(output).toMatch(/Your code is \[TEXT_[a-z0-9]+\]\./);
  });
});
