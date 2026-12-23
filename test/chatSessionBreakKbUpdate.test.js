/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// When a chat session ends (the window is opened again, or it was idle past
// the threshold) its turns go to the knowledge base refinement. Storing the
// new session's break lets the store trim the session that ended, so the
// refinement gets the turns as they were before it, and its cursor lives in
// the window's own metadata, so the window's next save keeps it.
//
// This runs the real window start, idle check, stored turns' writer and
// refinement against one storage that, as Thunderbird's does, keeps copies;
// only the backend call and the prompt store are stand-ins.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { storedTurnsRoute } from './support/storedTurnsRoute.js';

const logged = [];
vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn(line => { logged.push(line); }), saveChatLog: () => {} }));
vi.mock('../agent/modules/idbStorage.js', () => ({
  get: vi.fn(async () => ({})), set: vi.fn(async () => {}), remove: vi.fn(async () => {}), getAllKeys: vi.fn(async () => []),
}));
vi.mock('../agent/modules/inboxContext.js', () => ({ buildInboxContext: async () => '[]' }));
vi.mock('../agent/modules/promptGenerator.js', () => ({ getUserKBPrompt: async () => '' }));
vi.mock('../agent/modules/reminderBuilder.js', () => ({
  buildReminderList: async () => ({ reminders: [] }), getRandomReminders: async () => ({ reminders: [] }), formatRemindersForDisplay: () => '',
}));
vi.mock('../agent/modules/proactiveCheckin.js', () => ({ consumePendingProactiveMessage: async () => null }));
vi.mock('../agent/modules/promptStore.js', () => ({
  readBeforeAI: async () => ({ content: '', values: [] }),
  writeAfterRead: async () => backend.write(),
}));
vi.mock('../agent/modules/llm.js', () => ({ sendChat: async ([request]) => backend.ask(request) }));
vi.mock('../agent/modules/kbReminderGenerator.js', () => ({ generateKBReminders: async () => {} }));
vi.mock('../fts/memoryIndexer.js', () => ({ indexChatTurn: async () => {} }));
vi.mock('../chat/modules/helpers.js', () => ({
  getUserName: async () => 'Reader', streamText: vi.fn(async () => {}), formatTimestampForAgent: () => 'now', renderToPlainText: async s => s,
}));
vi.mock('../chat/modules/mentionAutocomplete.js', () => ({ updateEmailCacheForMentions: async () => {} }));
vi.mock('../chat/modules/converse.js', () => ({ awaitUserInput: vi.fn() }));
vi.mock('../chat/modules/markdown.js', () => ({ renderMarkdown: async s => s }));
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

const HOUR_MS = 3600e3;
const REFINED = { refined_kb: '- Fact', refined_kb_encoded: { text: '- Fact', values: [] } };
const copy = value => (value === undefined ? undefined : structuredClone(value));
const backend = {};
let data;
let asked; // the ids of the turns each refinement request carried

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const dom = new JSDOM('<div id="chat-container"></div>');
  globalThis.document = dom.window.document;
  globalThis.NodeFilter = dom.window.NodeFilter;
  globalThis.window = {};
  logged.length = 0;
  asked = [];
  backend.write = async () => ({ outcome: 'saved' });
  backend.ask = async request => {
    asked.push(String(request.chat_history.text ?? request.chat_history).match(/\b[ua]\d+\b/g) ?? []);
    return REFINED;
  };
  data = {
    chat_refs_migration_v1: 1, chat_turns_migration_v1: 1, chat_turns_migration_v2: 1, chat_turns_migration_v3: 1,
    chat_turns: [{ _id: 'break-0', _ts: Date.now(), _type: 'session_break', _chars: 0, role: 'assistant', content: 'New session' }],
    chat_meta: { lastActivityTs: Date.now(), lastKbUpdateTs: 0, kbCursorId: null },
  };
  const pick = keys => {
    if (typeof keys === 'string') keys = [keys];
    if (Array.isArray(keys)) return Object.fromEntries(keys.filter(k => k in data).map(k => [k, copy(data[k])]));
    return Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, k in data ? copy(data[k]) : v]));
  };
  globalThis.browser = {
    storage: {
      onChanged: { addListener: () => {}, removeListener: () => {} },
      local: {
        get: vi.fn(async keys => pick(keys)),
        set: vi.fn(async values => { for (const [k, v] of Object.entries(values)) data[k] = copy(v); }),
        remove: vi.fn(async keys => { for (const k of [keys].flat()) delete data[k]; }),
      },
    },
    runtime: {
      sendMessage: vi.fn(async msg => {
        if (msg.command !== 'chat-turns-change') return undefined;
        const queue = await import('../chat/modules/storedTurnsQueue.js');
        return storedTurnsRoute(queue)(msg);
      }),
    },
  };
});

