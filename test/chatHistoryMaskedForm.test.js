/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A chat answer shown and stored with its real values goes to any later filter context in its masked form. A value
// the answer's own context knew only from its cue (a bare code, "Your verification code is ..." in a mail the turn
// read) is one a fresh context cannot see: after a session break (a page reload, an idle return) and in the KB update,
// the stored answer would otherwise send it bare. The session that restored the answer still gets it with its real
// values, so the model keeps referring to them by the session's own placeholder. The turn runs as written in
// converse.js, the history as built by persistentChatStore.js, the KB update as written in knowledgebase.js; the send
// is stubbed and what it would send is what the request's real loop prepares.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BulletDevice, BulletRelay, DeviceStore } from './support/bulletDevices.js';

globalThis.browser = {
  storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) }, onChanged: { addListener: vi.fn() } },
  runtime: { getManifest: () => ({ version: '1.0.0' }), onMessage: { addListener: vi.fn() } },
};

const { experimentFunctions } = await import('./helpers/experimentFunctions.js');
const { PrivacyEngine, TEXT_READER } = await import('../agent/modules/privacyFilter/exchange.js');
const { PrivacyCarried } = await import('../agent/modules/privacyFilter/restore.js');
const loopModule = await import('../agent/modules/privacyLoop.js');
const { PrivacyLoopScope, PrivacySessionContext, PrivacyToolLoop } = loopModule;
const { boundConfig, code: codeText, config } = await import('./helpers/privacyFilter.js');

const resolve = path => new URL(`../${path}`, import.meta.url);
const CODE = /\[CODE_[a-z0-9]+\]/;
const VALUE = '482193';
// What the turn read: the code with its cue, in a text the stored history does not hold (a mail's tool result).
const MAIL = `Your verification code is ${VALUE}.`;
// No cue in the question: the KB update joins it to the answer in one text.
const QUESTION = 'In the email from example.com, what is the number I need? Answer with just the value.';
const engine = new PrivacyEngine(config);
// The entries the first turn's request leaves in its context (the mail's code): a bound this size holds that turn and no
// new value after it.
const BOUND = 1;

let ctx;
let sends;
// What buildReminderList returns: the reminder rows and the hidden values of the summaries they come from.
let reminderList = { reminders: [], hidden: [] };
let replies;
let stored;
let thinking;
// What the turn shows in a system bubble (an error), whether AI is off, and whether the session's context can be made.
let shown;
let optOut;
let sessionFails;
const appendTurn = vi.fn(async (turn) => { stored.push(turn); return { evictedTurns: [] }; });
// The stored turns' writer (the window's copy holds the same turn objects).
const changeTurns = vi.fn(async () => ({ applied: true }));
const saveThinking = vi.fn(async (id, text) => { thinking[id] = text; });

/** The send: records each call and what its loop prepares (the request as it would go), and answers the next reply.
 * A request its loop refuses goes nothing out and gets the refusal, as the real sendChat gives it. */
const sendChat = vi.fn(async (messages, options) => {
  const call = { messages: structuredClone(messages), options };
  sends.push(call);
  try {
    call.sent = options.privacyLoop.prepare({ messages }).messages;
  } catch (e) {
    return loopModule.privacyRefusal(e);
  }
  call.body = JSON.stringify(call.sent);
  const reply = replies.shift();
  if (typeof reply === 'function') return reply(call);
  // The real sendChat gives every final answer its real values back, with its masked form.
  return reply?.assistant !== undefined ? options.privacyLoop.restored(reply) : reply;
});

/** A model answer that is just the code the request carried, with no cue beside it (as asked), restored as sendChat
 * restores it; its thinking names it bare too. */
const answerWithCode = call => {
  const code = call.body.match(CODE)[0];
  return call.options.privacyLoop.restored({ assistant: code, thinking: `Found ${code} in the mail.` });
};
const isAnswer = m => m.role === 'assistant' && m.content !== 'Done.' && !m.content.startsWith('User idled');

function bubble() {
  const classes = new Set();
  return { classList: { add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c) }, remove: vi.fn(), textContent: '' };
}

