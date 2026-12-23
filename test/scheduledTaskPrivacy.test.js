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
vi.mock('../config/modules/webSearch.js', () => ({ getWebSearchEnabled: vi.fn(async () => false) }));
vi.mock('../agent/modules/byokStorage.js', () => ({ buildByokPayload: async () => null }));
vi.mock('../agent/modules/supabaseAuth.js', () => ({
  noTokenText: async (signInText) => signInText,
  getAccessToken: vi.fn(async () => 'access-token'),
  isAuthError: response => response.status === 401 || response.status === 403,
  handleAuthError: vi.fn(async () => true),
}));
vi.mock('../chat/modules/chatWindowUtils.js', () => ({ isChatWindowOpen: vi.fn(async () => false), openOrFocusChatWindow: vi.fn() }));
vi.mock('../agent/modules/taskScheduler.js', () => ({ getExecutionState: async () => ({}), consumeMissed: async () => {} }));
vi.mock('../agent/modules/promptGenerator.js', async () => { const { encoded } = await import('./helpers/storedFields.js'); return { getUserKBPrompt: vi.fn(async () => encoded('')) }; });
vi.mock('../agent/modules/reminderBuilder.js', () => ({ buildReminderList: vi.fn(async () => ({ reminders: [] })), remindersForRequest: vi.fn((reminders, translated) => translated) }));
vi.mock('../chat/tools/core.js', () => ({ executeToolsHeadless: vi.fn() }));
vi.mock('../chat/modules/idTranslator.js', () => ({ createIsolatedContext: () => ({ synthetic: 'ids' }), processLLMResponseLLMtoTB: text => text, processToolResultTBtoLLM: items => items }));

globalThis.browser = {
  storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) }, onChanged: { addListener: vi.fn() } },
  runtime: { getManifest: () => ({ version: '9.8.7' }) },
};

const { _testExports: llmTest } = await import('../agent/modules/llm.js');
const { FLAG_KEY, PRIVACY_REFUSED, bundledEngine } = await import('../agent/modules/privacyLoop.js');
const { executeToolsHeadless } = await import('../chat/tools/core.js');
const { _testExports } = await import('../agent/modules/proactiveCheckin.js');
const { _executeTask } = _testExports;
const { getUserKBPrompt } = await import('../agent/modules/promptGenerator.js');
const { buildReminderList, remindersForRequest } = await import('../agent/modules/reminderBuilder.js');
const { encoded } = await import('./helpers/storedFields.js');
const { getWebSearchEnabled } = await import('../config/modules/webSearch.js');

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
});

describe('a scheduled task run', () => {
  it('sends stored AI text (its instruction, the knowledge base, the reminders) with its own ids carried, never a value', async () => {
    const entry = (id, value) => ({ kind: 'CODE', id, value });
    const instruction = 'Text the code [CODE_a1b2c3d4e5] to the team.';
    getUserKBPrompt.mockResolvedValueOnce(encoded(`[Task] Schedule daily 09:00 [UTC], ${instruction}`, [entry('a1b2c3d4e5', '482193')]));
    const reminders = [{ content: 'Pay invoice [CODE_b2c3d4e5f6].', dueDate: null }];
    buildReminderList.mockResolvedValueOnce({ reminders });
    // The list as the reminders module gives a request: each text an encoded text with its own entries.
    remindersForRequest.mockImplementationOnce((list, translated) => translated.map(item => ({ ...item, content: encoded(item.content, [entry('b2c3d4e5f6', '771234')]) })));
    stubFetch(json({ assistant: 'Sent [CODE_a1b2c3d4e5]; [CODE_b2c3d4e5f6] is due.' }));

    const result = await _executeTask({ instruction, values: [entry('a1b2c3d4e5', '482193')], timezone: 'UTC' }, 'synthetic-stored');

    // Carried: the answer may name them, and it is stored with their entries (a placeholder never sent is refused).
    expect(result[PRIVACY_REFUSED]).toBeUndefined();
    expect((await bundledEngine()).decode(result.content, result.values)).toBe('Sent 482193; 771234 is due.');

    expect(remindersForRequest).toHaveBeenCalledWith(reminders, reminders);
    const [system, user] = bodies()[0].messages;
    expect(user.content).toContain('"Text the code [CODE_a1b2c3d4e5] to the team."');
    expect(JSON.stringify(system.user_kb_content)).toContain('[CODE_a1b2c3d4e5]');
    expect(JSON.stringify(system.user_reminders_json)).toContain('Pay invoice [CODE_b2c3d4e5f6].');
    expect(JSON.stringify(bodies())).not.toMatch(/482193|771234/);
  });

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
    // The result is kept as stored AI text: encoded, with the entries of its own ids beside it, and no value in the text.
    expect(result.sessionId).toBe('task:synthetic-task');
    expect(result.content).not.toMatch(/482193|771234/);
    expect(result.values.map(({ kind, value }) => [kind, value]).sort()).toEqual([['CODE', '482193'], ['CODE', '771234']]);
    expect((await bundledEngine()).decode(result.content, result.values)).toBe('Your code is 482193; the email said 771234.');
  });

  it('sends every request of a run with the settings it started with', async () => {
    getWebSearchEnabled.mockResolvedValueOnce(true);
    stubFetch(json({ tool_calls: [call('c1', 'date_to_day', {})] }), json({ assistant: 'It is Monday.' }));
    executeToolsHeadless.mockImplementationOnce(async calls => calls.map(c => ({ call_id: c.id, output: 'Monday' })));
    await _executeTask({ instruction: 'Say what day it is.', timezone: 'UTC' }, 'synthetic-settings');
    expect(bodies().map(body => body.web_search_enabled)).toEqual([true, true]);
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
