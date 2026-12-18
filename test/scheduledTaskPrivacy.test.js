/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A scheduled task's run is one privacy chain: its rounds go through the real `sendChat` with the request bodies read
// off a fetch mock. Round one's texts are filtered once and sent the same on every later round; the model's tool-call
// answer and the filtered tool outputs go back as they were written; each call runs with its arguments restored and the
// round's scope; the final answer comes back restored. A privacy stop ends the run with the stop, and nothing is sent
// after it.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../agent/modules/config.js', async importOriginal => ({ ...(await importOriginal()), getBackendUrl: async () => 'https://backend.example.com' }));
vi.mock('../agent/modules/utils.js', async importOriginal => ({ ...(await importOriginal()), log: vi.fn() }));
vi.mock('../agent/modules/thinkBuffer.js', () => ({ setThink: vi.fn() }));
vi.mock('../chat/modules/privacySettings.js', async importOriginal => ({ ...(await importOriginal()), assertAiBackendAllowed: vi.fn() }));
vi.mock('../config/modules/webSearch.js', () => ({ getWebSearchEnabled: async () => false }));
vi.mock('../agent/modules/byokStorage.js', () => ({ buildByokPayload: async () => null }));
vi.mock('../agent/modules/supabaseAuth.js', () => ({
  getAccessToken: vi.fn(async () => 'access-token'),
  isAuthError: response => response.status === 401 || response.status === 403,
  handleAuthError: vi.fn(async () => true),
}));
vi.mock('../chat/modules/chatWindowUtils.js', () => ({ isChatWindowOpen: vi.fn(async () => false), openOrFocusChatWindow: vi.fn() }));
vi.mock('../agent/modules/taskScheduler.js', () => ({ getExecutionState: async () => ({}), consumeMissed: async () => {} }));
vi.mock('../agent/modules/promptGenerator.js', () => ({ getUserKBPrompt: async () => '' }));
const reminderList = vi.hoisted(() => ({ value: { reminders: [], hidden: [] } }));
vi.mock('../agent/modules/reminderBuilder.js', () => ({
  buildReminderList: async () => reminderList.value,
  formatRemindersForSystem: reminders => JSON.stringify(reminders.map(r => ({ content: r.content, type: r.type }))),
}));
vi.mock('../chat/tools/core.js', () => ({ executeToolsHeadless: vi.fn() }));
vi.mock('../chat/modules/idTranslator.js', () => ({ createIsolatedContext: () => ({ synthetic: 'ids' }), processLLMResponseLLMtoTB: text => text }));

globalThis.browser = {
  storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) }, onChanged: { addListener: vi.fn() } },
  runtime: { getManifest: () => ({ version: '9.8.7' }) },
};

const { _testExports: llmTest } = await import('../agent/modules/llm.js');
const { FLAG_KEY, PRIVACY_REFUSED, bundledEngine } = await import('../agent/modules/privacyLoop.js');
const { executeToolsHeadless } = await import('../chat/tools/core.js');
const { _testExports } = await import('../agent/modules/proactiveCheckin.js');
const { _executeTask } = _testExports;

const CODE = /\[CODE_[a-z0-9]+\]/g;
const task = { instruction: 'Remind me that my verification code is 482193.', timezone: 'UTC' };
const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
let fetchMock;
const bodies = () => fetchMock.mock.calls.map(([, options]) => JSON.parse(options.body));
/** Each placeholder request `n` carried, in order. */
const codesOf = n => JSON.stringify(bodies()[n].messages).match(CODE);

function stubFetch(...responses) {
  fetchMock = vi.fn(async () => {
    const next = responses.shift();
    if (!next) throw new Error('unexpected request');
    return typeof next === 'function' ? next() : next;
  });
  vi.stubGlobal('fetch', fetchMock);
}

beforeEach(() => {
  vi.clearAllMocks();
  llmTest.resetForbiddenBackoff();
  reminderList.value = { reminders: [], hidden: [] };
});