const container = { querySelectorAll: () => [] };

const converse = () => experimentFunctions(resolve('chat/modules/converse.js'), ['agentConverse', 'getAgentResponse', 'resumeInterruptedTurn', 'keepUserTurnMasked'], {
  document: { getElementById: () => container, createElement: () => ({ style: {}, addEventListener() {} }) },
  window: {},
  setTimeout,
  AbortController,
  DOMException,
  PRIVACY_STOPPED_MESSAGE: 'privacy stopped',
  createNewAgentBubble: async () => bubble(),
  appendSystemBubble: () => {
    const content = { appendChild: el => shown.push(el.textContent), set textContent(text) { shown.push(text); } };
    return { querySelector: () => content, remove: vi.fn() };
  },
  agentConverse: vi.fn(),
  streamText: async () => {},
  saveThinking,
  updateConversationTokenUsage: () => {},
  appendTurn,
  changeTurns,
  generateTurnId: () => `t${stored.length}`,
  indexTurnToFTS: async () => {},
  filterAndConvertTurns: (...args) => filterAndConvertTurns(...args),
  consumePendingNudge: () => null,
  getUserKBPrompt: async () => '',
  buildReminderList: async () => reminderList,
  resetToolPaginationSessions: () => {},
  formatTimestampForAgent: () => 'now',
  awaitUserInput: () => {},
  saveMeta: () => {},
}, {
  '../../agent/modules/llm.js': { sendChat, sendChatLoop: (scope, reader, seeded) => new PrivacyToolLoop(reader, scope, { seeded }) },
  '../../agent/modules/privacyFilter/exchange.js': { TEXT_READER },
  '../../agent/modules/privacyLoop.js': { ...loopModule, bundledSessionContext: async () => { if (sessionFails) throw Object.assign(new Error('unreadable'), { code: 'configUnreadable' }); return new PrivacySessionContext(engine); } },
  '../../agent/modules/utils.js': { log: () => {}, saveChatLog: () => {}, saveToolCallLog: async () => {} },
  './chatConfig.js': { CHAT_SETTINGS: { llmEmptyResponseMaxRetries: 2, toolBubbleFadeMs: 0 } },
  './context.js': { get ctx() { return ctx; } },
  './privacySettings.js': { getPrivacyOptOutAllAiEnabled: async () => optOut, PRIVACY_OPT_OUT_ERROR_MESSAGE: 'AI is off.' },
  './toolCollapse.js': { isToolCollapseEnabled: () => false, finalizeToolGroup: async () => {} },
  '../../chatlink/modules/core.js': { isChatLinkMessage: () => false, relayStatusMessage: async () => {} },
  '../tools/core.js': { executeToolByName: vi.fn(), getToolActivityLabel: async () => '', isServerSideTool: () => false },
  './idTranslator.js': { cleanupEvictedIds: () => {}, collectTurnRefs: () => [], registerTurnRefs: () => {}, unregisterTurnRefs: () => {}, processToolResultTBtoLLM: x => x },
});

const { filterAndConvertTurns, laterText } = experimentFunctions(resolve('chat/modules/persistentChatStore.js'), ['laterText', 'turnsToLLMMessages', 'filterAndConvertTurns'], {
  CHAT_SETTINGS: { withheldTurnText: '(an earlier message, not available)' },
  loadTurns: async () => structuredClone(stored),
  loadThinkingBatch: async ids => Object.fromEntries(ids.filter(id => id in thinking).map(id => [id, thinking[id]])),
  browser: globalThis.browser,
}, { '../../agent/modules/utils.js': { log: () => {} } });

const sessionBreak = () => experimentFunctions(resolve('chat/modules/init.js'), ['_insertSessionBreak'], {
  generateTurnId: () => `b${stored.length}`, changeTurns: async ({ append }) => { stored.push(...append); }, saveMeta: () => {},
}, {
  './context.js': { get ctx() { return ctx; } },
  '../../agent/modules/utils.js': { log: () => {} },
})._insertSessionBreak;

