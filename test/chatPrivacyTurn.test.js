/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A chat turn's privacy chain, run as written in converse.js and init.js (the functions extracted, their collaborators
// stubbed): one filter context per chat session, a new one after a session break, a cut-off turn resumed on its own
// chain, an empty-response retry that keeps the chain only with the turn's conversation state, and a privacy stop shown
// as its own error with no Retry and no resume. The send is stubbed; what it would send is what the turn's real loop
// prepares.

import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TEST_KEY } from "./helpers/privacyFilter.js";

globalThis.browser = {
  storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) }, onChanged: { addListener: vi.fn() } },
  runtime: { getManifest: () => ({ version: '1.0.0' }), onMessage: { addListener: vi.fn() } },
};

// The reasoning store, in memory.
const { idbRows } = vi.hoisted(() => ({ idbRows: new Map() }));
vi.mock('../agent/modules/idbStorage.js', async (importOriginal) => ({
  ...(await importOriginal()),
  get: vi.fn(async (keys) => Object.fromEntries([keys].flat().filter((key) => idbRows.has(key)).map((key) => [key, structuredClone(idbRows.get(key))]))),
  set: vi.fn(async (rows) => { for (const [key, value] of Object.entries(rows)) idbRows.set(key, structuredClone(value)); }),
}));

const { experimentFunctions } = await import('./helpers/experimentFunctions.js');
const { PrivacyEngine, TEXT_READER } = await import('../agent/modules/privacyFilter/exchange.js');
const { providerFailure } = await import('../chat/modules/providerFailure.js');
const loopModule = await import('../agent/modules/privacyLoop.js');
const { PRIVACY_REFUSED, PrivacyLoopScope, PrivacySessionContext, PrivacyToolLoop, privacyRefusal } = loopModule;
const { config } = await import('./helpers/privacyFilter.js');
const { ROUND_TRIP_KINDS, PLACEHOLDER } = await import('./helpers/privacyRoundTripKinds.js');

const resolve = path => new URL(`../${path}`, import.meta.url);
const CODE = /\[CODE_[a-z0-9]+\]/;
const CODE_TEXT = 'Your verification code is 482193.';
const IOS_STOPPED = 'This answer was stopped to keep private details safe. Anything already done in this turn stands.';
const engine = new PrivacyEngine(config, TEST_KEY);

let ctx;
let sends;
let replies;
let systemBubbles;
let sessionContexts;
let configUnreadable;
let agentBubbles;
const streamText = vi.fn(async () => {});
const saveThinking = vi.fn(async () => {});
const appendTurn = vi.fn(async () => ({ evictedTurns: [] }));
const logged = [];
const executeToolByName = vi.fn();

/** The send: records each call, what its loop prepares (the request as it would go), and answers the next reply. An
 * answer comes with its stored form as sendChat gives it: an unflagged answer's is the answer with no entries. */
const sendChat = vi.fn(async (messages, options) => {
  const call = { messages: structuredClone(messages), options };
  sends.push(call);
  call.sent = options.privacyLoop.prepare({ messages }).messages;
  const reply = replies.shift();
  const answer = typeof reply === 'function' ? reply(call) : reply;
  if (typeof answer?.assistant === 'string' && !answer.assistant_encoded) return { ...answer, assistant_encoded: { text: answer.assistant, values: [] } };
  return answer;
});

function bubble() {
  const classes = new Set();
  return { classList: { add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c) }, remove: vi.fn(), textContent: '' };
}

function appendSystemBubble() {
  const content = { textContent: '', appendChild: vi.fn() };
  const systemBubble = { content, querySelector: () => content, remove: vi.fn() };
  systemBubbles.push(systemBubble);
  return systemBubble;
}

const container = { querySelectorAll: () => [] };
const window = {};

