/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A nudge (welcome-back, proactive) lists stored reminders: text other AI jobs restored, which a chat's filter context
// cannot check. The session it is shown in sends it as shown; any later filter context gets its masked form, the
// greeting with the reminders replaced by a note. The nudge runs as written in init.js, the history as built by
// persistentChatStore.js; what a request would send is what its real loop prepares.

import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parse } from 'acorn';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TEST_KEY } from "./helpers/privacyFilter.js";

globalThis.browser = {
  storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) }, onChanged: { addListener: vi.fn() } },
  runtime: { getManifest: () => ({ version: '1.0.0' }), onMessage: { addListener: vi.fn() } },
};

const { experimentFunctions } = await import('./helpers/experimentFunctions.js');
const { PrivacyEngine, TEXT_READER } = await import('../agent/modules/privacyFilter/exchange.js');
const { maskedNudge, PrivacyLoopScope, PrivacySessionContext, PrivacyToolLoop } = await import('../agent/modules/privacyLoop.js');
const { config } = await import('./helpers/privacyFilter.js');

const resolve = path => new URL(`../${path}`, import.meta.url);
const VALUE = '482193';
// A reminder a summary job wrote: the code it restored, with no cue of its own.
const REMINDER = `- Use ${VALUE} to finish signing in at example.com`;
const PROACTIVE = `Hey Reader, you have a reminder coming up soon:\n\n**Today**: ${REMINDER.slice(2)}`;
const SYSTEM = { role: 'system', content: 'system_prompt_agent' };
const COUNTS = { total: 3, countArchive: 1, countDelete: 1, countReply: 1 };
const engine = new PrivacyEngine(config, TEST_KEY);

let ctx;
let stored;
let reminders;
let remindersFail;
let settings;
let pendingProactive;
let reminderCounts;

const row = () => ({ remove: vi.fn() });
const init = () => experimentFunctions(resolve('chat/modules/init.js'),
  ['_insertNudge', '_shownInThisSession', '_welcomeBackNudge', 'checkAndInsertWelcomeBack', '_insertSessionBreak', 'consumePendingNudge',
    'insertProactiveNudge', '_initFirstTimeUser', '_initReturningUser'], {
    _nudgeInProgress: false, _currentNudgeDOMRow: null, _pendingNudgeTurn: null, IDLE_THRESHOLD_MS: 1000,
    LAZY_RENDER_VIEWPORT_TURNS: 10,
    SETTINGS: settings,
    decodedReminders: async list => list,
    getRandomReminders: async count => { reminderCounts.push(count); if (remindersFail) throw new Error('reminders unavailable'); return { reminders }; },
    __import: async path => {
      if (path.endsWith('proactiveCheckin.js')) return { consumePendingProactiveMessage: async () => pendingProactive?.() ?? null };
      if (path.endsWith('markdown.js')) return { renderMarkdown: async text => text };
      throw new Error(`unexpected import ${path}`);
    },
    browser: globalThis.browser,
    document: { getElementById: () => null, createElement: () => ({ style: {} }) },
    collectTurnRefs: () => [], registerTurnRefs: () => {}, unregisterTurnRefs: () => {}, indexTurnToFTS: async () => {},
    enforceBudget: () => [], cleanupEvictedIds: () => {}, _removeStoredTurns: async () => {}, _renderTurnSync: () => {},
    turnsToLLMMessages: async turns => turns, mergeIdMapFromHeadless: (_, text) => text,
    formatRemindersForDisplay: list => list.join('\n'),
    getUserName: async () => 'Reader',
    generateTurnId: () => `n${stored.length}${Math.random()}`,
    changeTurns: async ({ append }) => { stored.push(...append); },
    saveMeta: () => {},
    createNewAgentBubble: async () => ({ classList: { add() {}, remove() {} }, closest: () => row() }),
    streamText: () => {},
    _applySessionGreyOut: () => {},
    log: () => {},
    ctx: undefined,
  }, {
    './context.js': { get ctx() { return ctx; } },
    '../../agent/modules/privacyLoop.js': { bundledSessionContext: async () => new PrivacySessionContext(engine), maskedNudge },
  });