const SYSTEM = { role: 'system', content: 'system_prompt_agent' };
// A stored question whose request carried no value (`_masked: null`): every context is sent it as typed.
const user = content => ({ role: 'user', content, _id: `u${stored.length}`, _type: 'normal', _masked: null });

/** One chat turn as converse.js runs it: the user's turn stored, the history rebuilt from the stored turns for the
 * session (as `agentConverse` does), and the turn sent. `read` is text the turn reads that is not stored (a mail). */
async function turn(question, read = null) {
  stored.push(user(question));
  ctx.persistedTurns = stored;
  ctx.agentConverseMessages = [SYSTEM, ...await filterAndConvertTurns(ctx.privacySession?.turnIds)];
  if (read) ctx.agentConverseMessages.push({ role: 'user', content: read });
  await converse().getAgentResponse(ctx.agentConverseMessages);
  return sends.at(-1);
}

beforeEach(() => {
  ctx = { agentConverseMessages: [SYSTEM], persistedTurns: [], chatMeta: {}, privacySession: null, resumeState: null, canRetry: false };
  sends = [];
  replies = [];
  stored = [];
  thinking = {};
  shown = [];
  optOut = false;
  sessionFails = false;
  reminderList = { reminders: [], hidden: [] };
  appendTurn.mockClear();
  changeTurns.mockClear();
  saveThinking.mockClear();
});