const converse = (names = ['getAgentResponse', 'resumeInterruptedTurn', 'retryLastMessage'], more = {}) => experimentFunctions(resolve('chat/modules/converse.js'), names, {
  document: { getElementById: () => container, createElement: () => ({ style: {}, addEventListener() {} }) },
  window,
  setTimeout,
  AbortController,
  DOMException,
  PRIVACY_STOPPED_MESSAGE: 'privacy stopped (the constant)',
  createNewAgentBubble: async (label) => {
    const made = bubble();
    made.label = label;
    if (ctx.awaitingPid || ctx.activePid || ctx.activeToolCallId) made.classList.add('tool'); // as chat.js marks it
    agentBubbles.push(made);
    return made;
  },
  appendSystemBubble,
  agentConverse: vi.fn(),
  streamText,
  saveThinking,
  updateConversationTokenUsage: () => {},
  appendTurn,
  generateTurnId: () => `t${Date.now()}`,
  indexTurnToFTS: async () => {},
  ...more,
}, {
  '../../agent/modules/llm.js': { sendChat, sendChatLoop: (scope, reader) => new PrivacyToolLoop(reader, scope) },
  '../../agent/modules/privacyFilter/exchange.js': { TEXT_READER },
  '../../agent/modules/privacyLoop.js': {
    ...loopModule,
    bundledSessionContext: async () => {
      if (configUnreadable) throw Object.assign(new Error('unreadable'), { code: 'invalidConfig' });
      const session = new PrivacySessionContext(engine);
      sessionContexts.push(session);
      return session;
    },
  },
  '../../agent/modules/utils.js': { log: (message) => { logged.push(String(message)); }, saveChatLog: () => {}, saveToolCallLog: async () => {} },
  './providerFailure.js': { providerFailure },
  './chatConfig.js': { CHAT_SETTINGS: { llmEmptyResponseMaxRetries: 2, toolBubbleFadeMs: 0 } },
  './context.js': { get ctx() { return ctx; } },
  './privacySettings.js': { getPrivacyOptOutAllAiEnabled: async () => false, PRIVACY_OPT_OUT_ERROR_MESSAGE: 'AI is off.' },
  './toolCollapse.js': { isToolCollapseEnabled: () => false, finalizeToolGroup: async () => {} },
  '../../chatlink/modules/core.js': { isChatLinkMessage: () => false, relayStatusMessage: async () => {} },
  '../tools/core.js': { executeToolByName, getToolActivityLabel: async () => '', isServerSideTool: () => false },
  './idTranslator.js': { cleanupEvictedIds: () => {}, collectTurnRefs: () => [], registerTurnRefs: () => {}, unregisterTurnRefs: () => {} },
  './storedSnapshot.js': { storedSnapshot: async (text) => `<p>${text}</p>` },
});

const sessionBreak = () => experimentFunctions(resolve('chat/modules/init.js'), ['_insertSessionBreak'], {
  generateTurnId: () => `b${Date.now()}`, changeTurns: async () => {}, loadTurns: async () => [], saveMeta: () => {},
}, {
  './context.js': { get ctx() { return ctx; } },
  '../../agent/modules/utils.js': { log: () => {} },
})._insertSessionBreak;

const taskResultBubble = () => experimentFunctions(resolve('chat/modules/init.js'), ['insertTaskResultBubble'], {
  cleanupEvictedIds: () => {}, enforceBudget: () => [], streamText,
  createNewAgentBubble: async () => {
    const made = bubble();
    agentBubbles.push(made);
    return made;
  },
}, {
  './context.js': { get ctx() { return ctx; } },
  '../../agent/modules/utils.js': { log: () => {} },
}).insertTaskResultBubble;

const user = content => ({ role: 'user', content });

/** A turn whose email holds a value, answered without it, its reasoning naming it twice with no cue; and the same chat
 * opened again on a new session, the email gone, its history built from what was stored. */
function savedReasoningHelpers() {
  const keyedReasoning = async ({ emailText, viaTool }) => {
    const { getAgentResponse } = converse();
    ctx.chatMeta = {};
    ctx.agentConverseMessages = [{ role: 'system', content: 'system_prompt_agent' }, user(viaTool ? 'read my last email' : emailText)];
    let restored;
    replies.push((call) => {
      const loop = call.options.privacyLoop;
      const sent = viaTool
        ? loop.round([emailText], loop.recorder())
        : call.sent;
      const p = JSON.stringify(sent).match(PLACEHOLDER)[0];
      restored = loop.restored({ assistant: 'I checked it.', thinking: `First ${p} came up. Then I compared ${p} again.` });
      return restored;
    });
    await getAgentResponse(ctx.agentConverseMessages);
    const turn = appendTurn.mock.calls.map(([turn]) => turn).find((turn) => turn.role === 'assistant');
    return { restored, stored: { turn, thinking: saveThinking.mock.calls.at(-1)?.[1] } };
  };
  const resumedChat = async ({ turn, thinking }) => {
    const store = await import('../chat/modules/persistentChatStore.js');
    const { getAgentResponse } = converse();
    ctx.privacySession = null;
    replies.push({ assistant: 'Noted.' });
    await store.saveThinking(turn._id, thinking);
    ctx.agentConverseMessages = [{ role: 'system', content: 'system_prompt_agent' }, ...await store.turnsToLLMMessages([turn]), user('thanks')];
    sends = [];
    await getAgentResponse(ctx.agentConverseMessages);
    expect(sends).toHaveLength(1);
    return { sent: JSON.stringify(sends[0].sent), thinking: sends[0].sent[1].thinking };
  };
  return { keyedReasoning, resumedChat };
}
const codeOf = messages => JSON.stringify(messages).match(CODE)[0];