const { filterAndConvertTurns } = experimentFunctions(resolve('chat/modules/persistentChatStore.js'), ['laterText', 'turnsToLLMMessages', 'filterAndConvertTurns'], {
  CHAT_SETTINGS: { withheldTurnText: '(an earlier message, not available)' },
  loadTurns: async () => structuredClone(stored),
  loadThinkingBatch: async () => ({}),
  browser: globalThis.browser,
}, { '../../agent/modules/utils.js': { log: () => {} } });

/** The next chat request as the session's loop would send it: the stored turns for the session, then a question. */
async function nextRequest() {
  const history = await filterAndConvertTurns(ctx.privacySession?.turnIds);
  ctx.privacySession ??= new PrivacySessionContext(engine);
  const loop = new PrivacyToolLoop(TEXT_READER, PrivacyLoopScope.session(ctx.privacySession));
  const sent = loop.prepare({ messages: [{ role: 'system', content: 'system_prompt_agent' }, ...history, { role: 'user', content: 'What next?' }] }).messages;
  return { history, sent, body: JSON.stringify(sent) };
}

/** The nudge pending in the window, stored as converse.js stores it on the user's next message. */
function storePendingNudge(nudges) {
  const turn = nudges.consumePendingNudge();
  stored.push(turn);
  return turn;
}

/** The check-in job's own functions, its pending storage and what it sends to an open chat. */
function proactiveJob() {
  const store = {};
  const sent = [];
  const job = experimentFunctions(resolve('agent/modules/proactiveCheckin.js'), ['_storePendingMessage', '_deliverMessage', 'consumePendingProactiveMessage'], {
    STORAGE: { PENDING_MSG: 'pending' },
    log: () => {},
    browser: {
      storage: { local: { set: async items => { Object.assign(store, structuredClone(items)); }, get: async key => ({ [key]: store[key] }), remove: async key => { delete store[key]; } } },
      runtime: { sendMessage: async message => { sent.push(message); } },
    },
    isChatWindowOpen: async () => true,
    _openChatWindow: async () => {},
  }, { './privacyLoop.js': { maskedNudge } });
  return { ...job, sent };
}

/** chat.js's listener for a check-in sent to the open chat, as written. */
function openChatListener(globals) {
  const source = readFileSync(resolve('chat/chat.js'), 'utf8');
  let found;
  (function visit(node) {
    if (!node || typeof node !== 'object' || found) return;
    if (node.type === 'VariableDeclarator' && node.id?.name === 'onProactiveCheckinMessage') { found = node.init; return; }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') visit(value);
    }
  })(parse(source, { ecmaVersion: 'latest', sourceType: 'module' }));
  return runInNewContext(`(${source.slice(found.start, found.end)})`, { log: () => {}, ...globals });
}

/** The stored nudge sent after a session break: the request must not carry the reminder's value. */
async function afterBreak(nudges, turn) {
  await nudges._insertSessionBreak(ctx.chatMeta);
  const later = await nextRequest();
  expect(later.body).not.toContain(VALUE);
  expect(later.history).toContainEqual({ role: 'assistant', content: turn._masked });
}

beforeEach(() => {
  ctx = { agentConverseMessages: [{ role: 'system', content: 'system_prompt_agent' }], persistedTurns: [], chatMeta: { lastActivityTs: 1 }, privacySession: null };
  stored = ctx.persistedTurns;
  reminders = [REMINDER];
  remindersFail = false;
  settings = { reminderGeneration: { showInChat: true } };
  pendingProactive = null;
  reminderCounts = [];
});