afterEach(() => {
  vi.useRealTimers();
  for (const name of ['browser', 'document', 'NodeFilter', 'window']) delete globalThis[name];
});

const numbered = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => [`u${from + i}`, `a${from + i}`]).flat();
const storedNumbered = () => data.chat_turns.map(t => t._id).filter(id => /^[ua]\d+$/.test(id));

/** The user and the agent exchange turns from..to, `chars` characters per exchange, as converse.js stores them: in the
 * window's copy and the store, and the window's metadata saved at each message of the user's. */
async function chat(from, to, chars) {
  const store = await import('../chat/modules/persistentChatStore.js');
  const { ctx } = await import('../chat/modules/context.js');
  for (let i = from; i <= to; i++) {
    const turn = (id, role, size) => ({ _id: id, _ts: Date.now(), _type: 'normal', _chars: size, role, content: id, values: [] });
    await store.appendTurn(turn(`u${i}`, 'user', chars * 0.1), ctx.persistedTurns);
    ctx.chatMeta.lastActivityTs = Date.now();
    store.saveMeta(ctx.chatMeta);
    await store.appendTurn(turn(`a${i}`, 'assistant', chars * 0.9), ctx.persistedTurns);
  }
}

/** Lets a refinement the session's end started run as far as it can. */
async function settle() {
  for (let i = 0; i < 30; i++) {
    await vi.advanceTimersByTimeAsync(10);
    await vi.dynamicImportSettled();
  }
}

/** Opens the chat window: a new page, so every module is fresh. */
async function openWindow() {
  vi.resetModules();
  document.getElementById('chat-container').replaceChildren();
  const { initAndGreetUser } = await import('../chat/modules/init.js');
  await initAndGreetUser();
}

const ENDS = {
  'the window is closed and opened again': async () => {
    vi.setSystemTime(Date.now() + HOUR_MS);
    await openWindow();
  },
  'the open window is idle past the threshold': async () => {
    vi.setSystemTime(Date.now() + HOUR_MS);
    const { checkAndInsertWelcomeBack } = await import('../chat/modules/init.js');
    await checkAndInsertWelcomeBack();
  },
};

describe.each(Object.keys(ENDS))('a session that ends because %s', end => {
  // The last two sizes are over the store's limits (characters, then turns), so the break trims their first turns.
  it.each([[5, 500, false], [20, 1250, false], [20, 2000, true], [60, 200, true]])(
    'has all its turns refined: %i exchanges of %i characters', async (exchanges, chars, trimmed) => {
      await openWindow();
      await settle();
      await chat(1, exchanges, chars);
      expect(storedNumbered()).toEqual(numbered(1, exchanges));

      await ENDS[end]();
      await settle();

      expect(storedNumbered().length < exchanges * 2).toBe(trimmed);
      // A request after the first repeats the last exchanges of the one before it (the chunks overlap).
      expect([...new Set(asked.flat())]).toEqual(numbered(1, exchanges));
      expect(data.chat_meta.kbCursorId).toBe(`a${exchanges}`);
      expect(data.kb_last_summarized_ts).toEqual(expect.any(Number));
    });

  it('is refined once: the next session\'s refinement starts after it', async () => {
    await openWindow();
    await settle();
    await chat(1, 5, 2000);
    await ENDS[end]();
    await settle();
    asked = [];

    await chat(6, 25, 2000);
    expect(data.chat_meta.kbCursorId).toBe('a5');
    await ENDS[end]();
    await settle();

    expect([...new Set(asked.flat())]).toEqual(numbered(6, 25));
    expect(data.chat_meta.kbCursorId).toBe('a25');
  });

  it('does not wait for its refinement', async () => {
    await openWindow();
    await settle();
    await chat(1, 5, 500);
    const waiting = vi.fn(() => new Promise(() => {}));
    backend.ask = waiting;

    await ENDS[end]();

    expect(data.chat_turns.filter(t => t._type === 'session_break')).toHaveLength(2);
    await settle();
    expect(waiting).toHaveBeenCalledOnce();
  });
});

