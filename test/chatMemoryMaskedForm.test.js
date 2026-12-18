/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Chat memory (memory_search, memory_read) gives earlier chat answers to a later request as tool output. That request's
// filter context did not restore them, so a value the answer's own context knew only from its cue (a code the answer
// gives bare) is one it cannot see. The answer is indexed in its masked form, each value its bare kind ([CODE]), so
// neither tool sends the value. The answer is restored by a real session loop, indexed by the real `indexTurnToFTS` and
// `indexChatTurn` into a helper stub that holds the rows, and read back by the real tools through a fresh loop's round.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const PAGE_STORAGE = vi.hoisted(() => {
  const storage = { onChanged: { addListener() {} }, local: { get: async defaults => ({ ...defaults }) } };
  globalThis.browser = { storage, runtime: { sendMessage: async () => null } };
  return storage;
});
vi.mock('../agent/modules/utils.js', async importOriginal => ({ ...(await importOriginal()), log: vi.fn() }));
vi.mock('../chat/modules/helpers.js', async importOriginal => ({
  ...(await importOriginal()),
  renderToPlainText: async text => text,
  extractPlainTextFromHtml: html => html.replace(/<[^>]+>/g, ''),
}));

const { PrivacyLoopScope, PrivacySessionContext, PrivacyToolLoop, bundledEngine, singleLoop } = await import('../agent/modules/privacyLoop.js');
const { TEXT_READER } = await import('../agent/modules/privacyFilter/exchange.js');
const { indexTurnToFTS } = await import('../chat/modules/persistentChatStore.js');
const memorySearch = await import('../chat/tools/memory_search.js');
const memoryRead = await import('../chat/tools/memory_read.js');

const TOOLS = { memory_search: memorySearch.run, memory_read: memoryRead.run };
const CODE = /\[CODE_[a-z0-9]+\]/;
const VALUE = '482193';
// What the answer's turn read: the code with its cue, in a mail that memory never holds.
const MAIL = `Your verification code is ${VALUE}.`;
const QUESTION = 'In the email from example.com, what is the number I need? Answer with just the value.';
const AT = Date.now() - 86_400_000;

let rows;

/** The helper: holds the rows memory indexes, lists them, reads a window and gives each turn's whole content. */
function helper() {
  rows = [];
  globalThis.browser = {
    storage: PAGE_STORAGE,
    runtime: {
      sendMessage: vi.fn(async msg => {
        if (msg?.cmd === 'memoryIndexBatch') { rows.push(...msg.rows); return { ok: true }; }
        if (msg?.cmd === 'memorySearch') return rows.map(r => ({ ...r, snippet: null, rank: 0 }));
        if (msg?.cmd === 'memoryRead') return rows.filter(r => Math.abs(r.dateMs - msg.timestampMs) <= msg.toleranceMs);
        if (msg?.cmd === 'readSources') return { results: msg.memIds.map(memId => ({ memId, content: rows.find(r => r.memId === memId)?.content ?? '' })) };
        return null;
      }),
    },
  };
}

/** The answer as converse.js stores it: restored by the session loop that sent the mail, with its masked form. */
async function storedAnswer() {
  const loop = new PrivacyToolLoop(TEXT_READER, PrivacyLoopScope.session(new PrivacySessionContext(await bundledEngine())));
  const sent = JSON.stringify(loop.prepare({ messages: [{ role: 'user', content: QUESTION }, { role: 'user', content: MAIL }] }).messages);
  const out = loop.restored({ assistant: sent.match(CODE)[0] });
  expect(out.assistant).toBe(VALUE);
  return { role: 'assistant', _id: 'a1', _ts: AT, content: out.assistant, _masked: out.assistant_masked, _rendered: `<p>${out.assistant}</p>` };
}

/** One tool round of a fresh chat loop, as `executedToolRound` runs it: the output as the model reads it. */
async function toolRound(loop, call) {
  const recorder = loop.recorder();
  const prepared = loop.preparedCall(call);
  const result = await TOOLS[call.function.name](JSON.parse(prepared.call.function.arguments), { privacyRound: loop.roundScope(recorder) });
  return loop.round([typeof result === 'string' ? result : JSON.stringify(result)], recorder)[0];
}

beforeEach(() => helper());