describe('a nudge in chat history', () => {
  it('goes to the session it was shown in as shown, and to a later context with its reminders replaced', async () => {
    const nudges = init();
    await nudges.checkAndInsertWelcomeBack();
    const turn = storePendingNudge(nudges);
    expect(turn.content).toBe(`Welcome back Reader, a few reminders:\n\n${REMINDER}\n\nWhat would you like to do?`);
    expect(turn._masked).toBe('Welcome back Reader, a few reminders:\n\n(the reminders were shown to the user here)');
    expect(reminderCounts).toEqual([3]);

    // Its own session: the nudge as the user saw it (then filtered as any text of the session).
    const own = await nextRequest();
    expect(own.history).toContainEqual({ role: 'assistant', content: turn.content });
    // The filter does not see the reminder's value by itself: it goes to its own session as shown.
    expect(own.body).toContain(VALUE);

    // A session break (a page reload, an idle return): a new context gets the masked form, so no reminder text.
    await nudges._insertSessionBreak(ctx.chatMeta);
    const later = await nextRequest();
    expect(later.body).not.toContain(VALUE);
    expect(later.history).toContainEqual({ role: 'assistant', content: turn._masked });
    expect(later.history.some(m => m.content === turn.content)).toBe(false);
  });

  it('goes masked once its session\'s context is renewed', async () => {
    const nudges = init();
    await nudges.insertProactiveNudge(`Hey Reader, you have a reminder coming up soon:\n\n**Today**: ${REMINDER.slice(2)}`,
      maskedNudge(`Hey Reader, you have a reminder coming up soon:\n\n**Today**: ${REMINDER.slice(2)}`));
    storePendingNudge(nudges);
    ctx.privacySession.renew();
    const later = await nextRequest();
    expect(later.body).not.toContain(VALUE);
    expect(later.sent).toContainEqual({ role: 'assistant', content: 'Hey Reader, you have a reminder coming up soon:\n\n(the reminders were shown to the user here)' });
  });

  it('keeps a welcome-back with no reminders as it is, marked as sent as shown to every context', async () => {
    reminders = [];
    const nudges = init();
    await nudges.checkAndInsertWelcomeBack();
    const turn = storePendingNudge(nudges);
    expect(turn.content).toBe('Welcome back Reader!\n\nWhat would you like to do?');
    expect(turn._masked).toBeNull();
  });
});

describe('the first nudge of an empty chat', () => {
  it('stores the greeting that lists reminders with its masked form, sent as shown to its own session only', async () => {
    const nudges = init();
    await nudges._initFirstTimeUser(ctx.chatMeta, SYSTEM, 'Reader', COUNTS);
    const turn = stored[0];
    expect(turn._type).toBe('greeting');
    expect(turn.content).toContain(REMINDER);
    expect(turn._masked).toBe(maskedNudge(turn.content));
    expect((await nextRequest()).history).toContainEqual({ role: 'assistant', content: turn.content });
    await afterBreak(nudges, turn);
  });

  it('stores a pending check-in shown as the first nudge with the masked form the check-in job stored', async () => {
    const job = proactiveJob();
    await job._storePendingMessage(PROACTIVE);
    pendingProactive = job.consumePendingProactiveMessage;
    const nudges = init();
    await nudges._initFirstTimeUser(ctx.chatMeta, SYSTEM, 'Reader', COUNTS);
    const turn = stored[0];
    expect(turn).toMatchObject({ _type: 'proactive', content: PROACTIVE, _masked: maskedNudge(PROACTIVE) });
    await afterBreak(nudges, turn);
  });

  it('keeps a greeting with no reminders as it is, marked as sent as shown to every context', async () => {
    reminders = [];
    const nudges = init();
    await nudges._initFirstTimeUser(ctx.chatMeta, SYSTEM, 'Reader', COUNTS);
    expect(stored[0].content).not.toContain('- ');
    expect(stored[0]._masked).toBeNull();
  });
});