beforeEach(() => {
  ctx = { agentConverseMessages: [{ role: 'system', content: 'system_prompt_agent' }, user(CODE_TEXT)], persistedTurns: [], privacySession: null, resumeState: null, canRetry: false };
  sends = [];
  replies = [];
  systemBubbles = [];
  sessionContexts = [];
  configUnreadable = false;
  agentBubbles = [];
  sendChat.mockClear();
  streamText.mockClear();
  saveThinking.mockClear();
  appendTurn.mockClear();
  logged.length = 0;
  executeToolByName.mockReset();
});

describe("a chat turn's privacy chain", () => {
  it('filters every turn of a chat session on one context, and the session after a break on a new one', async () => {
    const { getAgentResponse } = converse();
    replies.push({ assistant: 'Noted.' }, { assistant: 'Again.' }, { assistant: 'New.' });
    await getAgentResponse(ctx.agentConverseMessages);
    // An answered turn keeps its bubble (the control for the stop's removal).
    expect(agentBubbles[0].remove).not.toHaveBeenCalled();
    ctx.agentConverseMessages.push({ role: 'assistant', content: 'Noted.' }, user(`Again: ${CODE_TEXT}`));
    await getAgentResponse(ctx.agentConverseMessages);
    expect(sessionContexts).toHaveLength(1);
    expect(sends[1].options.privacyLoop).not.toBe(sends[0].options.privacyLoop);
    expect(sends[1].options.privacyLoop.context).toBe(sends[0].options.privacyLoop.context);
    expect(codeOf(sends[1].sent.at(-1))).toBe(codeOf(sends[0].sent));
    expect(JSON.stringify(sends.map(s => s.sent))).not.toContain('482193');

    await sessionBreak()({});
    expect(ctx.privacySession).toBeNull();
    await getAgentResponse(ctx.agentConverseMessages);
    expect(sessionContexts).toHaveLength(2);
    expect(sends[2].options.privacyLoop.context).toBe(sessionContexts[1].context);
    expect(sends[2].options.privacyLoop.context).not.toBe(sends[0].options.privacyLoop.context);
  });

  it('resends a stored answer from an earlier session with its own id carried, and never its entries', async () => {
    const { keyedId } = await import('../agent/modules/privacyFilter/keyedId.js');
    const { turnToLLMMessage } = await import('../chat/modules/persistentChatStore.js');
    // An id made under another key (an earlier device's): carried only because the stored turn holds its entry.
    const id = keyedId(TEST_KEY.map((byte) => byte ^ 0x5a), 'CODE', '482193', config.id);
    const storedTurn = { _id: 'old', role: 'assistant', content: `Your code is [CODE_${id}].`, values: [{ kind: 'CODE', id, value: '482193' }] };
    const { getAgentResponse } = converse();
    replies.push({ assistant: 'Noted.' });
    ctx.agentConverseMessages = [{ role: 'system', content: 'system_prompt_agent' }, user('what was it?'), turnToLLMMessage(storedTurn), user('thanks')];
    await getAgentResponse(ctx.agentConverseMessages);
    const sent = JSON.stringify(sends[0].sent);
    expect(sent).toContain(`[CODE_${id}]`);
    expect(sent).not.toContain('482193');
    expect(sends[0].sent.some((message) => 'values' in message)).toBe(false);
  });

  it('sends a stored answer carrying another device\'s id for a value an earlier request of the session sent bare', async () => {
    const { keyedId } = await import('../agent/modules/privacyFilter/keyedId.js');
    const { turnToLLMMessage } = await import('../chat/modules/persistentChatStore.js');
    const id = keyedId(TEST_KEY.map((byte) => byte ^ 0x5a), 'CODE', '482193', config.id);
    const { getAgentResponse } = converse();
    replies.push({ assistant: 'Noted.' }, { assistant: 'Again.' });
    // The session's first request sends the value bare (the user typed it).
    await getAgentResponse(ctx.agentConverseMessages);
    // The window rebuilt from storage: a stored answer from another device holds the same value under its own id.
    const storedTurn = { _id: 'old', role: 'assistant', content: `Your code is [CODE_${id}].`, values: [{ kind: 'CODE', id, value: '482193' }] };
    ctx.agentConverseMessages = [...ctx.agentConverseMessages, turnToLLMMessage(storedTurn), user('thanks')];
    await getAgentResponse(ctx.agentConverseMessages);
    expect(sends).toHaveLength(2);
    expect(systemBubbles).toHaveLength(0);
    const sent = JSON.stringify(sends[1].sent);
    expect(sent).toContain(`[CODE_${id}]`);
    expect(sent).not.toContain('482193');
  });

  it.each([
    ['a lost connection', { err: 'SSE stream failed: Failed to fetch' }, 'Connection lost. Please retry later.'],
    ['the rate limit', { err: 'Too many requests.', rate_limited: true }, 'Too many requests.'],
  ])('resumes a turn cut off by %s on its own chain: its messages as sent, a nudge pushed since filtered as new text', async (_name, answer, said) => {
    const { getAgentResponse, retryLastMessage } = converse();
    replies.push({ ...answer, connection_lost: true, resume_conversation_state: { round: 2 } }, { assistant: 'Done.' });
    await getAgentResponse(ctx.agentConverseMessages);
    expect(systemBubbles.map(({ content }) => content.textContent)).toEqual([said]);
    const turnLoop = sends[0].options.privacyLoop;
    expect(ctx.resumeState).toEqual({ conversationState: { round: 2 }, privacyLoop: turnLoop });
    expect(ctx.canRetry).toBe(true);

    ctx.agentConverseMessages.push({ role: 'assistant', content: 'Welcome back. Your verification code is 771234.' });
    await retryLastMessage();
    const [first, resumed] = sends;
    expect(resumed.options.privacyLoop).toBe(turnLoop);
    expect(resumed.options.conversation_state).toEqual({ round: 2 });
    expect(resumed.sent.slice(0, 2)).toEqual(first.sent);
    expect(resumed.sent[2].content).toMatch(/^Welcome back\. Your verification code is \[CODE_[a-z0-9]+\]\.$/);
    expect(ctx.resumeState).toBeNull();
  });

  it('shows a task result that arrives while a cut-off turn waits, and resumes the turn without a copy of it', async () => {
    const { getAgentResponse, retryLastMessage } = converse();
    replies.push({ connection_lost: true, resume_conversation_state: { round: 2 } }, { assistant: 'Done.' });
    await getAgentResponse(ctx.agentConverseMessages);
    const turnLoop = sends[0].options.privacyLoop;

    // A task's answer gives a code bare (its cue was in the task run's own texts).
    ctx.chatMeta = {};
    const shown = '**Scheduled Task** _(Mondays at 09:00)_\n\n771234';
    const taskTurn = { role: 'assistant', _id: 'task1', _type: 'task_result', content: shown };
    await taskResultBubble()(shown, [taskTurn]);
    expect(agentBubbles.at(-1).classList.contains('task-result')).toBe(true);
    expect(streamText).toHaveBeenLastCalledWith(agentBubbles.at(-1), shown);
    expect(ctx.persistedTurns).toContain(taskTurn);

    await retryLastMessage();
    const [first, resumed] = sends;
    // The turn resumes on its own chain with its messages as sent, and the result's real text does not go with it; the
    // next send rebuilds the history from the stored turns, where the result is.
    expect(resumed.options.privacyLoop).toBe(turnLoop);
    expect(JSON.stringify(resumed.sent)).not.toContain('771234');
    expect(resumed.sent).toEqual(first.sent);
    expect(ctx.resumeState).toBeNull();
  });

  it("retries an empty answer on the turn's chain only when it carries the turn's conversation state", async () => {
    const { getAgentResponse } = converse();
    const ownLoop = new PrivacyToolLoop(TEXT_READER, PrivacyLoopScope.session(new PrivacySessionContext(engine)));
    replies.push({ assistant: '' }, { assistant: 'Done.' });
    await getAgentResponse(ctx.agentConverseMessages, 0, null, { round: 3 }, ownLoop);
    expect(sends.map(s => s.options.privacyLoop)).toEqual([ownLoop, ownLoop]);
    expect(sends.map(s => s.options.conversation_state)).toEqual([{ round: 3 }, { round: 3 }]);

    sends = [];
    replies.push({ assistant: '' }, { assistant: 'Done.' });
    await getAgentResponse(ctx.agentConverseMessages);
    expect(sends).toHaveLength(2);
    expect(sends[1].options.privacyLoop).not.toBe(sends[0].options.privacyLoop);
    expect(sends[1].options.privacyLoop.context).toBe(sends[0].options.privacyLoop.context);
  });

  it.each([
    ['the filter stops the turn', () => { replies.push(privacyRefusal({ code: 'frozenPrefix' })); }, 1],
    ['the config cannot be read', () => { configUnreadable = true; }, 0],
  ])('shows a privacy stop (%s) as its own error, with no Retry and no resume', async (_name, arrange, sent) => {
    const { getAgentResponse } = converse();
    arrange();
    ctx.canRetry = true;
    await getAgentResponse(ctx.agentConverseMessages);
    expect(sendChat).toHaveBeenCalledTimes(sent);
    expect(systemBubbles).toHaveLength(1);
    expect(systemBubbles[0].content.textContent).toBe('privacy stopped (the constant)');
    expect(systemBubbles[0].content.appendChild).not.toHaveBeenCalled();
    expect(ctx.canRetry).toBe(false);
    expect(ctx.resumeState).toBeNull();
    expect(ctx.agentConverseMessages.at(-1)).toEqual({ role: 'system', content: 'privacy stopped (the constant)' });
    // The turn's "Thinking..." bubble goes; the stop message stands alone.
    expect(agentBubbles).toHaveLength(1);
    expect(agentBubbles[0].remove).toHaveBeenCalled();
  });

  // The send restores the answer on the turn's own loop, as sendChat does; the turn shows, keeps and stores what it gets.
  it.each(ROUND_TRIP_KINDS)('shows, keeps and stores a $kind value the answer writes back with the exact original', async ({ text, original }) => {
    const { getAgentResponse } = converse();
    ctx.agentConverseMessages = [{ role: 'system', content: 'system_prompt_agent' }, user(text)];
    ctx.chatMeta = {};
    replies.push((call) => {
      const p = JSON.stringify(call.sent).match(PLACEHOLDER)[0];
      return call.options.privacyLoop.restored({ assistant: `Yes, ${p}.`, thinking: `Checked ${p}.` });
    });
    await getAgentResponse(ctx.agentConverseMessages);
    expect(JSON.stringify(sends[0].sent)).not.toContain(JSON.stringify(original).slice(1, -1));
    expect(streamText.mock.calls.at(-1)[1]).toBe(`Yes, ${original}.`);
    expect(ctx.agentConverseMessages.at(-1)).toMatchObject({ role: 'assistant', content: `Yes, ${original}.`, thinking: `Checked ${original}.` });
    // The stored turn keeps the answer encoded, the value as its keyed id, with the entry beside it.
    const stored = appendTurn.mock.calls.map(([turn]) => turn).find((turn) => turn.role === 'assistant');
    expect(stored?.content).toMatch(/^Yes, \[[A-Z]+_[0-9a-z]{10}( [^\]]+)?\]\.$/);
    expect(stored.content).not.toContain(original);
    expect(engine.decode(stored.content, stored.values)).toBe(`Yes, ${original}.`);
    // Its display snapshot is rendered from the stored text: the id, never the value (shown decoded, storedSnapshot.js).
    expect(stored._rendered).toBe(`<p>${stored.content}</p>`);
    // The saved reasoning is kept the same way: its id in place, the entry beside it.
    const savedThinking = saveThinking.mock.calls.at(-1)?.[1];
    expect(savedThinking.text).toMatch(/^Checked \[[A-Z]+_[0-9a-z]{10}( [^\]]+)?\]\.$/);
    expect(savedThinking.text).not.toContain(original);
    expect(engine.decode(savedThinking.text, savedThinking.values)).toBe(`Checked ${original}.`);
  });

  // The value's cue stands only in the email the turn read, which is not part of a later request: the saved reasoning
  // names the value with no cue beside it, so only its own entry can keep it hidden. All of the reasoning is sent.
  describe.each([
    ['a 6-digit code', 'Your verification code is 482193.', '482193'],
    ['a card number', 'Card number: 4111 1111 1111 1111, expires soon.', '4111 1111 1111 1111'],
  ])('saved reasoning naming %s from an email', (_name, emailText, value) => {
    const { keyedReasoning, resumedChat } = savedReasoningHelpers();

    it('is sent back whole, with the value hidden, in a chat opened again', async () => {
      const shown = await keyedReasoning({ emailText, viaTool: false });
      const { sent, thinking } = await resumedChat(shown.stored);
      expect(shown.restored.thinking).toBe(`First ${value} came up. Then I compared ${value} again.`);
      expect(sent).not.toContain(value);
      expect(thinking).toMatch(/^First \[[A-Z]+_[0-9a-z]{10}( [^\]]+)?\] came up\. Then I compared \[[A-Z]+_[0-9a-z]{10}( [^\]]+)?\] again\.$/);
    });

    it('is sent back whole, with the value hidden, when a tool read the email', async () => {
      const shown = await keyedReasoning({ emailText, viaTool: true });
      const { sent, thinking } = await resumedChat(shown.stored);
      expect(sent).not.toContain(value);
      expect(thinking).toMatch(/^First \[.+\] came up\. Then I compared \[.+\] again\.$/);
    });
  });

  it('saves reasoning that cannot be shown, so a later request still carries it', async () => {
    const { getAgentResponse } = converse();
    ctx.chatMeta = {};
    replies.push((call) => call.options.privacyLoop.restored({ assistant: 'Done.', thinking: 'About [CODE_zz9zz].' }));
    await getAgentResponse(ctx.agentConverseMessages);
    expect(saveThinking.mock.calls.at(-1)?.[1]).toEqual({ text: 'About [CODE_zz9zz].', values: [] });
  });

  it('keeps Retry for any other error', async () => {
    const { getAgentResponse } = converse();
    replies.push({ err: 'Server error' });
    await getAgentResponse(ctx.agentConverseMessages);
    expect(systemBubbles[0].content.appendChild).toHaveBeenCalled();
    expect(ctx.canRetry).toBe(true);
    expect(PRIVACY_REFUSED in { err: 'Server error' }).toBe(false);
  });

  // #576: the answer of a turn the user's own AI provider refused, as the backend sends it.
  const refusal = (error_code, error_detail) => ({ assistant: null, token_usage: null, error: null, byok_routed: true, byok_provider: 'openai', byok_tier: 'interactive', error_code, error_detail });
  const said = () => systemBubbles.map(({ content }) => content.appendChild.mock.calls.map(([el]) => el.textContent.trim()));

  it.each([
    ['byok_key_rejected', 'Incorrect API key provided: ab*****yz.', "Your AI provider refused your API key. Check it in TabMail's settings, under API Keys."],
    ['byok_rate_limited', 'You exceeded your current quota.', "Your AI provider couldn't answer this request."],
    ['byok_other', 'Unknown model.', "Your AI provider couldn't answer this request."],
  ])("asks once and shows the provider's reason with a Retry when it answers %s (#576)", async (code, reason, kept) => {
    const { getAgentResponse } = converse();
    replies.push(refusal(code, JSON.stringify({ error: { message: reason, type: 'synthetic' } })));
    await getAgentResponse(ctx.agentConverseMessages);
    expect(sends).toHaveLength(1);
    expect(said()).toEqual([[`${kept} It said: ${reason}`, 'Retry']]);
    expect(agentBubbles[0].remove).toHaveBeenCalled();
    expect(ctx.canRetry).toBe(true);
    // The provider's text can repeat part of the key: it is shown, never kept in the conversation or logged.
    expect(ctx.agentConverseMessages.at(-1)).toEqual({ role: 'system', content: kept });
    expect(JSON.stringify(ctx.agentConverseMessages)).not.toContain(reason);
    expect(logged.join('\n')).not.toContain(reason);
  });

  it('asks again while the provider is down, and shows its reason once the retries run out (#576)', async () => {
    const { getAgentResponse } = converse();
    const down = () => refusal('byok_provider_down', '{"error":{"message":"Overloaded"}}');
    replies.push(down(), { assistant: 'Done.' });
    await getAgentResponse(ctx.agentConverseMessages);
    expect(sends).toHaveLength(2);
    expect(systemBubbles).toHaveLength(0);

    sends = [];
    replies.push(down(), down(), down());
    await getAgentResponse(ctx.agentConverseMessages);
    expect(sends).toHaveLength(3);
    expect(said()).toEqual([["Your AI provider couldn't answer this request. It said: Overloaded", 'Retry']]);
  });

  it('still retries an empty answer without a code, then says so', async () => {
    const { getAgentResponse } = converse();
    replies.push({ assistant: null }, { assistant: null }, { assistant: null });
    await getAgentResponse(ctx.agentConverseMessages);
    expect(sends).toHaveLength(3);
    expect(said()).toEqual([['Failed to get response after 2 retries.', 'Retry']]);
  });

  it("says what iOS says when the privacy filter stops a turn", () => {
    const source = readFileSync(resolve('chat/modules/converse.js'), 'utf8');
    expect(source).toContain(`const PRIVACY_STOPPED_MESSAGE = ${JSON.stringify(IOS_STOPPED)};`);
  });
});

