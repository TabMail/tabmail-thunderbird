/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A nudge (welcome-back, proactive) lists stored reminders: text other AI jobs restored, which a chat's filter context
// cannot check. The session it is shown in sends it as shown; any later filter context gets its masked form, the
// greeting with the reminders replaced by a note. The nudge runs as written in init.js, the history as built by
// persistentChatStore.js; what a request would send is what its real loop prepares.

import { beforeEach, describe, expect, it, vi } from 'vitest';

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
const engine = new PrivacyEngine(config);

let ctx;
let stored;
let reminders;

const row = () => ({ remove: vi.fn() });
const init = () => experimentFunctions(resolve('chat/modules/init.js'),
  ['_insertNudge', '_welcomeBackNudge', 'checkAndInsertWelcomeBack', '_insertSessionBreak', 'consumePendingNudge', 'insertProactiveNudge'], {
    _nudgeInProgress: false, _currentNudgeDOMRow: null, _pendingNudgeTurn: null, IDLE_THRESHOLD_MS: 1000,
    SETTINGS: { reminderGeneration: { showInChat: true } },
    getRandomReminders: async () => ({ reminders }),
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

const { filterAndConvertTurns } = experimentFunctions(resolve('chat/modules/persistentChatStore.js'), ['turnsToLLMMessages', 'filterAndConvertTurns'], {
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

beforeEach(() => {
  ctx = { agentConverseMessages: [{ role: 'system', content: 'system_prompt_agent' }], persistedTurns: [], chatMeta: { lastActivityTs: 1 }, privacySession: null };
  stored = ctx.persistedTurns;
  reminders = [REMINDER];
});

describe('a nudge in chat history', () => {
  it('goes to the session it was shown in as shown, and to a later context with its reminders replaced', async () => {
    const nudges = init();
    await nudges.checkAndInsertWelcomeBack();
    const turn = storePendingNudge(nudges);
    expect(turn.content).toBe(`Welcome back Reader, a few reminders:\n\n${REMINDER}\n\nWhat would you like to do?`);
    expect(turn._masked).toBe('Welcome back Reader, a few reminders:\n\n(the reminders were shown to the user here)');

    // Its own session: the nudge as the user saw it (then filtered as any text of the session).
    const own = await nextRequest();
    expect(own.history).toContainEqual({ role: 'assistant', content: turn.content });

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

  it('keeps a welcome-back with no reminders as it is, with no masked form', async () => {
    reminders = [];
    const nudges = init();
    await nudges.checkAndInsertWelcomeBack();
    const turn = storePendingNudge(nudges);
    expect(turn.content).toBe('Welcome back Reader!\n\nWhat would you like to do?');
    expect(turn).not.toHaveProperty('_masked');
  });
});

describe('maskedNudge', () => {
  it('keeps the first paragraph and replaces what follows; a text of one paragraph stays as it is', () => {
    expect(maskedNudge(`Hey Reader, you have 2 new emails:\n\n${REMINDER}\n- Another`)).toBe('Hey Reader, you have 2 new emails:\n\n(the reminders were shown to the user here)');
    expect(maskedNudge('One paragraph only')).toBe('One paragraph only');
  });
});