describe('a chat answer in memory', () => {
  it('is indexed in its masked form, the value as its bare kind', async () => {
    await indexTurnToFTS({ role: 'user', content: QUESTION, _masked: null }, await storedAnswer());
    expect(rows).toHaveLength(1);
    expect(rows[0].content).toBe(`[USER]: ${QUESTION}\n\n[AGENT]: [CODE]`);
  });

  it('goes to a later request through memory_search and memory_read without the value', async () => {
    await indexTurnToFTS({ role: 'user', content: QUESTION, _masked: null }, await storedAnswer());
    const loop = await singleLoop(TEXT_READER);
    loop.prepare({ messages: [{ role: 'user', content: 'What was that number from yesterday?' }] });

    const listing = await toolRound(loop, { id: 'c1', function: { name: 'memory_search', arguments: JSON.stringify({ query: 'number' }) } });
    expect(listing).not.toContain(VALUE);
    expect(listing).toContain('[CODE]');
    const read = await toolRound(loop, { id: 'c2', function: { name: 'memory_read', arguments: JSON.stringify({ timestamp: AT }) } });
    expect(read).not.toContain(VALUE);
    expect(read).toContain('[AGENT]: [CODE]');
  });

  it('indexes the user message in its masked form too: its session hid the bare value on the mail\'s cue', async () => {
    const asked = { role: 'user', content: 'chat_converse', user_message: `Is ${VALUE} still valid?`, _masked: 'Is [CODE] still valid?' };
    await indexTurnToFTS(asked, { role: 'assistant', _id: 'a3', _ts: AT, content: 'Yes.', _masked: null });
    const loop = await singleLoop(TEXT_READER);
    loop.prepare({ messages: [{ role: 'user', content: 'What did I ask yesterday?' }] });
    const read = await toolRound(loop, { id: 'c3', function: { name: 'memory_read', arguments: JSON.stringify({ timestamp: AT }) } });
    expect(read).not.toContain(VALUE);
    expect(rows[0].content).toBe('[USER]: Is [CODE] still valid?\n\n[AGENT]: Yes.');
  });

  it('is indexed as it is shown when it carried no value (`_masked: null`: an answer with no value, a nudge)', async () => {
    await indexTurnToFTS({ role: 'user', content: 'Hello', _masked: null }, { role: 'assistant', _id: 'a2', _ts: AT, content: 'Hi **there**', _rendered: '<p>Hi <b>there</b></p>', _masked: null });
    expect(rows[0].content).toBe('[USER]: Hello\n\n[AGENT]: Hi there');
    expect(rows[0].memId).toBe('masked:a2');
  });

  it('leaves out a turn stored before masked forms, and never sends a row indexed before them', async () => {
    // A turn stored by an earlier version (no `_masked`) is not indexed.
    await indexTurnToFTS({ role: 'user', content: 'chat_converse', user_message: QUESTION }, { role: 'assistant', _id: 'a4', _ts: AT, content: VALUE });
    expect(rows).toHaveLength(0);
    // A row an earlier version indexed, its answer as shown, beside one indexed from masked forms.
    rows.push(
      { memId: 'turn:a5', role: 'session', content: `[USER]: ${QUESTION}\n\n[AGENT]: ${VALUE}`, sessionId: 'persistent_chat', turnIndex: 0, dateMs: AT },
      { memId: 'masked:a6', role: 'session', content: '[USER]: Hello\n\n[AGENT]: Hi there', sessionId: 'persistent_chat', turnIndex: 0, dateMs: AT + 1 },
    );
    const loop = await singleLoop(TEXT_READER);
    loop.prepare({ messages: [{ role: 'user', content: 'What was that number from yesterday?' }] });
    const listing = await toolRound(loop, { id: 'c4', function: { name: 'memory_search', arguments: JSON.stringify({}) } });
    expect(listing).not.toContain(VALUE);
    expect(listing).not.toContain(QUESTION);
    expect(listing).toContain('(an earlier message, not available)');
    expect(listing).toContain('Hi there');
    const read = await toolRound(loop, { id: 'c5', function: { name: 'memory_read', arguments: JSON.stringify({ timestamp: AT }) } });
    expect(read).not.toContain(VALUE);
    expect(read).not.toContain(QUESTION);
    expect(read).toContain('(an earlier message, not available)');
    expect(read).toContain('[AGENT]: Hi there');
  });
});