describe("a stored chat answer sent to a later filter context", () => {
  it('goes after a session break with its value as a bare kind, and without its thinking', async () => {
    replies.push(answerWithCode, { assistant: 'Done.' });
    const first = await turn(QUESTION, MAIL);
    expect(first.body).not.toContain(VALUE);
    // Shown and stored with its real value; its thinking too.
    const answer = stored.find(t => t.role === 'assistant');
    expect(answer.content).toBe(VALUE);
    expect(thinking[answer._id]).toBe(`Found ${VALUE} in the mail.`);

    await sessionBreak()({});
    const next = await turn('And the one in the new mail?');
    // The fresh context never saw the code's cue: the answer goes masked, so the code does not go at all.
    expect(next.body).not.toContain(VALUE);
    expect(next.sent.find(isAnswer)).toEqual({ role: 'assistant', content: '[CODE]' });
  });

  it('goes back to the session that restored it with its real values, under the session\'s own placeholder', async () => {
    replies.push(answerWithCode, { assistant: 'Done.' });
    const first = await turn(QUESTION, MAIL);
    const code = first.body.match(CODE)[0];
    const next = await turn('Say it again.');
    expect(next.sent.find(isAnswer)).toEqual({ role: 'assistant', content: code, thinking: `Found ${code} in the mail.` });
    expect(next.body).not.toContain(VALUE);
  });

  it('is sent as agentConverse builds the history: real to its own session, masked after a break', async () => {
    replies.push(answerWithCode, { assistant: 'Done.' });
    const first = await turn(QUESTION, MAIL);
    const code = first.body.match(CODE)[0];
    replies.push({ assistant: 'Done.' });
    await converse().agentConverse('Say it again.');
    expect(sends.at(-1).sent.find(isAnswer)).toEqual({ role: 'assistant', content: code, thinking: `Found ${code} in the mail.` });
    await sessionBreak()({});
    replies.push({ assistant: 'Done.' });
    await converse().agentConverse('And now?');
    expect(sends.at(-1).body).not.toContain(VALUE);
    expect(sends.at(-1).sent.find(isAnswer)).toEqual({ role: 'assistant', content: '[CODE]' });
  });

  it('goes masked when the session\'s context passes its bound before the turn is sent, and the turn is sent once more', async () => {
    ctx.privacySession = new PrivacySessionContext(new PrivacyEngine(boundConfig(BOUND, 393216)));
    replies.push(answerWithCode, { assistant: 'Done.' });
    await turn(QUESTION, MAIL);
    const used = ctx.privacySession.context;
    const before = sends.length;
    replies.push({ assistant: 'Done.' });
    // A new value the turn reads takes the context past its bound.
    await turn('And this one?', codeText('771234'));
    const tries = sends.slice(before);
    // The renewed context never saw the answer's cue: the code never goes out.
    for (const t of tries) expect(t.body ?? '').not.toContain(VALUE);
    expect(tries).toHaveLength(2);
    // The first try sent nothing; the second sends the history with the answer masked, on the renewed context.
    expect(tries[0].sent).toBeUndefined();
    expect(tries[1].body).not.toContain(VALUE);
    expect(tries[1].sent.find(isAnswer)).toEqual({ role: 'assistant', content: '[CODE]' });
    expect(tries[1].options.privacyLoop.context).toBe(ctx.privacySession.context);
    expect(ctx.privacySession.context).not.toBe(used);
    expect(stored.at(-1)).toMatchObject({ role: 'assistant', content: 'Done.' });
  });

  /** A first turn whose answer is the read code, then, through agentConverse, a question with a new code that takes the
   * session's context past its bound; `reply` answers the try after the renewal. Returns that turn's tries. */
  async function boundTurnByAgentConverse(reply, bound = BOUND) {
    ctx.privacySession = new PrivacySessionContext(new PrivacyEngine(boundConfig(bound, 393216)));
    replies.push(answerWithCode);
    await turn(QUESTION, MAIL);
    const before = sends.length;
    replies.push(reply);
    await converse().agentConverse(`And ${codeText('771234')}`);
    return sends.slice(before);
  }

  it('seeds the reminders\' summary values into the history sent again after the renewal', async () => {
    reminderList = {
      reminders: [{ content: 'Bring the card for gym locker 739104', type: 'reminder' }, { content: 'Call back', type: 'reminder' }],
      hidden: [{ kind: 'CODE', value: '739104' }],
    };
    try {
      // Room for the seed and the new code in the renewed context; the old one, holding the read code too, passes it.
      const tries = await boundTurnByAgentConverse({ assistant: 'Done.' }, 2);
      expect(tries).toHaveLength(2);
      expect(tries[0].sent).toBeUndefined();
      expect(tries[1].body).not.toContain('739104');
      expect(tries[1].body).toContain('Call back');
      expect(tries[1].body).toMatch(CODE);
    } finally {
      // The turn wrote the reminders into the shared system message.
      delete SYSTEM.user_reminders_json;
    }
  });

  it('sends the history built again by agentConverse with the user\'s message once, the answer masked', async () => {
    const tries = await boundTurnByAgentConverse({ assistant: 'Done.' });
    expect(tries).toHaveLength(2);
    expect(tries[1].body).not.toContain(VALUE);
    expect(tries[1].sent.find(isAnswer)).toEqual({ role: 'assistant', content: '[CODE]' });
    // The user's stored turn is in the history built again; it is not added a second time.
    expect(tries[1].messages.filter(m => m.role === 'user' && m.user_message?.startsWith('And '))).toHaveLength(1);
  });

  it('resumes a turn sent again after the renewal on the history it sent', async () => {
    const tries = await boundTurnByAgentConverse({ connection_lost: true, resume_conversation_state: { harmony_messages: [] } });
    expect(tries).toHaveLength(2);
    expect(ctx.resumeState).not.toBeNull();
    replies.push({ assistant: 'Done.' });
    await converse().resumeInterruptedTurn();
    const resumed = sends.at(-1);
    expect(resumed.sent).toBeDefined();
    expect(resumed.body).not.toContain(VALUE);
    expect(resumed.sent.find(isAnswer)).toEqual({ role: 'assistant', content: '[CODE]' });
    expect(stored.at(-1)).toMatchObject({ role: 'assistant', content: 'Done.' });
  });

  it('stops the turn when the history sent again still passes the bound: nothing goes out, one try more only', async () => {
    ctx.privacySession = new PrivacySessionContext(new PrivacyEngine(boundConfig(BOUND, 393216)));
    replies.push(answerWithCode, { assistant: 'Done.' });
    await turn(QUESTION, MAIL);
    const before = sends.length;
    const kept = stored.length;
    await turn('And these?', `${codeText('771234')} ${codeText('550912')}`);
    const tries = sends.slice(before);
    expect(tries).toHaveLength(2);
    expect(tries.every(t => t.sent === undefined)).toBe(true);
    // No answer is stored; only the user's turn was added.
    expect(stored.slice(kept).map(t => t.role)).toEqual(['user']);
  });

  it('goes masked once the session\'s context is renewed (its bound), as to any other context', async () => {
    replies.push(answerWithCode, { assistant: 'Done.' });
    await turn(QUESTION, MAIL);
    ctx.privacySession.renew();
    const next = await turn('Say it again.');
    expect(next.body).not.toContain(VALUE);
    expect(next.sent.find(isAnswer)).toEqual({ role: 'assistant', content: '[CODE]' });
  });
});