describe('a scheduled task run', () => {
  it('is one chain: round one sent the same each round, its records handed back as written, the answer restored', async () => {
    stubFetch(
      async () => json({ assistant: `Searching for ${codesOf(0)[0]}.`, tool_calls: [call('c1', 'email_search', { query: `code ${codesOf(0)[0]}` })] }),
      async () => json({ tool_calls: [call('c2', 'email_read', { unique_id: 1 })] }),
      async () => json({ assistant: `Your code is ${codesOf(0)[0]}; the email said ${codesOf(1).at(-1)}.` }),
    );
    executeToolsHeadless
      .mockImplementationOnce(async calls => calls.map(c => ({ call_id: c.id, output: 'Found: your new verification code is 771234.' })))
      .mockImplementationOnce(async calls => calls.map(c => ({ call_id: c.id, output: '{"subject":"Plan"}' })));

    const result = await _executeTask(task, 'synthetic-task');

    const sent = bodies();
    expect(sent).toHaveLength(3);
    expect(JSON.stringify(sent)).not.toMatch(/482193|771234/);
    // Round one's messages go out as they were first filtered, and each later round's records as they were sent.
    expect(sent[1].messages.slice(0, 2)).toEqual(sent[0].messages);
    expect(sent[2].messages.slice(0, 4)).toEqual(sent[1].messages);
    const [code] = codesOf(0);
    expect(sent[1].messages[2]).toEqual({ role: 'assistant', content: '', tool_calls: [call('c1', 'email_search', { query: `code ${code}` })] });
    expect(sent[1].messages[3]).toMatchObject({ role: 'tool', tool_call_id: 'c1' });
    expect(sent[1].messages[3].content).toMatch(CODE);
    // Each call runs with its arguments restored, the run's ID context and the round's scope.
    const [[calls1, , ids1, round1], [, , ids2, round2]] = executeToolsHeadless.mock.calls;
    expect(JSON.parse(calls1[0].function.arguments)).toEqual({ query: 'code 482193' });
    expect(ids1).toEqual({ synthetic: 'ids' });
    expect(ids2).toBe(ids1);
    expect(round1.recorder).toBeDefined();
    expect(round2.recorder).not.toBe(round1.recorder);
    expect(round2.context).toBe(round1.context);
    // The chain records each text it sent once: round two's scope adds round one's filtered output, and the records
    // handed back are not counted again as new text.
    expect(round2.sent).toEqual([...round1.sent, sent[1].messages[3].content]);
    expect(result).toEqual({
      content: 'Your code is 482193; the email said 771234.',
      masked: 'Your code is [CODE]; the email said [CODE].',
      sessionId: 'task:synthetic-task',
    });
  });

  it('flags every request of a run, even one whose texts hold no value, and refuses a placeholder it never sent', async () => {
    stubFetch(
      json({ tool_calls: [call('c1', 'date_to_day', {})] }),
      json({ assistant: 'Your code is [CODE_zz9zz].' }),
    );
    executeToolsHeadless.mockImplementationOnce(async calls => calls.map(c => ({ call_id: c.id, output: 'Monday' })));
    const result = await _executeTask({ instruction: 'Say what day it is.', timezone: 'UTC' }, 'synthetic-plain');
    expect(bodies().map(body => body[FLAG_KEY])).toEqual([true, true]);
    expect(JSON.stringify(bodies())).not.toMatch(CODE);
    expect(result[PRIVACY_REFUSED]).toBe(true);
  });

  it("seeds the hidden values of the summaries its reminders come from, and restores them in the answer", async () => {
    reminderList.value = {
      reminders: [{ content: 'Bring the card for gym locker 739104', type: 'reminder' }, { content: 'Call back', type: 'reminder' }],
      hidden: [{ kind: 'CODE', value: '739104' }],
    };
    stubFetch(() => json({ assistant: `Your locker is ${JSON.stringify(bodies()[0].messages).match(CODE)?.[0] ?? 'unknown'}.` }));
    const result = await _executeTask({ instruction: 'Say which locker is mine.', timezone: 'UTC' }, 'synthetic-locker');
    const sent = JSON.stringify(bodies()[0].messages);
    expect(sent).not.toContain('739104');
    expect(sent).toMatch(CODE);
    expect(sent).toContain('Call back');
    expect(JSON.stringify(result)).toContain('Your locker is 739104.');
  });

  it('starts each run on a fresh context of its own', async () => {
    const run = async () => {
      stubFetch(json({ tool_calls: [call('c1', 'date_to_day', {})] }), json({ assistant: 'done' }));
      executeToolsHeadless.mockImplementationOnce(async calls => calls.map(c => ({ call_id: c.id, output: 'Monday' })));
      await _executeTask(task, 'synthetic-task');
      return executeToolsHeadless.mock.calls.at(-1)[3].context;
    };
    expect(await run()).not.toBe(await run());
  });

  it('ends with the privacy stop, sending nothing, when the privacy config cannot be read', async () => {
    stubFetch();
    bundledEngine.mockRejectedValueOnce(Object.assign(new Error('broken config'), { code: 'invalidConfig' }));
    const result = await _executeTask(task, 'synthetic-task');
    expect(result[PRIVACY_REFUSED]).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('ends with the privacy stop, and sends no later round, when a round cannot be filtered', async () => {
    stubFetch(json({ tool_calls: [call('c1', 'web_read', { url: 'https://example.com/a' })] }));
    // The tool cut a text and dropped the handle it was given: the round's filter refuses it.
    executeToolsHeadless.mockImplementationOnce(async (calls, _usage, _ids, round) => {
      round.recorder.cut('Intro. Your verification code is 771234 and more.', 30);
      return calls.map(c => ({ call_id: c.id, output: 'Intro.' }));
    });
    const result = await _executeTask(task, 'synthetic-task');
    expect(result[PRIVACY_REFUSED]).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('ends with the privacy stop when the answer names a placeholder the run never sent', async () => {
    stubFetch(json({ assistant: 'Your code is [CODE_zz9zz].' }));
    const result = await _executeTask(task, 'synthetic-task');
    expect(result[PRIVACY_REFUSED]).toBe(true);
  });

  it('passes on an executor failure that is not the privacy filter, for the caller to count', async () => {
    stubFetch(json({ tool_calls: [call('c1', 'date_to_day', {})] }));
    executeToolsHeadless.mockRejectedValueOnce(Object.assign(new Error('Synthetic quota'), { status: 402 }));
    await expect(_executeTask(task, 'synthetic-task')).rejects.toMatchObject({ status: 402 });
  });
});
