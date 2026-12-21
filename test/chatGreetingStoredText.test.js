/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The chat's greeting and nudge turns (the first greeting, welcome back, a reach-out) list reminders, which are stored
// AI text: each reminder's stored text holds its hidden values as keyed ids, with the entries of those ids. Such a turn
// is stored in that form, with the entries (its content, its `values` and its display snapshot), and is shown decoded:
// the bubble, the window's messages and the ChatLink relay get the values.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { parse } from 'acorn';
import { JSDOM } from 'jsdom';
import { storedTurnsRoute } from './support/storedTurnsRoute.js';

const h = vi.hoisted(() => ({ reminders: [], entries: new WeakMap(), pending: null }));

vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn() }));
vi.mock('../agent/modules/idbStorage.js', () => ({
  get: vi.fn(async () => ({})), set: vi.fn(async () => {}), remove: vi.fn(async () => {}), getAllKeys: vi.fn(async () => []),
}));
vi.mock('../agent/modules/inboxContext.js', () => ({ buildInboxContext: async () => '[]' }));
vi.mock('../agent/modules/promptGenerator.js', () => ({ getUserKBPrompt: async () => '' }));
// Entries by object, as reminderBuilder.js keeps them.
vi.mock('../agent/modules/reminderBuilder.js', () => ({
  buildReminderList: async () => ({ reminders: h.reminders }),
  getRandomReminders: async () => ({ reminders: h.reminders }),
  formatRemindersForDisplay: (reminders) => reminders.map((r) => `- ${r.content}`).join('\n'),
  reminderValues: (r) => h.entries.get(r) ?? [],
  remindersForRequest: (reminders, translated) => translated,
}));
vi.mock('../agent/modules/knowledgebase.js', () => ({ periodicKbUpdate: async () => {} }));
vi.mock('../agent/modules/proactiveCheckin.js', () => ({ consumePendingProactiveMessage: async () => h.pending }));
vi.mock('../chat/modules/helpers.js', () => ({ getUserName: async () => 'Reader', streamText: vi.fn(async () => {}) }));
vi.mock('../chat/modules/mentionAutocomplete.js', () => ({ updateEmailCacheForMentions: async () => {} }));
vi.mock('../chat/modules/converse.js', () => ({ awaitUserInput: vi.fn() }));
vi.mock('../chat/modules/markdown.js', () => ({ renderMarkdown: async (s) => `<p>${s}</p>`, sanitizeUrl: (u) => u }));
vi.mock('../chatlink/modules/core.js', () => ({ relayProactiveMessage: vi.fn(async () => false) }));
vi.mock('../chat/chat.js', () => ({
  createNewAgentBubble: async () => {
    const row = document.createElement('div');
    row.className = 'message-row';
    const bubble = document.createElement('div');
    row.append(bubble);
    document.getElementById('chat-container').append(row);
    return bubble;
  },
}));

const CODE = { kind: 'CODE', id: 'a1b2c3d4e5', value: '482193' };
const copy = (value) => (value === undefined ? undefined : structuredClone(value));
let data;

function reminder(content, entries) {
  const r = { source: 'kb', content, dueDate: null };
  h.entries.set(r, entries);
  return r;
}

beforeEach(() => {
  vi.resetModules();
  const dom = new JSDOM('<div id="chat-container"></div>');
  globalThis.document = dom.window.document;
  globalThis.NodeFilter = dom.window.NodeFilter;
  globalThis.window = {};
  h.reminders = [reminder('Call about order [CODE_a1b2c3d4e5]', [CODE])];
  h.pending = null;
  data = { chat_refs_migration_v1: 1, chat_turns_migration_v1: 1, chat_turns_migration_v2: 1 };
  const pick = (keys) => {
    if (typeof keys === 'string') keys = [keys];
    if (Array.isArray(keys)) return Object.fromEntries(keys.filter((k) => k in data).map((k) => [k, copy(data[k])]));
    return Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, k in data ? copy(data[k]) : v]));
  };
  globalThis.browser = {
    storage: {
      onChanged: { addListener: () => {}, removeListener: () => {} },
      local: {
        get: vi.fn(async (keys) => pick(keys)),
        set: vi.fn(async (values) => { for (const [k, v] of Object.entries(values)) data[k] = copy(v); }),
        remove: vi.fn(async (keys) => { for (const k of [keys].flat()) delete data[k]; }),
      },
    },
    runtime: {
      sendMessage: vi.fn(async (msg) => {
        const queue = await import('../chat/modules/storedTurnsQueue.js');
        return storedTurnsRoute(queue)(msg);
      }),
    },
  };
});

afterEach(() => {
  delete globalThis.browser;
  delete globalThis.document;
  delete globalThis.NodeFilter;
  delete globalThis.window;
});

/** The turn's stored form holds the id and the entries, never the value; what the user sees holds the value. */
async function expectStoredAndShown(turn) {
  expect(turn.content).toContain('[CODE_a1b2c3d4e5]');
  expect(turn.content).not.toContain('482193');
  expect(turn.values).toEqual([CODE]);
  expect(turn._rendered).toContain('[CODE_a1b2c3d4e5]');
  expect(turn._rendered).not.toContain('482193');
  const { streamText } = await import('../chat/modules/helpers.js');
  const shown = streamText.mock.calls.at(-1)[1];
  expect(shown).toContain('Call about order 482193');
  const { ctx } = await import('../chat/modules/context.js');
  expect(ctx.agentConverseMessages.at(-1).content).toBe(shown);
}