describe("a turn whose reminders come from summaries with hidden values", () => {
  it("seeds them, so a value a reminder repeats goes with this session's placeholder", async () => {
    reminderList = {
      reminders: [{ content: 'Bring the card for gym locker 739104', type: 'reminder' }, { content: 'Call back', type: 'reminder' }],
      hidden: [{ kind: 'CODE', value: '739104' }],
    };
    // The turn writes the reminders into its system message: a copy, so later tests' system message stays as it was.
    ctx.agentConverseMessages = [{ ...SYSTEM }];
    replies.push({ assistant: 'Done.' });
    await converse().agentConverse('Which locker is mine?');
    expect(sends.at(-1).body).not.toContain('739104');
    expect(sends.at(-1).body).toMatch(CODE);
    expect(sends.at(-1).body).toContain('Call back');
  });
});

describe('a stored user message sent to a later filter context', () => {
  // The user types the code bare: the session's context hides it only because the mail it read earlier cued it.
  const ASK = `Is ${VALUE} still valid?`;
  const asked = m => m.role === 'user' && m.user_message?.startsWith('Is ');

  it('goes to its own session as typed and, after a session break, with the value as a bare kind', async () => {
    replies.push(answerWithCode, { assistant: 'Done.' });
    await turn(QUESTION, MAIL);
    replies.push({ assistant: 'Yes.' });
    await converse().agentConverse(ASK);
    const askedOn = sends.at(-1);
    // Its own session: as typed, so the session's context hides it under its own placeholder again.
    replies.push({ assistant: 'Done.' });
    await converse().agentConverse('Thanks.');
    const own = sends.at(-1);
    // A new context never saw the cue: the message goes masked, so the code does not go at all.
    await sessionBreak()({});
    replies.push({ assistant: 'Done.' });
    await converse().agentConverse('And now?');
    const later = sends.at(-1);

    for (const call of [askedOn, own, later]) expect(call.body).not.toContain(VALUE);
    expect(own.sent.find(asked).user_message).toMatch(CODE);
    expect(later.sent.find(asked).user_message).toBe('Is [CODE] still valid?');
    // Stored as typed, with the masked form its first request gives a later context, written to the stored turns.
    const typed = stored.find(asked);
    expect(typed).toMatchObject({ user_message: ASK, _masked: 'Is [CODE] still valid?' });
    expect(changeTurns).toHaveBeenCalledWith({ update: [expect.objectContaining({ _id: typed._id, _masked: 'Is [CODE] still valid?' })] });
  });

  it('goes masked to the next turn when a tool round of its own turn renewed the session\'s context', async () => {
    ctx.privacySession = new PrivacySessionContext(new PrivacyEngine(boundConfig(BOUND, 393216)));
    replies.push(answerWithCode);
    await turn(QUESTION, MAIL);
    const used = ctx.privacySession.context;
    // The question goes on the session's context (the code under its placeholder); a tool round of the same turn then
    // reads a new value, which takes the context past its bound: the context is renewed and the turn stopped.
    replies.push(call => {
      const loop = call.options.privacyLoop;
      try {
        loop.round([codeText('771234')], loop.recorder());
      } catch (e) {
        return loopModule.privacyRefusal(e);
      }
      throw new Error('the tool round should pass the bound');
    });
    await converse().agentConverse(ASK);
    const askedOn = sends.at(-1);
    expect(askedOn.sent.find(asked).user_message).toMatch(CODE);
    expect(ctx.privacySession.context).not.toBe(used);
    // The renewed context never saw the mail's cue: the next turn sends the message masked, so the code does not go.
    replies.push({ assistant: 'Done.' });
    await converse().agentConverse('And now?');
    const next = sends.at(-1);
    expect(next.body).not.toContain(VALUE);
    expect(next.sent.find(asked).user_message).toBe('Is [CODE] still valid?');
    expect(stored.find(asked)._masked).toBe('Is [CODE] still valid?');
  });

  it('is marked as sent as typed to every context when its request carried no value', async () => {
    replies.push({ assistant: 'Hello.' });
    await converse().agentConverse('Hello there.');
    const typed = stored.find(t => t.role === 'user');
    // A later context (no turn of its own) is sent it as typed, and the answer as it was shown.
    const later = await filterAndConvertTurns(new Set());
    expect(later.map(m => m.user_message ?? m.content)).toEqual(['Hello there.', 'Hello.']);
    expect(typed._masked).toBeNull();
    expect(changeTurns).toHaveBeenCalledWith({ update: [expect.objectContaining({ _id: typed._id, _masked: null })] });
  });
});

