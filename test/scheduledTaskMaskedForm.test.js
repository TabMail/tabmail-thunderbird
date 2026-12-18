/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A scheduled task's answer is restored by the run's own filter context, then stored in the chat as a task result. Every
// chat request is a later context: one that never saw the run's texts, so a value the run knew only from its cue (a code
// the answer gives bare) is one the chat's filter cannot see. The stored result goes to it in its masked form, each
// value its bare kind, whether the run just finished or its result came from the cache (another device's run). The run
// goes through the real `sendChat` with the request bodies read off a fetch mock; the history is built by the real
// `turnsToLLMMessages` and sent through a fresh session's loop, as the chat sends it.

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
vi.mock('../agent/modules/reminderBuilder.js', () => ({ buildReminderList: async () => ({ reminders: [] }), formatRemindersForSystem: () => '[]' }));
vi.mock('../chat/tools/core.js', () => ({ executeToolsHeadless: vi.fn() }));
vi.mock('../chat/modules/idTranslator.js', () => ({ createIsolatedContext: () => ({ synthetic: 'ids' }), processLLMResponseLLMtoTB: vi.fn(text => text) }));
vi.mock('../chat/modules/markdown.js', () => ({ renderMarkdown: async text => `<p>${text}</p>` }));
let stored;
vi.mock('../chat/modules/persistentChatStore.js', async importOriginal => ({
  ...(await importOriginal()),
  loadTurns: async () => structuredClone(stored),
  generateTurnId: () => `t${stored.length}-${Math.random()}`,
  requireTaken: reply => reply,
}));
vi.mock('../agent/modules/promptStore.js', () => ({ withPromptStore: vi.fn() }));
vi.mock('../chat/modules/storedTurnsQueue.js', () => ({ enqueueTurnsChange: async ({ append }) => { stored.push(...append); return { taken: true }; } }));

globalThis.browser = {
  storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) }, onChanged: { addListener: vi.fn() } },
  runtime: { getManifest: () => ({ version: '9.8.7' }), sendMessage: vi.fn(async () => {}) },
  notifications: { create: vi.fn(async () => {}) },
};

const { _testExports: llmTest } = await import('../agent/modules/llm.js');
const { PrivacyLoopScope, PrivacySessionContext, PrivacyToolLoop, bundledEngine } = await import('../agent/modules/privacyLoop.js');
const { TEXT_READER } = await import('../agent/modules/privacyFilter/exchange.js');
const { turnsToLLMMessages } = await import('../chat/modules/persistentChatStore.js');
const { setCachedResult, getCachedResult } = await import('../agent/modules/taskExecutionCache.js');
const { withPromptStore } = await import('../agent/modules/promptStore.js');
const { processLLMResponseLLMtoTB } = await import('../chat/modules/idTranslator.js');
const { _executeTask, _deliverTaskResult } = (await import('../agent/modules/proactiveCheckin.js'))._testExports;

const CODE = /\[CODE_[a-z0-9]+\]/;
const VALUE = '482193';
// The cue is in the task's own instruction, a text of the run that the chat never holds.
const task = { instruction: `Remind me that my verification code is ${VALUE}.`, timezone: 'UTC', scheduleDays: 'Mondays', scheduleTime: '09:00' };
const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

/** The run's model answers with just the code its request carried, with no cue beside it. */
function stubRunAnswer() {
  vi.stubGlobal('fetch', vi.fn(async (url, options) => json({ assistant: options.body.match(CODE)[0] })));
}

/** What a later chat request sends: the stored history as the chat builds it (no turn of the chat's own context), then
 * the user's new question, through a fresh session's loop. */
async function chatRequestBody() {
  const loop = new PrivacyToolLoop(TEXT_READER, PrivacyLoopScope.session(new PrivacySessionContext(await bundledEngine())));
  const history = await turnsToLLMMessages(stored);
  return { history, body: JSON.stringify(loop.prepare({ messages: [...history, { role: 'user', content: 'Thanks. Anything else?' }] }).messages) };
}

beforeEach(() => {
  vi.clearAllMocks();
  processLLMResponseLLMtoTB.mockImplementation(text => text);
  browser.storage.local.get.mockImplementation(async () => ({}));
  llmTest.resetForbiddenBackoff();
  stored = [];
});