const turn = (id, role = 'user') => ({ _id: id, _ts: Date.now() - 60_000, _type: 'normal', _chars: 1, role, content: `${id} text` });

// A greeting or nudge with no hidden value still stores its (empty) entries: an answer stored with no `values` is left
// out of the model's context (sendableTurn).
describe('a greeting or nudge with nothing hidden', () => {
  it('the first greeting stores empty entries, so it stays in the context', async () => {
    h.reminders = [];
    const { initAndGreetUser } = await import('../chat/modules/init.js');
    const { sendableTurn } = await import('../chat/modules/persistentChatStore.js');
    await initAndGreetUser();
    const greetings = data.chat_turns.filter((t) => t._type === 'greeting');
    expect(greetings).toHaveLength(1);
    expect(greetings[0].values).toEqual([]);
    expect(sendableTurn(greetings[0])).toBe(true);
  });

  it('a welcome back stores empty entries, so it stays in the context', async () => {
    h.reminders = [];
    data.chat_turns = [turn('u1'), turn('a1', 'assistant')];
    const { initAndGreetUser, consumePendingNudge } = await import('../chat/modules/init.js');
    const { sendableTurn } = await import('../chat/modules/persistentChatStore.js');
    await initAndGreetUser();
    const nudge = consumePendingNudge();
    expect(nudge._type).toBe('welcome_back');
    expect(nudge.values).toEqual([]);
    expect(sendableTurn(nudge)).toBe(true);
  });
});

describe('a greeting or nudge that lists reminders', () => {
  it('the first greeting is stored with the ids and its entries, and shown decoded', async () => {
    const { initAndGreetUser } = await import('../chat/modules/init.js');
    await initAndGreetUser();
    const greeting = data.chat_turns.find((t) => t._type === 'greeting');
    await expectStoredAndShown(greeting);
  });

  it('a welcome back is kept with the ids and its entries, and shown decoded', async () => {
    data.chat_turns = [turn('u1'), turn('a1', 'assistant')];
    const { initAndGreetUser, consumePendingNudge } = await import('../chat/modules/init.js');
    await initAndGreetUser();
    const nudge = consumePendingNudge();
    expect(nudge._type).toBe('welcome_back');
    await expectStoredAndShown(nudge);
  });

  it('a reach-out waiting for the window is kept with the ids and its entries, shown and relayed decoded', async () => {
    data.chat_turns = [turn('u1'), turn('a1', 'assistant')];
    h.pending = { message: 'Hey Reader, you have a reminder coming up soon:\n\n**Today**: Call about order [CODE_a1b2c3d4e5]', values: [CODE], idMapEntries: [] };
    const { initAndGreetUser, consumePendingNudge } = await import('../chat/modules/init.js');
    await initAndGreetUser();
    const nudge = consumePendingNudge();
    expect(nudge._type).toBe('proactive');
    await expectStoredAndShown(nudge);
    const { relayProactiveMessage } = await import('../chatlink/modules/core.js');
    expect(relayProactiveMessage).toHaveBeenCalledWith(expect.stringContaining('Call about order 482193'));
  });

  it('a reach-out arriving in the open window is kept with the ids and its entries, and shown decoded', async () => {
    data.chat_turns = [turn('u1'), turn('a1', 'assistant')];
    h.reminders = [];
    const { initAndGreetUser, insertProactiveNudge, consumePendingNudge } = await import('../chat/modules/init.js');
    await initAndGreetUser();
    consumePendingNudge();
    await insertProactiveNudge('Hey Reader:\n\n- Call about order [CODE_a1b2c3d4e5]', [CODE]);
    await expectStoredAndShown(consumePendingNudge());
  });

  it('the open window hands a reach-out\'s entries to the nudge with its text', async () => {
    // The real live-message consumer in chat/chat.js.
    const source = readFileSync(new URL('../chat/chat.js', import.meta.url), 'utf8');
    let handler;
    const visit = (node) => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'VariableDeclarator' && node.id.name === 'onProactiveCheckinMessage') handler = node.init;
      for (const value of Object.values(node)) if (value && typeof value === 'object') (Array.isArray(value) ? value.forEach(visit) : visit(value));
    };
    visit(parse(source, { ecmaVersion: 'latest', sourceType: 'module' }));
    const insertProactiveNudge = vi.fn(async () => {});
    const receive = vm.runInNewContext(`(${source.slice(handler.start, handler.end)})`, { insertProactiveNudge, log() {} });
    receive({ command: 'proactive-checkin-message', message: 'Call about order [CODE_a1b2c3d4e5]', values: [CODE], idMapEntries: [] });
    await vi.waitFor(() => expect(insertProactiveNudge).toHaveBeenCalledWith('Call about order [CODE_a1b2c3d4e5]', [CODE]));
  });
});