describe('a turn stored before masked forms (an earlier version)', () => {
  // An answer the earlier version stored as shown, with the code its session's context restored, and no masked form.
  const legacy = () => [
    { role: 'user', content: 'chat_converse', user_message: QUESTION, time_stamp: 'then', _id: 'old-u', _type: 'normal' },
    { role: 'assistant', content: `It is ${VALUE}.`, _id: 'old-a', _type: 'normal' },
  ];

  it('is never sent to the first turn after the update: a note that it is not available goes in its place', async () => {
    stored = legacy();
    ctx.persistedTurns = stored;
    replies.push({ assistant: 'Done.' });
    await converse().agentConverse('Show it again.');
    const first = sends.at(-1);
    expect(first.body).not.toContain(VALUE);
    expect(first.body).not.toContain(QUESTION);
    expect(first.sent.filter(m => m.role !== 'system').map(m => m.user_message ?? m.content).slice(0, 3))
      .toEqual(['(an earlier message, not available)', '(an earlier message, not available)', 'Show it again.']);
  });
});

describe('a turn the filter never ran on', () => {
  it.each([
    ['AI is off', () => { optOut = true; }, 'AI is off. '],
    ['the filter config cannot be read', () => { sessionFails = true; }, 'privacy stopped'],
  ])('shows why when %s, sends nothing and keeps no masked form for the message', async (_, arrange, why) => {
    arrange();
    await converse().agentConverse('Hello there.');
    expect(sends).toHaveLength(0);
    expect(shown[0]).toBe(why);
    expect(stored.find(t => t.role === 'user')).not.toHaveProperty('_masked');
    expect(changeTurns).not.toHaveBeenCalled();
  });
});

describe('the masked form', () => {
  const restore = engine.restore;
  const context = new loopModule.PrivacySessionContext(engine).context;

  it('writes each carried placeholder as its bare kind, a site link without its site, after the cut-token trim', () => {
    const loop = new PrivacyToolLoop(TEXT_READER, PrivacyLoopScope.session({ engine, context }));
    const sent = JSON.stringify(loop.prepare({ messages: [{ role: 'user', content: `${MAIL} Reset: https://example.com/reset?token=Zq81kLm29xYv44Pq` }] }).messages);
    const [code] = sent.match(CODE);
    const [link] = sent.match(/\[LINK_[a-z0-9]+(?: [^\]]+)?\]/);
    const carried = new PrivacyCarried(loop.carried.placeholders, context);
    expect(restore.maskText(`Code ${code}, link ${link}, again ${code} [CODE_`, carried)).toBe('Code [CODE], link [LINK], again [CODE] ');
    // A placeholder this chain did not carry is not one of its values and is left as written (the check refuses it).
    expect(restore.maskText('[CODE_zz9]', carried)).toBe('[CODE_zz9]');
  });

  it('is what a flagged text answer carries beside its restored one; a bare kind repeated later is ordinary text', () => {
    const loop = new PrivacyToolLoop(TEXT_READER, PrivacyLoopScope.session({ engine, context: new PrivacySessionContext(engine).context }));
    const [code] = JSON.stringify(loop.prepare({ messages: [{ role: 'user', content: MAIL }] }).messages).match(CODE);
    const out = loop.restored({ assistant: `It is ${code}.` });
    expect(out).toMatchObject({ assistant: `It is ${VALUE}.`, assistant_masked: 'It is [CODE].' });
    // A fresh session's answer that repeats the bare kind resolves as it is.
    const fresh = new PrivacyToolLoop(TEXT_READER, PrivacyLoopScope.session(new PrivacySessionContext(engine)));
    fresh.prepare({ messages: [{ role: 'assistant', content: out.assistant_masked }, { role: 'user', content: 'Again?' }] });
    expect(fresh.restored({ assistant: 'It was [CODE].' }).assistant).toBe('It was [CODE].');
  });
});

