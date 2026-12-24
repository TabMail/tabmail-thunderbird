/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// saveConfirm.test.js: the card a tool shows before it saves something (askBeforeSaving), from the tool's call to the
// answer the assistant gets. The states, the dispatcher and the completion are the real ones; the test is the user.
//
// Invariant: nothing is saved unless the user confirmed the card that is open, while the chat still waits for it, and
// one confirmation saves once.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { experimentFunctions } from './helpers/experimentFunctions.js';

const shown = vi.hoisted(() => []);
const states = vi.hoisted(() => (...names) => () => Object.fromEntries(names.map((name) => [name, vi.fn()])));
const bubble = () => ({ classList: { add: vi.fn(), remove: vi.fn() }, remove: vi.fn() });

globalThis.document = { getElementById: () => null };
globalThis.window = {};
globalThis.requestAnimationFrame = (frame) => setTimeout(frame, 0);

vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn(), saveChatLog: vi.fn() }));
vi.mock('../agent/modules/config.js', () => ({ SETTINGS: { debugLogging: false } }));
vi.mock('../agent/modules/llm.js', () => ({ FENCED_JSON_READER: {}, sendChat: vi.fn(), processJSONResponse: (text) => JSON.parse(text) }));
vi.mock('../chatlink/modules/fsm.js', () => ({ relayFsmConfirmation: vi.fn(async () => {}), buildEmailListSummary: vi.fn() }));
vi.mock('../chat/chat.js', () => ({ createNewAgentBubble: vi.fn() }));
vi.mock('../chat/modules/converse.js', () => ({ awaitUserInput: vi.fn(), processUserInput: vi.fn() }));
vi.mock('../chat/modules/helpers.js', () => ({
  cardText: (text) => `text<${text}>`,
  cardValue: (value) => `value<${value}>`,
  streamText: (_, text) => shown.push(text),
}));
vi.mock('../chat/fsm/calendarCreate.js', states('runStateCreateCalendarEventList', 'runStateCreateCalendarEventExec'));
vi.mock('../chat/fsm/calendarDelete.js', states('runStateDeleteCalendarEventList', 'runStateDeleteCalendarEventExec'));
vi.mock('../chat/fsm/calendarEdit.js', states('runStateEditCalendarEventList', 'runStateEditCalendarEventExec'));
vi.mock('../chat/fsm/contactsDelete.js', states('runStateDeleteContactsList', 'runStateDeleteContactsExecute'));
vi.mock('../chat/fsm/emailArchive.js', states('runStateArchiveListEmails', 'runStateArchiveExecute'));
vi.mock('../chat/fsm/emailDelete.js', states('runStateDeleteListEmails', 'runStateDeleteExecute'));
vi.mock('../chat/fsm/emailCompose.js', states('runStateSendEmail', 'runStateSendEmailPreview', 'runStateSendEmailHeadless'));
vi.mock('../chat/fsm/templateCreate.js', states('runStateCreateTemplateList', 'runStateCreateTemplateExec'));
vi.mock('../chat/fsm/templateEdit.js', states('runStateEditTemplateList', 'runStateEditTemplateExec'));
vi.mock('../chat/fsm/templateDelete.js', states('runStateDeleteTemplateList', 'runStateDeleteTemplateExec'));
vi.mock('../chat/fsm/templateShare.js', states('runStateShareTemplateList', 'runStateShareTemplateExec'));
vi.mock('../chat/fsm/templateDownload.js', states('runStateDownloadTemplateList', 'runStateDownloadTemplateExec'));
// The tool of these tests: its module's completion is what every tool that asks exports.
vi.mock('../chat/tools/contacts_add.js', async () => ({ completeExecution: (await import('../chat/modules/saveConfirm.js')).savedOrDeclined }));

const { sendChat } = await import('../agent/modules/llm.js');
const { relayFsmConfirmation } = await import('../chatlink/modules/fsm.js');
const { createNewAgentBubble } = await import('../chat/chat.js');
const { awaitUserInput } = await import('../chat/modules/converse.js');
const { ctx } = await import('../chat/modules/context.js');
const { executeAgentAction } = await import('../chat/fsm/core.js');
const { askBeforeSaving } = await import('../chat/modules/saveConfirm.js');

const CARD = {
  title: "I'm ready to save this:",
  lines: [{ label: 'Name', value: 'Kim' }, { text: 'one\ntwo' }, { label: 'What it does', text: 'three' }, { label: 'A sentence.' }],
  question: 'Should I go ahead?',
  done: 'Saved.',
};
const nextFrame = () => new Promise((resolve) => setTimeout(resolve, 5));

/** A tool's call, as the chat makes it: `answer` settles once the call is over. */
function call(save, { card = CARD, id = 'call-1' } = {}) {
  const marker = askBeforeSaving('contacts_add', { callId: id }, card, save);
  expect(marker).toMatchObject({ fsm: true, pid: id });
  return { answer: new Promise((resolve) => { ctx.fsmWaiters[id] = { resolve }; }) };
}