// A tool's error text quotes what it was asked for (a reminder's or a task's words, restored on the device), and the
// chat window logs a failed tool at error level, which every build writes. The log line names the tool and the
// error's length; the error itself goes back to the model unchanged.
describe("a chat tool's error text stays out of the log", () => {
  const ERROR = "No reminder found matching 'quillfeather renewal'.";
  it.each([
    ['an error with no ok field', { error: ERROR }],
    ['an error with ok false', { ok: false, error: ERROR }],
  ])('%s', async (_name, result) => {
    const { getAgentResponse } = converse();
    executeToolByName.mockResolvedValueOnce(result);
    let returned;
    replies = [(call) => (async () => {
      returned = await call.options.onToolExecution([{ id: 'call_1', function: { name: 'reminder_del', arguments: JSON.stringify({ text: 'quillfeather renewal' }) } }], null, undefined);
      return { assistant: 'Done.', assistant_encoded: { text: 'Done.', values: [] } };
    })()];

    await getAgentResponse(ctx.agentConverseMessages);

    expect(executeToolByName).toHaveBeenCalledTimes(1);
    // Non-vacuous: the error reaches the model with its words, and the failure was logged.
    expect(JSON.stringify(returned)).toContain('quillfeather');
    expect(logged.some((message) => message.includes('Tool reminder_del returned an error'))).toBe(true);
    expect(logged.filter((message) => message.includes('quillfeather'))).toEqual([]);
  });
});