it('a refinement stopped after its first request goes on from there in the next session, with what the store still holds', async () => {
  await openWindow();
  await settle();
  await chat(1, 20, 2000);
  let writes = 0;
  backend.write = async () => {
    if (++writes === 2) throw Object.assign(new Error('synthetic change'), { changed: true });
    return { outcome: 'saved' };
  };
  await ENDS['the window is closed and opened again']();
  await settle();
  expect(asked).toHaveLength(2);
  expect(data.chat_meta.kbCursorId).toBe('a10');
  asked = [];

  await chat(21, 21, 100);
  await ENDS['the window is closed and opened again']();
  await settle();

  expect([...new Set(asked.flat())]).toEqual(numbered(11, 21));
});

describe('a refinement whose request fails', () => {
  const FAILURES = {
    'no answer': async () => null,
    'an error answer': async () => ({ err: 'synthetic error' }),
    'a rejection': async () => { throw new Error('synthetic failure'); },
  };
  const ended = ENDS['the window is closed and opened again'];

  it.each(Object.keys(FAILURES))('is asked again at the next session\'s end: %s', async failure => {
    await openWindow();
    await settle();
    await chat(1, 5, 500);
    const answers = backend.ask;
    const fails = vi.fn(FAILURES[failure]);
    backend.ask = fails;
    await ended();
    await settle();
    expect(fails).toHaveBeenCalledOnce();
    expect(data.chat_meta).toMatchObject({ kbCursorId: null, lastKbUpdateTs: 0 });
    expect(data.kb_last_summarized_ts).toBeUndefined();

    backend.ask = answers;
    await chat(6, 6, 500);
    await ended();
    await settle();
    expect(asked.flat()).toEqual(numbered(1, 6));
    expect(data.chat_meta.kbCursorId).toBe('a6');
  });

  it.each(['opened again', 'looked at again'])('is not asked again while the user does not chat: the window is %s', async how => {
    await openWindow();
    await settle();
    await chat(1, 20, 500);
    const { checkAndInsertWelcomeBack } = await import('../chat/modules/init.js');
    const refused = vi.fn(FAILURES['an error answer']);
    backend.ask = refused;
    for (let i = 0; i < 4; i++) {
      vi.setSystemTime(Date.now() + HOUR_MS);
      await (how === 'opened again' ? openWindow() : checkAndInsertWelcomeBack());
      await settle();
    }
    expect(refused).toHaveBeenCalledOnce();
  });

  it('keeps what the requests before it did: a second one that fails stops there', async () => {
    await openWindow();
    await settle();
    await chat(1, 20, 500);
    const answers = backend.ask;
    const second = vi.fn(async request => (second.mock.calls.length === 2 ? null : answers(request)));
    backend.ask = second;
    await ended();
    await settle();
    expect(second).toHaveBeenCalledTimes(2);
    expect(data.chat_meta).toMatchObject({ kbCursorId: 'a10', lastKbUpdateTs: 0 });
    expect(data.kb_last_summarized_ts).toBeUndefined();
  });
});

