/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A number the assistant or the person was given for an item keeps naming that
// item for as long as the chat window is open (#681), also when the message
// that holds it leaves the kept chat while a request still carries its text.
// The next opening gives up the numbers no stored message holds, and none of
// them is given to another item (#688): the assistant's saved reasoning can
// still name it, and later requests carry that too.
//
// This runs the real start of the chat window (initAndGreetUser), the real
// send and answer (agentConverse, getAgentResponse), the real store with its
// limits, and Chat History's real Clear All, against one storage that keeps
// copies. The assistant is a stand-in: it finds new emails, then answers.

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { experimentFunctions } from './helpers/experimentFunctions.js';
import { storedTurnsRoute } from './support/storedTurnsRoute.js';

const idb = vi.hoisted(() => new Map());
vi.mock('../agent/modules/idbStorage.js', () => ({
  get: async keys => Object.fromEntries([keys].flat().filter(k => idb.has(k)).map(k => [k, structuredClone(idb.get(k))])),
  set: async values => { for (const [k, v] of Object.entries(values)) idb.set(k, structuredClone(v)); },
  remove: async keys => { for (const k of [keys].flat()) idb.delete(k); }, getAllKeys: async () => [...idb.keys()],
}));
vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn() }));
vi.mock('../agent/modules/inboxContext.js', () => ({ buildInboxContext: async () => '[]' }));
vi.mock('../agent/modules/promptGenerator.js', () => ({ getUserKBPrompt: async () => ({ text: '' }) }));
const reminders = vi.hoisted(() => ({ list: [] }));
vi.mock('../agent/modules/reminderBuilder.js', () => ({
  buildReminderList: async () => ({ reminders: reminders.list }), remindersForRequest: (_, translated) => translated,
  decodedReminders: async list => list, getRandomReminders: async () => ({ reminders: [] }), formatRemindersForDisplay: () => '',
}));
vi.mock('../agent/modules/knowledgebase.js', () => ({ periodicKbUpdate: async () => {} }));
vi.mock('../agent/modules/proactiveCheckin.js', () => ({ consumePendingProactiveMessage: async () => null }));
vi.mock('../chat/modules/helpers.js', () => ({ getUserName: async () => 'Reader', streamText: vi.fn(async () => {}) }));
vi.mock('../chat/modules/mentionAutocomplete.js', () => ({ updateEmailCacheForMentions: async () => {} }));
vi.mock('../chat/modules/converse.js', () => ({ awaitUserInput: vi.fn() }));
vi.mock('../chat/modules/markdown.js', () => ({ renderMarkdown: async s => s }));
vi.mock('../chat/chat.js', () => ({
  createNewAgentBubble: async () => {
    const row = document.createElement('div');
    const bubble = document.createElement('div');
    row.append(bubble);
    document.getElementById('chat-container').append(row);
    return bubble;
  },
}));

const copy = value => (value === undefined ? undefined : structuredClone(value));
const email = name => `made-up-account:Inbox:<${name}@example.com>`;
let data, queue;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const dom = new JSDOM('<div id="chat-container"></div>');
  globalThis.document = dom.window.document;
  globalThis.NodeFilter = dom.window.NodeFilter;
  globalThis.window = {};
  data = { chat_refs_migration_v1: 1, chat_turns_migration_v1: 1, chat_turns_migration_v2: 1, chat_turns_migration_v3: 1 };
  reminders.list = [];
  idb.clear();
  const pick = keys => {
    if (typeof keys === 'string') keys = [keys];
    if (Array.isArray(keys)) return Object.fromEntries(keys.filter(k => k in data).map(k => [k, copy(data[k])]));
    return Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, k in data ? copy(data[k]) : v]));
  };
  globalThis.browser = {
    storage: {
      onChanged: { addListener() {}, removeListener() {} },
      local: {
        get: vi.fn(async keys => pick(keys)),
        set: vi.fn(async values => { for (const [k, v] of Object.entries(values)) data[k] = copy(v); }),
        remove: vi.fn(async keys => { for (const k of [keys].flat()) delete data[k]; }),
      },
    },
    runtime: {
      getManifest: () => ({ version: 'synthetic' }),
      sendMessage: vi.fn(async msg => (msg?.command === 'chat-turns-change' ? storedTurnsRoute(queue)(msg) : { ok: true })),
    },
  };
});

afterEach(() => {
  vi.useRealTimers();
  delete globalThis.browser;
  delete globalThis.document;
  delete globalThis.NodeFilter;
  delete globalThis.window;
});

/** Open the chat window: its own copy of the modules, the real start, and a `send` whose requests are looked at.
 * `before` is the window that was open last; with `thinks`, each answer comes with reasoning about an email of its own. */