// Stop can come while a tool is still looking something up. The tool that would then ask the user (askBeforeSaving, the
// real one here) must not make the chat wait for a call of a turn that is over, also when the next turn has begun.
describe('a tool still at work when Stop is pressed', () => {
  it('asks nothing, and the chat waits for nothing', async () => {
    const { ctx: chat } = await import('../chat/modules/context.js');
    const { askBeforeSaving } = await import('../chat/modules/saveConfirm.js');
    const { getAgentResponse } = converse();
    const save = vi.fn();
    Object.assign(chat, ctx);
    ctx = chat;
    executeToolByName.mockImplementationOnce(async (name, _args, options) => {
      window.currentChatAbortController.abort();
      window.currentChatAbortController = new AbortController();
      Object.assign(ctx, { activePid: null, activeToolCallId: null });
      return askBeforeSaving(name, options, { title: '', lines: [], question: '', done: '' }, save);
    });
    let returned;
    replies = [(call) => (async () => {
      returned = await call.options.onToolExecution([{ id: 'call_1', function: { name: 'kb_add', arguments: '{}' } }], null, undefined);
      return { assistant: 'Done.', assistant_encoded: { text: 'Done.', values: [] } };
    })()];

    await getAgentResponse(ctx.agentConverseMessages);

    expect(executeToolByName).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(returned)).toContain('nothing was saved');
    expect(ctx.activePid).toBeNull();
    expect(ctx.fsmSessions).toEqual({});
    expect(ctx.fsmWaiters).toEqual({});
    expect(save).not.toHaveBeenCalled();
  });
});