describe('a session end that is not refined yet', () => {
  it('within the cooldown sends nothing, and the first end after it sends those turns too', async () => {
    await openWindow();
    await settle();
    await chat(1, 5, 500);
    await ENDS['the window is closed and opened again']();
    await settle();
    asked = [];

    await chat(6, 10, 500);
    vi.setSystemTime(Date.now() + 4 * 60e3);
    await openWindow();
    await settle();
    expect(asked).toEqual([]);
    expect(data.chat_meta.kbCursorId).toBe('a5');

    await chat(11, 11, 500);
    vi.setSystemTime(Date.now() + 2 * 60e3);
    await openWindow();
    await settle();
    expect(asked.flat()).toEqual(numbered(6, 11));
  });

  it('with fewer than three exchanges sends nothing, and they go with the next', async () => {
    await openWindow();
    await settle();
    await chat(1, 2, 500);
    await ENDS['the window is closed and opened again']();
    await settle();
    expect(asked).toEqual([]);

    await chat(3, 3, 500);
    await ENDS['the window is closed and opened again']();
    await settle();
    expect(asked.flat()).toEqual(numbered(1, 3));
  });
});

it('two idle checks at once store one break', async () => {
  await openWindow();
  await settle();
  await chat(1, 5, 500);
  vi.setSystemTime(Date.now() + HOUR_MS);
  const { checkAndInsertWelcomeBack } = await import('../chat/modules/init.js');
  await Promise.all([checkAndInsertWelcomeBack(), checkAndInsertWelcomeBack()]);
  await settle();
  expect(data.chat_turns.filter(t => t._type === 'session_break')).toHaveLength(2); // the first session's, and one
});

it('a turn deleted in Chat History while the window was open is not refined', async () => {
  await openWindow();
  await settle();
  await chat(1, 5, 500);
  const store = await import('../chat/modules/persistentChatStore.js');
  await store.changeTurns({ remove: ['u1', 'a1'] });

  await ENDS['the open window is idle past the threshold']();
  await settle();

  expect(asked.flat()).toEqual(numbered(2, 5));
});

it('a failed read of the turns skips the refinement only: the break is stored and the window goes on', async () => {
  await openWindow();
  await settle();
  await chat(1, 5, 500);
  const read = browser.storage.local.get.getMockImplementation();
  let failed = 0;
  browser.storage.local.get.mockImplementation(async keys => {
    if (failed === 0 && [keys].flat().includes('chat_turns')) {
      failed++;
      throw new Error('synthetic read failure');
    }
    return read(keys);
  });

  await ENDS['the open window is idle past the threshold']();
  await settle();

  expect(failed).toBe(1);
  expect(data.chat_turns.at(-1)._type).toBe('session_break');
  expect(storedNumbered()).toEqual(numbered(1, 5));
  const { streamText } = await import('../chat/modules/helpers.js');
  expect(streamText.mock.calls.at(-1)).toContainEqual(expect.stringContaining('Welcome back'));
  expect(asked).toEqual([]);
  expect(data.chat_meta.kbCursorId).toBe(null);
});

describe('the log line about the session break', () => {
  const line = () => logged.filter(l => l.includes('Inserted session_break'));

  it('says persisted when the store took it', async () => {
    data.chat_turns.push({ _id: 'u1', _ts: Date.now(), _type: 'normal', _chars: 1, role: 'user', content: 'u1' });
    await openWindow();
    expect(line()).toEqual(['[TMDBG Init] Inserted session_break turn (persisted)']);
  });

  it('says not persisted when the store did not', async () => {
    data.chat_turns.push({ _id: 'u1', _ts: Date.now(), _type: 'normal', _chars: 1, role: 'user', content: 'u1' });
    browser.runtime.sendMessage.mockImplementation(async () => ({ error: 'synthetic write failure' }));
    await openWindow();
    expect(line()).toEqual(['[TMDBG Init] Inserted session_break turn (not persisted)']);
  });
});