async function openWindow({ before, thinks = false } = {}) {
  vi.resetModules();
  queue = await import('../chat/modules/storedTurnsQueue.js');
  const store = await import('../chat/modules/persistentChatStore.js');
  const ids = await import('../chat/modules/idTranslator.js');
  const init = await import('../chat/modules/init.js');
  const { ctx } = await import('../chat/modules/context.js');
  await init.initAndGreetUser();
  const found = name => ids.processToolResultTBtoLLM([{ unique_id: email(name) }])[0].unique_id;
  const named = new Map(before?.named); // what each tag in the chat's texts was written about
  const wrong = [];
  const requests = [];
  let sent = before?.sent ?? 0;
  // `#7 [Email](12)`: message 7 names the email that has number 12.
  const about = (tag, length) => {
    const name = `named-${tag}`;
    const text = `#${tag} [Email](${found(name)}) `;
    named.set(tag, email(name));
    return text.padEnd(length, 'x');
  };
  const namedIn = messages => [...JSON.stringify(messages).matchAll(/#([a-z]+\d+) \[Email\]\((\d+)\)/g)].map(m => [m[1], Number(m[2])]);
  const check = held => {
    for (const [tag, number] of namedIn(held)) if (ids.toRealId(number) !== named.get(tag)) wrong.push({ sent, tag, names: ids.toRealId(number) });
  };
  let whileAnswering = async () => {};
  let answerLength = 0;
  const bubble = () => document.createElement('div');
  const { agentConverse } = experimentFunctions(resolve('chat/modules/converse.js'), ['agentConverse', 'getAgentResponse'], {
    window: {}, document, Date, AbortController, log() {}, awaitUserInput() {}, resetToolPaginationSessions() {}, formatTimestampForAgent: () => '',
    createNewAgentBubble: async () => bubble(), appendSystemBubble: bubble, streamText: async () => {}, updateConversationTokenUsage() {}, saveChatLog() {},
    __import: () => import('../chat/modules/markdown.js'),
  }, {
    './persistentChatStore.js': { ...store, indexTurnToFTS: async () => {} }, './idTranslator.js': ids, './context.js': { ctx }, './init.js': init,
    './providerFailure.js': await import('../chat/modules/providerFailure.js'),
    './chatConfig.js': { CHAT_SETTINGS: { llmEmptyResponseMaxRetries: 0, toolBubbleFadeMs: 0 } },
    './privacySettings.js': { getPrivacyOptOutAllAiEnabled: async () => false }, './storedSnapshot.js': { storedSnapshot: async text => text, withItemNumbers: async stored => stored.text },
    './toolCollapse.js': { isToolCollapseEnabled: () => false, finalizeToolGroup: async () => {} },
    '../../chatlink/modules/core.js': { isChatLinkMessage: () => false, relayStatusMessage: async () => {} },
    '../../agent/modules/privacyFilter/exchange.js': {}, '../../agent/modules/privacyLoop.js': { bundledSessionContext: async () => ({}), PrivacyLoopScope: { session: () => ({}) } },
    '../../agent/modules/promptGenerator.js': await import('../agent/modules/promptGenerator.js'),
    '../../agent/modules/reminderBuilder.js': await import('../agent/modules/reminderBuilder.js'),
    '../../agent/modules/llm.js': { sendChatLoop: () => ({}), sendChat: async messages => {
      await whileAnswering();
      for (let i = 0; i < 3; i++) found(`search-${sent}-${i}`);
      check(messages);
      requests.push(namedIn(messages).map(([tag]) => tag));
      const text = about(`answer${sent}`, answerLength);
      const thought = thinks ? { text: about(`thought${sent}`, 0), values: [] } : null;
      return { assistant: text, assistant_encoded: { text, values: [] }, ...(thought && { thinking: thought.text, thinking_encoded: thought }) };
    } },
  });
  const send = async (length, answered, during) => {
    vi.setSystemTime(Date.now() + 1000);
    sent += 1;
    answerLength = answered;
    whileAnswering = during ?? (async () => {});
    const text = about(`message${sent}`, length);
    await agentConverse(text);
    return text;
  };
  return { store, ids, init, ctx, send, found, about, wrong, requests, named, get sent() { return sent; } };
}

// Lengths as people write: many short, some long, the same row in every run.
function lengths(mean) {
  let seed = 7;
  return () => {
    seed = (seed * 16807) % 2147483647;
    return Math.max(30, Math.round(-mean * Math.log(1 - (seed - 1) / 2147483646)));
  };
}

const numbersOf = turns => [...new Set(turns.flatMap(t => t._refs ?? []))].sort((a, b) => a - b);

it.each([[60, 100], [60, 500], [60, 1000], [60, 2000], [200, 1000]])(
  'every message in a request names its own email through a long chat (messages of about %i characters, answers of about %i)',
  async (message, answered) => {
    const chat = await openWindow();
    const first = data.chat_turns.map(t => t._id);
    const [m, a] = [lengths(message), lengths(answered)];
    for (let i = 0; i < 70; i++) await chat.send(m(), a());

    expect(chat.requests).toHaveLength(70);
    // The chat did go over what is kept: its first messages are gone from the store.
    expect(data.chat_turns.map(t => t._id)).not.toEqual(expect.arrayContaining(first));
    expect(chat.wrong).toEqual([]);

    // The numbers only grow while the window is open; the next opening keeps the stored messages' only.
    const inWindow = chat.ctx.idTranslation.idMap.size;
    expect(inWindow).toBe(70 * 5);
    await chat.ids.persistIdMapImmediate();
    const next = await openWindow();
    await vi.advanceTimersByTimeAsync(1000);
    const kept = numbersOf(next.ctx.persistedTurns);
    expect(kept.length).toBeLessThan(inWindow);
    expect([...next.ctx.idTranslation.idMap.keys()].sort((x, y) => x - y)).toEqual(kept);
    expect(data.chat_id_map.entries.map(([n]) => n).sort((x, y) => x - y)).toEqual(kept);
  });

it('a scheduled task\'s result that pushes messages out during a request takes no number from them', async () => {
  const chat = await openWindow();
  for (let i = 0; i < 49; i++) await chat.send(40, 40);
  const oldest = data.chat_turns.length;
  expect(oldest).toBeGreaterThan(97);
  const result = i => [{ _id: `task-${i}`, _ts: Date.now(), _type: 'task_result', _chars: 6, role: 'assistant', content: 'Result', values: [] }];
  await chat.send(40, 40, async () => {
    for (let i = 0; i < 6; i++) await chat.init.insertTaskResultBubble('Result', result(i));
  });

  expect(chat.ctx.persistedTurns.map(t => t._id)).toContain('task-5');
  expect(chat.requests.at(-1)).toContain('message1');
  expect(chat.wrong).toEqual([]);
});

it('a session break in the open window: the earlier messages keep their numbers while requests carry them, and leave with them', async () => {
  const chat = await openWindow();
  for (let i = 0; i < 8; i++) await chat.send(200, 1000);
  vi.setSystemTime(Date.now() + 60 * 60 * 1000);
  await chat.init.checkAndInsertWelcomeBack();
  expect(data.chat_turns.at(-1)._type).toBe('session_break');
  const [m, a] = [lengths(200), lengths(1000)];
  for (let i = 0; i < 40; i++) await chat.send(m(), a());
  expect(chat.requests[8]).toContain('message1');
  expect(chat.wrong).toEqual([]);

  // Once the earlier session is in the knowledge base, no request carries it.
  await browser.storage.local.set({ kb_last_summarized_ts: Date.now() });
  await chat.send(40, 40);
  expect(chat.requests.at(-1)).not.toContain('message1');
  expect(chat.requests.at(-1)).toContain('message49');
  expect(chat.wrong).toEqual([]);
});

it('Clear All in Chat History with the window open: no later request carries a cleared message, and the next opening gives up its numbers', async () => {
  const chat = await openWindow();
  for (let i = 0; i < 4; i++) await chat.send(40, 40);
  await chat.store.changeTurns({ clear: true });
  await chat.send(40, 40);
  await chat.send(40, 40);

  expect(chat.requests.at(-1)).toEqual(['message5', 'answer5', 'message6']);
  expect(chat.wrong).toEqual([]);
  await chat.ids.persistIdMapImmediate();
  const next = await openWindow();
  expect([...next.ctx.idTranslation.idMap.values()].sort()).toEqual(['answer5', 'answer6', 'message5', 'message6'].map(t => email(`named-${t}`)));
});

// The start drops trailing greetings, and messages over the limits. One of
// them can name the same email as a reminder in the system prompt.
it.each([
  ['a trailing greeting', () => [
    { _id: 'u', _ts: 1, _type: 'normal', _chars: 5, role: 'user', content: 'chat_converse', user_message: 'Hello', _refs: [] },
    { _id: 'greeting', _ts: 2, _type: 'welcome_back', _chars: 5, role: 'assistant', content: 'See [Email](1)', values: [], _refs: [1] },
  ]],
  ['a message over the limits', () => [
    { _id: 'old', _ts: 1, _type: 'normal', _chars: 5, role: 'user', content: 'chat_converse', user_message: 'See [Email](1)', _refs: [1] },
    ...Array.from({ length: 100 }, (_, i) => ({ _id: `t${i}`, _ts: 2 + i, _type: 'normal', _chars: 5, role: 'user', content: 'chat_converse', user_message: 'Hello', _refs: [] })),
  ]],
])('the start gives up the numbers of %s before it hands out any', async (what, turns) => {
  data.chat_turns = turns();
  data.chat_id_map = { entries: [[1, email('reminded')], [2, email('unused')]], nextNumericId: 3, freeIds: [] };
  reminders.list = [{ unique_id: email('reminded'), content: 'Reply to it' }];
  const chat = await openWindow();

  expect(chat.ctx.persistedTurns.map(t => t._id)).not.toEqual(expect.arrayContaining([turns().find(t => t._refs.length)._id]));
  const [reminder] = chat.ctx.agentConverseMessages[0].user_reminders_json;
  for (let i = 0; i < 4; i++) chat.found(`new-${i}`);
  expect(chat.ids.toRealId(reminder.unique_id)).toBe(email('reminded'));
  // Nothing else is left over from before.
  expect([...chat.ctx.idTranslation.idMap.values()]).not.toContain(email('unused'));
});

it('a start that drops the only stored message, a reach-out nobody answered, welcomes the person back and gives up its number', async () => {
  data.chat_turns = [{ _id: 'reach-out', _ts: 1, _type: 'proactive', _chars: 5, role: 'assistant', content: 'See [Email](1)', values: [], _refs: [1] }];
  data.chat_id_map = { entries: [[1, email('reach-out')]], nextNumericId: 2, freeIds: [] };
  const chat = await openWindow();
  await vi.advanceTimersByTimeAsync(1000);

  expect(data.chat_turns.map(t => t._type)).toEqual(['session_break']);
  expect(chat.init.consumePendingNudge()?._type).toBe('welcome_back');
  expect(chat.ctx.idTranslation.idMap.size).toBe(0);
  expect(data.chat_id_map.entries).toEqual([]);
});

it.each([
  ['closed', chat => chat.ids.persistIdMapImmediate()],
  // Nothing runs at the end then: what counts is what each new number's own save stored.
  ['stopped, not closed', () => vi.advanceTimersByTimeAsync(1000)],
])('saved reasoning that is sent again after the next opening names no other email, the window before it %s', async (_, end) => {
  const chat = await openWindow({ thinks: true });
  for (let i = 0; i < 3; i++) await chat.send(40, 40);
  expect(chat.wrong).toEqual([]);
  await end(chat);
  const next = await openWindow({ before: chat, thinks: true });
  for (let i = 0; i < 3; i++) await next.send(40, 40);

  expect(next.requests.at(-1)).toEqual(expect.arrayContaining(['message1', 'thought1', 'thought3', 'thought4']));
  // The earlier reasoning's numbers name nothing now; everything else still names its own email.
  expect(next.wrong.filter(w => w.names !== null)).toEqual([]);
  expect([...new Set(next.wrong.map(w => w.tag))]).toEqual(['thought1', 'thought2', 'thought3']);
});

it('the first opening that counts the numbers of the stored messages keeps the lists that are there', async () => {
  delete data.chat_refs_migration_v1;
  data.chat_turns = [
    { _id: 'listed', _ts: 1, _type: 'normal', _chars: 5, role: 'user', content: 'chat_converse', user_message: 'Hello', _refs: [4] },
    { _id: 'unlisted', _ts: 2, _type: 'normal', _chars: 5, role: 'user', content: 'chat_converse', user_message: 'See [Email](5)' },
  ];
  data.chat_id_map = { entries: [4, 5, 6].map(n => [n, email(`item-${n}`)]), nextNumericId: 7 };
  const chat = await openWindow();

  expect(data.chat_refs_migration_v1).toBeDefined();
  expect(data.chat_turns.filter(t => ['listed', 'unlisted'].includes(t._id)).map(t => t._refs)).toEqual([[4], [5]]);
  expect([...chat.ctx.idTranslation.idMap.keys()]).toEqual([4, 5]);
});

it('a number an earlier version had set aside for the next item is not given again', async () => {
  data.chat_turns = [{ _id: 'u', _ts: 1, _type: 'normal', _chars: 5, role: 'user', content: 'chat_converse', user_message: 'See [Email](4)', _refs: [4] }];
  // 6 and 7 went at an earlier opening: only the stored counter tells that they were given.
  data.chat_id_map = { entries: [[4, email('kept')], [5, email('unnamed')]], nextNumericId: 8, freeIds: [1, 3, 2] };
  const chat = await openWindow();

  expect([1, 2, 3, 4].map(i => chat.found(`new-${i}`))).toEqual([8, 9, 10, 11]);
  expect(chat.ids.toRealId(4)).toBe(email('kept'));
});