describe('a scheduled task result in the chat history', () => {
  it('has its references translated for the chat in its masked form as in its shown one', async () => {
    processLLMResponseLLMtoTB.mockImplementation(text => text.replace('[Email](1)', '[Email](durable-ref)'));
    vi.stubGlobal('fetch', vi.fn(async (url, options) => json({ assistant: `[Email](1) has ${options.body.match(CODE)[0]}` })));
    const result = await _executeTask(task, 'synthetic-task');
    expect(result.content).toBe(`[Email](durable-ref) has ${VALUE}`);
    expect(result.masked).toBe('[Email](durable-ref) has [CODE]');
  });

  it('is shown with its real value and goes to a later chat request with the value as its bare kind', async () => {
    stubRunAnswer();
    const result = await _executeTask(task, 'synthetic-task');
    expect(result.content).toBe(VALUE);

    await _deliverTaskResult(task, 'synthetic-task', result.content, result.sessionId, result.masked);
    const shown = stored.find(t => t._type === 'task_result');
    expect(shown.content).toBe(`**Scheduled Task** _(Mondays at 09:00)_\n\n${VALUE}`);
    expect(shown._rendered).toContain(VALUE);

    const { history, body } = await chatRequestBody();
    // The chat's context never saw the cue: the result goes masked, so the code does not go at all.
    expect(body).not.toContain(VALUE);
    expect(history.find(m => m.content.startsWith('**Scheduled Task**')).content).toBe('**Scheduled Task** _(Mondays at 09:00)_\n\n[CODE]');
  });

  it('goes masked when its result comes from the cache: the masked form is cached beside the result', async () => {
    stubRunAnswer();
    const result = await _executeTask(task, 'synthetic-task');
    // The cache as the prompt store holds it: written through a hold, read back from storage.
    const saved = {};
    withPromptStore.mockImplementation(async change => change({
      field: async () => ({ value: saved.task_execution_cache }),
      saveField: async (_name, value) => { saved.task_execution_cache = value; },
    }));
    browser.storage.local.get.mockImplementation(async () => ({ task_execution_cache: saved.task_execution_cache ?? {} }));
    const today = new Date().toISOString().slice(0, 10);
    await setCachedResult('synthetic-task', today, result.content, result.sessionId, result.masked);

    const cached = await getCachedResult('synthetic-task', today);
    expect(cached.content).toBe(VALUE);
    await _deliverTaskResult(task, 'synthetic-task', cached.content, cached.sessionId, cached.masked);
    const { history, body } = await chatRequestBody();
    expect(body).not.toContain(VALUE);
    expect(history.find(m => m.content.startsWith('**Scheduled Task**')).content).toBe('**Scheduled Task** _(Mondays at 09:00)_\n\n[CODE]');
  });

  it('is never sent to a chat request when an earlier version cached it (no masked form): a note goes in its place', async () => {
    // The cache entry as an earlier version wrote it: the answer as shown, with no `masked` key.
    const saved = { task_execution_cache: {} };
    const today = new Date().toISOString().slice(0, 10);
    saved.task_execution_cache[`synthetic-task_${today}`] = { content: `Your code is ${VALUE}.`, sessionId: 'task:synthetic-task', ts: new Date().toISOString() };
    browser.storage.local.get.mockImplementation(async () => ({ task_execution_cache: saved.task_execution_cache }));
    const cached = await getCachedResult('synthetic-task', today);
    expect(cached.content).toBe(`Your code is ${VALUE}.`);
    expect(cached.masked).toBeUndefined();
    await _deliverTaskResult(task, 'synthetic-task', cached.content, cached.sessionId, cached.masked);
    expect(stored.find(t => t._type === 'task_result')).not.toHaveProperty('_masked');
    const { history, body } = await chatRequestBody();
    expect(body).not.toContain(VALUE);
    expect(history.find(m => m.role === 'assistant' && m.content !== 'Scheduled task executed in the background').content).toBe('(an earlier message, not available)');
  });

  it('goes as it is when the answer carried no value: no masked copy is kept', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ assistant: 'Nothing new today.' })));
    const result = await _executeTask({ ...task, instruction: 'Check for new newsletters.' }, 'synthetic-task');
    // A task run is always flagged, so its answer always has a masked form; with no value in it, it is the answer, and
    // the answer is sent as it is.
    expect(result).toEqual({ content: 'Nothing new today.', sessionId: 'task:synthetic-task', masked: null });
    await _deliverTaskResult(task, 'synthetic-task', result.content, result.sessionId, result.masked);
    const { history } = await chatRequestBody();
    expect(history.find(m => m.content.startsWith('**Scheduled Task**')).content).toBe('**Scheduled Task** _(Mondays at 09:00)_\n\nNothing new today.');
  });
});