describe('the KB update', () => {
  it('sends each stored turn in its masked form, and leaves out a turn stored before masked forms', async () => {
    const bodies = [];
    const turns = [
      // A user message whose value its session hid on another text's cue: sent in its masked form. First, so no cue
      // later in the update's text can hide the value.
      { role: 'user', _id: 'u0', content: 'chat_converse', user_message: `Is ${VALUE} still valid?`, _masked: 'Is [CODE] still valid?' },
      { role: 'assistant', _id: 'a0', content: 'Yes.', _masked: null },
      { role: 'user', _id: 'u1', content: QUESTION, _masked: null },
      { role: 'assistant', _id: 'a1', content: VALUE, _masked: '[CODE]' },
      // Stored before masked forms (no `_masked`): it may hold a value only its own context could see, so it is left out.
      { role: 'user', _id: 'u2', content: 'chat_converse', user_message: 'Thanks', time_stamp: 'then' },
      { role: 'assistant', _id: 'a2', content: `You are welcome, ${VALUE}.` },
      // Turns that carried no value (`_masked: null`): sent as they are.
      { role: 'user', _id: 'u3', content: 'Bye', _masked: null },
      { role: 'assistant', _id: 'a3', content: 'Bye.', _masked: null },
    ];
    const d = await new BulletDevice('A', new DeviceStore(), new BulletRelay(), {
      files: ['agent/modules/knowledgebase.js', 'agent/modules/gregorianDate.js'],
      stubs: {
        'agent/modules/llm.js': {
          sendChat: async (messages) => {
            // The real sendChat gives a request with no loop a fresh single one.
            const loop = new PrivacyToolLoop(TEXT_READER, PrivacyLoopScope.single(engine));
            bodies.push(JSON.stringify(loop.prepare({ messages }).messages));
            return { refined_kb: '- Fact' };
          },
          processJSONResponse: JSON.parse,
        },
        'agent/modules/chatHistoryQueue.js': { addChatToQueue: async () => '', getUnrememberedSessions: async () => [], markSessionsAsRemembered: async () => {} },
        'chat/modules/helpers.js': { formatTimestampForAgent: () => 'now', renderToPlainText: async (text) => text },
        'chat/modules/persistentChatStore.js': {
          loadTurns: async () => turns, loadMeta: async () => ({}), getTurnsAfterCursor: (all) => all,
          advanceCursor() {}, saveMeta() {}, indexTurnToFTS: async () => {}, laterText,
        },
        'agent/modules/utils.js': { log() {}, normalizeUnicode: (text) => text, saveChatLog() {} },
        'agent/modules/kbReminderGenerator.js': { generateKBReminders: async () => {} },
      },
    }).start();
    d.realm.context.browser.runtime.sendMessage = async () => {};
    await d.realm.require('agent/modules/knowledgebase.js').periodicKbUpdate({ skipTimeGuard: true });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toContain(VALUE);
    expect(bodies[0]).not.toContain('Thanks');
    expect(bodies[0]).not.toContain('You are welcome');
    expect(bodies[0]).toContain('[AGENT]: [CODE]');
    expect(bodies[0]).toContain('[USER]: Is [CODE] still valid?');
    expect(bodies[0]).toContain('[USER]: Bye');
    expect(bodies[0]).toContain('[AGENT]: Bye.');
  });
});