// A stopped turn whose request or tool is still running ends after the next turn has begun.
describe('a stopped turn that ends late', () => {
  // Whole turns, as the send button starts them. Stop is pressed as chat.js does it: abort, then Send mode.
  function wholeTurns() {
    window.setChatMode = vi.fn();
    vi.spyOn(container, 'querySelectorAll').mockImplementation(() => agentBubbles.filter((made) => made.classList.contains('tool') && !made.remove.mock.calls.length));
    const { agentConverse } = converse(['agentConverse', 'awaitUserInput', 'getAgentResponse'], {
      consumePendingNudge: () => null, filterAndConvertTurns: async () => [], getUserKBPrompt: async () => ({ text: '' }), buildReminderList: async () => ({ reminders: [] }),
      resetToolPaginationSessions: () => {}, formatTimestampForAgent: () => '',
    });
    return agentConverse;
  }
  const mode = () => window.setChatMode.mock.calls.at(-1)?.[0];
  const held = () => [window.currentChatAbortController, window.onServerToolExecutionsStarted, window.onServerToolExecutionStatus, window.onServerToolExecutionsCompleted];
  const DONE = { assistant: 'Done.', assistant_encoded: { text: 'Done.', values: [] } };
  afterEach(() => { vi.restoreAllMocks(); delete window.setChatMode; });

  it.each([['its request', false], ['a tool of its own', true]])('through %s, leaves the next turn its Stop, its open card and its bubbles', async (_, inTool) => {
    const agentConverse = wholeTurns();
    const late = Promise.withResolvers();
    const next = Promise.withResolvers();
    executeToolByName.mockImplementationOnce(() => late.promise);
    replies = [async (call) => {
      if (inTool) await call.options.onToolExecution([{ id: 'call_1', function: { name: 'inbox_read', arguments: '{}' } }], null, undefined);
      else await late.promise;
      return { err: 'User cancelled' };
    }, () => next.promise];

    const stopped = agentConverse('first');
    await vi.waitFor(() => expect(sends).toHaveLength(1));
    const [thinking] = agentBubbles;
    if (inTool) await vi.waitFor(() => expect(executeToolByName).toHaveBeenCalledTimes(1));
    window.currentChatAbortController.abort();
    window.setChatMode('send');

    window.setChatMode('stop');
    const running = agentConverse('second');
    await vi.waitFor(() => expect(sends).toHaveLength(2));
    await window.onServerToolExecutionsStarted([{ execution_id: 'e2', display_label: 'Searching', tool_name: 'web_search' }]);
    const searching = agentBubbles.at(-1);
    const before = held();
    Object.assign(ctx, { activeToolCallId: 'call_2', awaitingPid: 'call_2' });
    late.resolve({ ok: true });
    await stopped;

    expect(before.every(Boolean)).toBe(true);
    expect(held()).toEqual(before);
    expect(window.currentChatAbortController).toBe(sends[1].options.abortController);
    expect(mode()).toBe('stop');
    expect(ctx.awaitingPid).toBe('call_2');
    expect(ctx.activeToolCallId).toBe('call_2');
    expect(thinking.remove).toHaveBeenCalled();
    expect(searching.remove).not.toHaveBeenCalled();
    expect(systemBubbles).toEqual([]);

    next.resolve(DONE);
    await running;
    expect(held()).toEqual([null, null, null, null]);
    expect(mode()).toBe('send');
    expect(ctx.awaitingPid).toBe(0);
    expect(ctx.activeToolCallId).toBeNull();
    expect(searching.remove).toHaveBeenCalled();
  });

  it('with no next turn, clears its bubbles and gives the user the chat back', async () => {
    const agentConverse = wholeTurns();
    executeToolByName.mockResolvedValueOnce({ ok: true });
    replies = [async (call) => {
      await call.options.onToolExecution([{ id: 'call_1', function: { name: 'inbox_read', arguments: '{}' } }], null, undefined);
      window.currentChatAbortController.abort();
      return { err: 'User cancelled' };
    }];
    window.setChatMode('stop');
    await agentConverse('first');
    expect(agentBubbles).toHaveLength(2);
    for (const made of agentBubbles) expect(made.remove).toHaveBeenCalled();
    expect(held()).toEqual([null, null, null, null]);
    expect(mode()).toBe('send');
  });

  it('shows the answer of a turn nobody stopped, also while another turn runs', async () => {
    const agentConverse = wholeTurns();
    const next = Promise.withResolvers();
    let running;
    replies = [async () => {
      running = agentConverse('second');
      await vi.waitFor(() => expect(sends).toHaveLength(2));
      return DONE;
    }, () => next.promise];
    await agentConverse('first');
    expect(streamText).toHaveBeenCalledTimes(1);
    next.resolve(DONE);
    await running;
    expect(streamText).toHaveBeenCalledTimes(2);
  });

  // A retry leaves the input open, so a message can be sent, and answered, while the retried turn goes on.
  it('an overtaken turn nobody stopped leaves no open call behind for a later answer', async () => {
    const agentConverse = wholeTurns();
    let asTool;
    executeToolByName.mockResolvedValue({ ok: true });
    replies = [async (call) => {
      await agentConverse('second');
      await call.options.onToolExecution([{ id: 'call_1', function: { name: 'inbox_read', arguments: '{}' } }], null, undefined);
      return DONE;
    }, DONE, async () => { asTool = agentBubbles.at(-1).classList.contains('tool'); return DONE; }];
    await agentConverse('first');
    expect(executeToolByName).toHaveBeenCalledTimes(1);
    expect(ctx.activeToolCallId).toBeNull();

    const made = agentBubbles.length;
    await agentConverse('third');
    expect(agentBubbles).toHaveLength(made + 1);
    expect(asTool).toBe(false); // the chat removes a tool's bubble once the turn ends
    expect(agentBubbles.at(-1).remove).not.toHaveBeenCalled();
    expect(streamText).toHaveBeenLastCalledWith(agentBubbles.at(-1), 'Done.');
  });
});