/** The user's words, which the planner turned into `action`. */
async function say(action, justification) {
  sendChat.mockResolvedValueOnce({ assistant: JSON.stringify({ action, justification }) });
  ctx.state = 'plan_next_action';
  await executeAgentAction();
  await nextFrame();
}

/** Stop, as its button does it. */
const { stopExecution: stop } = experimentFunctions(new URL('../chat/chat.js', import.meta.url), ['stopExecution'], {
  ctx, window, document, log: vi.fn(), appendSystemBubble: () => ({}), setChatMode: vi.fn(), awaitUserInput: vi.fn(),
});
const nextTurn = () => { window.currentChatAbortController = new AbortController(); };

beforeEach(() => {
  vi.clearAllMocks();
  sendChat.mockReset();
  createNewAgentBubble.mockReset().mockImplementation(async () => bubble());
  shown.length = 0;
  for (const id of Object.keys(ctx.fsmSessions)) delete ctx.fsmSessions[id];
  Object.assign(ctx, { fsmWaiters: {}, activePid: 0, awaitingPid: 0, activeToolCallId: null, state: null, pendingSuggestion: '' });
  nextTurn();
});

describe('the card before a tool saves', () => {
  it('shows every line whole, offers yes, and saves nothing yet', async () => {
    const save = vi.fn();
    const drawn = [];
    createNewAgentBubble.mockImplementation(async () => { drawn.push(bubble()); return drawn.at(-1); });
    call(save);
    await nextFrame();
    // What still carries the loading mark goes with Stop; a card stays.
    expect(drawn).toHaveLength(2);
    for (const { classList } of drawn) expect(classList.remove).toHaveBeenCalledWith('loading');
    expect(shown).toEqual([
      "I'm ready to save this:\n\nName: value<Kim>\ntext<one\ntwo>\nWhat it does:\ntext<three>\nA sentence.",
      'Should I go ahead?',
    ]);
    expect(ctx.pendingSuggestion).toBe('yes');
    expect(awaitUserInput).toHaveBeenCalledTimes(1);
    expect(ctx.awaitingPid).toBe('call-1');
    expect(save).not.toHaveBeenCalled();
  });

  it('goes to WhatsApp whole, with its question', async () => {
    call(vi.fn());
    await nextFrame();
    expect(relayFsmConfirmation).toHaveBeenCalledTimes(1);
    expect(relayFsmConfirmation).toHaveBeenCalledWith(shown.join('\n\n'), 'yes');
  });

  it('saves once after a yes, and the assistant gets the result of that save', async () => {
    const save = vi.fn(async () => ({ ok: true, id: 7 }));
    const { answer } = call(save);
    await nextFrame();
    await say('save_confirm_exec');
    expect(await answer).toEqual({ ok: true, output: { ok: true, id: 7 } });
    expect(save).toHaveBeenCalledTimes(1);
    expect(shown.at(-1)).toBe('Saved.');
    expect(sendChat.mock.calls[0][0][0].prev_state).toBe('save_confirm_list');
  });

  it('says what the save returned when the card asks for that', async () => {
    call(async () => 'Moved 2 emails to inbox.', { card: { ...CARD, done: (saved) => saved } });
    await nextFrame();
    await say('save_confirm_exec');
    expect(shown.at(-1)).toBe('Moved 2 emails to inbox.');
  });

  it.each([
    ['a no', 'exec_fail', 'The user said no.'],
    ['a state an older backend answers with', 'exec_fail', undefined],
  ])('saves nothing after %s, and the assistant is told', async (_, action, justification) => {
    const save = vi.fn();
    const { answer } = call(save);
    await nextFrame();
    await say(action, justification);
    const { ok, output } = await answer;
    expect(ok).toBe(false);
    expect(output.ok).toBe(false);
    expect(output.error).toContain('nothing was saved');
    if (justification) expect(output.error).toContain(justification);
    expect(save).not.toHaveBeenCalled();
  });

  it.each([
    ['an error result', async () => ({ error: 'It is full.' }), 'It is full.'],
    ['a throw', async () => { throw new Error('disk full'); }, 'disk full'],
  ])('a save that failed with %s says so on the card and to the assistant', async (_, save, words) => {
    const { answer } = call(save);
    await nextFrame();
    await say('save_confirm_exec');
    const { ok, output } = await answer;
    expect(ok).toBe(false);
    expect(output.error).toContain(words);
    expect(shown.at(-1)).toMatch(/^That didn't work: /);
    expect(shown.at(-1)).toContain(words);
  });

  it('a second confirmation while the first one saves does not save again', async () => {
    let finish;
    const save = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    const { answer } = call(save);
    await nextFrame();
    ctx.state = 'save_confirm_exec';
    const first = executeAgentAction();
    await nextFrame();
    ctx.state = 'save_confirm_exec';
    await executeAgentAction();
    finish('saved');
    await first;
    expect((await answer).output).toBe('saved');
    expect(save).toHaveBeenCalledTimes(1);
  });
});

describe('a card whose turn was stopped', () => {
  // The tool was still looking something up when Stop was pressed.
  it('is not asked for when Stop came while the tool looked things up: the chat waits for nothing', async () => {
    const save = vi.fn();
    const turn = new AbortController();
    turn.abort();
    // The next message has started a turn of its own by then.
    expect(askBeforeSaving('contacts_add', { callId: 'call-1', stopped: turn.signal }, CARD, save)).toEqual({ ok: false, error: expect.stringContaining('nothing was saved') });
    await nextFrame();
    expect(shown).toEqual([]);
    expect(ctx).toMatchObject({ activePid: 0, awaitingPid: 0, activeToolCallId: null, state: null });
    expect(ctx.fsmSessions).toEqual({});
    expect(save).not.toHaveBeenCalled();
  });

  /** Stop comes while the card's `nth` bubble from now is being drawn. */
  function stopWhileDrawing(nth) {
    const drawn = [];
    createNewAgentBubble.mockImplementation(async () => {
      drawn.push(bubble());
      if (drawn.length === nth) stop();
      return drawn.at(-1);
    });
    return drawn;
  }

  it.each([[1, 0], [2, 1]])('Stop while bubble %i of the card is drawn: it goes, and no answer is waited for', async (nth, said) => {
    const drawn = stopWhileDrawing(nth);
    call(vi.fn());
    await nextFrame();
    expect(drawn).toHaveLength(nth);
    expect(drawn.at(-1).remove).toHaveBeenCalledTimes(1);
    expect(shown).toHaveLength(said);
    expect(ctx.pendingSuggestion).toBe('');
    expect(awaitUserInput).not.toHaveBeenCalled();
  });

  it('Stop just after the yes, before the save began: nothing is saved', async () => {
    const save = vi.fn();
    call(save);
    await nextFrame();
    const drawn = stopWhileDrawing(1);
    ctx.state = 'save_confirm_exec';
    await executeAgentAction();
    expect(save).not.toHaveBeenCalled();
    expect(drawn[0].remove).toHaveBeenCalledTimes(1);
  });

  // A turn picked up again after a lost connection has no end of its own that would clear this.
  it('Stop while the yes is still being read: the next message goes to the assistant, not to the card', async () => {
    let read;
    sendChat.mockReturnValueOnce(new Promise((resolve) => { read = resolve; }));
    const save = vi.fn();
    call(save);
    await nextFrame();
    expect(ctx.awaitingPid).toBe('call-1');
    ctx.state = 'plan_next_action';
    const reading = executeAgentAction();
    await nextFrame();
    stop();
    read({ assistant: '{"action":"save_confirm_exec"}' });
    await reading;
    await nextFrame();
    expect(save).not.toHaveBeenCalled();
    expect(ctx.awaitingPid).toBe(0);
  });

  it('is not shown when Stop came before it', async () => {
    call(vi.fn());
    stop();
    await nextFrame();
    expect(shown).toEqual([]);
    expect(awaitUserInput).not.toHaveBeenCalled();
  });

  it.each([
    ['its wait has ended', () => { ctx.fsmWaiters = {}; }],
    ['the turn was aborted', () => window.currentChatAbortController.abort()],
  ])('saves nothing when %s', async (_, end) => {
    const save = vi.fn();
    call(save);
    await nextFrame();
    end();
    ctx.state = 'save_confirm_exec';
    await executeAgentAction();
    expect(save).not.toHaveBeenCalled();
  });

  it('a save still running at Stop never answers a card opened since', async () => {
    let finish;
    call(() => new Promise((resolve) => { finish = resolve; }));
    await nextFrame();
    ctx.state = 'save_confirm_exec';
    const saving = executeAgentAction();
    await nextFrame();
    stop();
    nextTurn();
    const second = vi.fn();
    const answered = vi.fn();
    call(second, { id: 'call-2' }).answer.then(answered);
    await nextFrame();
    finish('saved');
    await saving;
    await nextFrame();
    expect(second).not.toHaveBeenCalled();
    expect(answered).not.toHaveBeenCalled();
    expect(ctx.activePid).toBe('call-2');
  });

  it('a yes still being read at Stop never confirms a card opened since', async () => {
    let read;
    sendChat.mockReturnValueOnce(new Promise((resolve) => { read = resolve; }));
    const [first, second] = [vi.fn(), vi.fn()];
    call(first);
    await nextFrame();
    ctx.state = 'plan_next_action';
    const reading = executeAgentAction();
    await nextFrame();
    stop();
    nextTurn();
    call(second, { id: 'call-2' });
    await nextFrame();
    read({ assistant: '{"action":"save_confirm_exec"}' });
    await reading;
    await nextFrame();
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    expect(ctx.activePid).toBe('call-2');
  });
});

describe('with nobody to ask', () => {
  it.each([
    ['no call of a chat', {}],
    ['no options', undefined],
    ['a run by itself', { callId: 'call-1', headlessRun: {} }],
  ])('%s: refused, nothing saved and no card', async (_, options) => {
    const save = vi.fn();
    expect(askBeforeSaving('contacts_add', options, CARD, save)).toEqual({ ok: false, error: expect.stringContaining('requires user interaction') });
    await nextFrame();
    expect(save).not.toHaveBeenCalled();
    expect(shown).toEqual([]);
    expect(ctx.fsmSessions).toEqual({});
  });
});