describe('a nudge on a chat with history', () => {
  it('stores a pending check-in with the masked form the check-in job stored', async () => {
    const job = proactiveJob();
    await job._storePendingMessage(PROACTIVE);
    pendingProactive = job.consumePendingProactiveMessage;
    const nudges = init();
    await nudges._initReturningUser(stored, ctx.chatMeta, SYSTEM, 'Reader');
    const turn = storePendingNudge(nudges);
    expect(turn).toMatchObject({ _type: 'proactive', content: PROACTIVE, _masked: maskedNudge(PROACTIVE) });
    await afterBreak(nudges, turn);
  });

  it('stores the welcome-back it shows with its masked form', async () => {
    const nudges = init();
    await nudges._initReturningUser(stored, ctx.chatMeta, SYSTEM, 'Reader');
    const turn = storePendingNudge(nudges);
    expect(turn).toMatchObject({ _type: 'welcome_back', _masked: maskedNudge(turn.content) });
    expect(turn.content).toContain(REMINDER);
    await afterBreak(nudges, turn);
  });

  it('stores a check-in sent to the open chat with the masked form the check-in job sent', async () => {
    const job = proactiveJob();
    await job._deliverMessage(PROACTIVE);
    expect(job.sent).toEqual([expect.objectContaining({ command: 'proactive-checkin-message', message: PROACTIVE, masked: maskedNudge(PROACTIVE) })]);
    const nudges = init();
    let delivered;
    const listener = openChatListener({ insertProactiveNudge: (...args) => (delivered = nudges.insertProactiveNudge(...args)), insertTaskResultBubble: async () => {}, mergeIdMapFromHeadless: (_, text) => text });
    listener(job.sent[0]);
    await vi.waitFor(() => expect(delivered).toBeDefined());
    await delivered;
    const turn = storePendingNudge(nudges);
    expect(turn).toMatchObject({ content: PROACTIVE, _masked: maskedNudge(PROACTIVE) });
    await afterBreak(nudges, turn);
  });

  it('records the nudge on the session\'s context already in use, which keeps sending its own answers as they were', async () => {
    ctx.privacySession = new PrivacySessionContext(engine);
    const session = ctx.privacySession;
    session.turnIds.add('a1');
    stored.push({ _id: 'u1', role: 'user', content: 'What is the code?' }, { _id: 'a1', role: 'assistant', content: `It is ${VALUE}.`, _masked: 'It is [CODE].' });
    const nudges = init();
    await nudges.insertProactiveNudge(PROACTIVE, maskedNudge(PROACTIVE));
    const turn = storePendingNudge(nudges);
    expect(ctx.privacySession).toBe(session);
    expect([...session.turnIds]).toEqual(['a1', turn._id]);
    const own = await nextRequest();
    expect(own.history).toContainEqual({ role: 'assistant', content: `It is ${VALUE}.` });
    expect(own.history).toContainEqual({ role: 'assistant', content: PROACTIVE });
  });
});

describe('a welcome-back with no reminders to list', () => {
  it.each([
    ['reminders are not shown in chat', () => { settings.reminderGeneration.showInChat = false; }],
    ['the reminders cannot be read', () => { remindersFail = true; }],
  ])('is marked as sent as shown to every context when %s', async (_, arrange) => {
    arrange();
    const nudges = init();
    await nudges.checkAndInsertWelcomeBack();
    const turn = storePendingNudge(nudges);
    expect(turn.content).toBe('Welcome back Reader!\n\nWhat would you like to do?');
    expect(turn._masked).toBeNull();
  });
});

describe('maskedNudge', () => {
  it('keeps the first paragraph and replaces what follows; a text of one paragraph stays as it is', () => {
    expect(maskedNudge(`Hey Reader, you have 2 new emails:\n\n${REMINDER}\n- Another`)).toBe('Hey Reader, you have 2 new emails:\n\n(the reminders were shown to the user here)');
    expect(maskedNudge('One paragraph only')).toBe('One paragraph only');
  });
});