// A server tool's label quotes its query ("Searching the web: <query>") and a server error what it was given, both
// restored on the device: the chat window shows them, its log names the tool and the error's length.
describe("a server tool's label and a server error stay out of the chat window's log", () => {
  it('shows the label in its bubble, logged by the tool name', async () => {
    const { getAgentResponse } = converse();
    replies = [() => (async () => {
      await window.onServerToolExecutionsStarted([{ execution_id: 'e1', display_label: 'Searching the web: quillfeather', tool_name: 'web_search' }]);
      return { assistant: 'Done.', assistant_encoded: { text: 'Done.', values: [] } };
    })()];
    const created = agentBubbles.length;

    await getAgentResponse(ctx.agentConverseMessages);

    expect(logged.some((message) => message.includes('server-side tool bubble for web_search (execution_id=e1)'))).toBe(true);
    expect(agentBubbles.slice(created).map((made) => made.label)).toContain('Searching the web: quillfeather');
    expect(logged.filter((message) => message.includes('quillfeather'))).toEqual([]);
  });

  it('shows a server error with Retry, logged by its length', async () => {
    const { getAgentResponse } = converse();
    replies.push({ err: 'Server error: no page for quillfeather' });

    await getAgentResponse(ctx.agentConverseMessages);

    expect(systemBubbles[0].content.appendChild).toHaveBeenCalled();
    expect(JSON.stringify(systemBubbles[0].content.appendChild.mock.calls.map(([child]) => child.textContent))).toContain('quillfeather');
    expect(logged.some((message) => message.includes('system error bubble with retry link'))).toBe(true);
    expect(logged.filter((message) => message.includes('quillfeather'))).toEqual([]);
  });
});
