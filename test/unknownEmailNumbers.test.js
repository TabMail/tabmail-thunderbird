// The assistant archives, deletes or moves emails by the numbers the chat gave them. A call that names emails, none of
// which can be found, answers so; it never lists the emails tagged for the action, which is for a call that names none.
// When only some can be found, the result says how many could not.
//
// Real: the number swap, the three tools, the lookup of an email (agent/modules/utils.js), the dispatcher and the steps.
// Stood in: Thunderbird's folders and messages, the inbox's tagged emails, the planner's answer, and what is drawn.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const shown = vi.hoisted(() => ({ lists: [], broken: false }));
const FOLDER = { id: 'folder-1', accountId: 'acct', path: '/INBOX', type: 'inbox' };
const MAIL = {
  1: { id: 1, headerMessageId: 'one@example.com', subject: 'Made-up plan', author: 'sender@example.com', date: new Date(), folder: FOLDER },
  2: { id: 2, headerMessageId: 'two@example.com', subject: 'Made-up menu', author: 'sender@example.com', date: new Date(), folder: FOLDER },
};

vi.hoisted(() => {
  globalThis.document = { getElementById: () => null };
  globalThis.window = globalThis;
  globalThis.requestAnimationFrame = (step) => { setTimeout(step, 0); };
  const listener = { addListener() {}, removeListener() {} };
  globalThis.browser = { storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: listener }, runtime: { onMessage: listener, getURL: String } };
});

vi.mock('../agent/modules/utils.js', async (original) => ({ ...await original(), getArchiveFolderForHeader: vi.fn(async () => ({ id: 'archive', path: '/Archive' })), getTrashFolderForHeader: vi.fn(async () => ({ id: 'trash', path: '/Trash' })), log: vi.fn(), saveChatLog: vi.fn(), saveToolCallLog: vi.fn(), getUniqueMessageKey: vi.fn(async (header) => `acct:/INBOX:${header.headerMessageId}`) }));
vi.mock('../agent/modules/summaryGenerator.js', () => ({ getSummary: vi.fn(async () => null) }));
vi.mock('../agent/modules/inboxContext.js', () => ({
  getInboxForAccount: vi.fn(async () => ({ id: 'inbox', path: '/INBOX' })),
  buildInboxContext: vi.fn(async () => JSON.stringify(['archive', 'delete'].flatMap((action) => [7, 8].map((n) => ({ uniqueId: `tagged-${action}-${n}`, internalId: n, subject: `Tagged ${n}`, from: 'sender@example.com', action }))))),
}));
vi.mock('../agent/modules/llm.js', () => ({ FENCED_JSON_READER: { kind: 'json' }, processJSONResponse: vi.fn(), sendChat: vi.fn() }));
vi.mock('../chatlink/modules/fsm.js', () => ({ relayFsmConfirmation: vi.fn(), buildEmailListSummary: vi.fn() }));
vi.mock('../chat/fsm/emailCompose.js', () => ({ runStateSendEmail: vi.fn(), runStateSendEmailPreview: vi.fn(), runStateSendEmailHeadless: vi.fn() }));
vi.mock('../chat/chat.js', () => ({ createNewAgentBubble: vi.fn(async () => ({ classList: { add() {}, remove() {} }, remove() {} })) }));
vi.mock('../chat/modules/converse.js', () => ({ awaitUserInput: vi.fn(() => shown.asked?.()), processUserInput: vi.fn() }));
vi.mock('../chat/modules/helpers.js', () => ({
  streamText: vi.fn(), cardText: String, cardValue: String, toNaiveIso: String, toIsoNoMs: String, initialiseEmailCompose: vi.fn(),
  renderEmailSelectionList: vi.fn(async (_container, emails) => { shown.lists.push(emails.map((email) => email.subject)); shown.drawn(); }),
}));

import { ctx } from '../chat/modules/context.js';
import { processToolCallLLMtoTB } from '../chat/modules/idTranslator.js';
import { run as archive } from '../chat/tools/email_archive.js';
import { run as remove } from '../chat/tools/email_delete.js';
import { resetPaginationSessions, run as moveToInbox } from '../chat/tools/email_move_to_inbox.js';
import { processJSONResponse, sendChat } from '../agent/modules/llm.js';
import { streamText } from '../chat/modules/helpers.js';

const NOT_FOUND = 'Failed: None of these emails could be found. Use inbox_read or email_search to look them up again, then retry.';
const PID = 'call-1';

/** Calls the tool as the chat does; the assistant's answer, or the emails the list shows. */
async function call(name, run, args) {
  const answered = new Promise((resolve) => { ctx.fsmWaiters[PID] = { resolve }; });
  const listed = new Promise((resolve) => { shown.drawn = resolve; });
  await run(processToolCallLLMtoTB(name, args), { callId: PID, agentBubble: {} });
  const answer = await Promise.race([answered, listed]);
  return { answer: answer?.output, lists: shown.lists };
}

beforeEach(() => {
  shown.lists = [];
  shown.broken = false;
  shown.unmovable = [];
  shown.asked = null;
  resetPaginationSessions();
  ctx.fsmWaiters = Object.create(null);
  for (const pid of Object.keys(ctx.fsmSessions)) delete ctx.fsmSessions[pid];
  // 1 and 2 are in the inbox; 3 was given out, and its email has left the folder since. 99 was never given out.
  ctx.idTranslation.idMap = new Map([[1, 'acct:/INBOX:one@example.com'], [2, 'acct:/INBOX:two@example.com'], [3, 'acct:/INBOX:gone@example.com']]);
  Object.assign(globalThis.browser, {
    folders: { query: async () => { if (shown.broken) throw new Error('not ready'); return [FOLDER]; } },
    messages: {
      get: async (id) => MAIL[id] ?? null,
      move: async ([id]) => { if (shown.unmovable.includes(id)) throw new Error('not moved'); },
      query: async ({ headerMessageId }) => ({ id: null, messages: Object.values(MAIL).filter((mail) => mail.headerMessageId === headerMessageId) }),
    },
  });
});

describe.each([['email_archive', archive], ['email_delete', remove]])('%s', (name, run) => {
  it.each([
    ['a number never given out', ['99']],
    ['a number that is no text', [99]],
    ['a number whose email is no longer where it was', ['3']],
    ['several numbers', ['3', '98', '99']],
    ['an entry that names nothing', [null]],
    ['a number outside a list', '99'],
  ])('answers that none was found: %s', async (_case, unique_ids) => {
    expect(await call(name, run, { unique_ids })).toEqual({ answer: NOT_FOUND, lists: [] });
  });

  it('answers that none was found when the lookup itself fails', async () => {
    shown.broken = true;
    expect(await call(name, run, { unique_ids: ['1'] })).toEqual({ answer: NOT_FOUND, lists: [] });
  });

  it('lists the emails found when some are not', async () => {
    expect((await call(name, run, { unique_ids: ['99', '2', '3'] })).lists).toEqual([['Made-up menu']]);
  });

  it.each([['no numbers', {}], ['an empty list', { unique_ids: [] }], ['a null list', { unique_ids: null }]])('lists the tagged emails for a call with %s', async (_case, args) => {
    expect((await call(name, run, args)).lists).toEqual([['Tagged 7', 'Tagged 8']]);
  });

  it('says that the list is empty for a call with no numbers when no email is tagged', async () => {
    const { buildInboxContext } = await import('../agent/modules/inboxContext.js');
    buildInboxContext.mockResolvedValueOnce('[]');
    expect((await call(name, run, {})).answer).toBe(`Failed: The list of emails to ${name === 'email_archive' ? 'archive' : 'delete'} is empty.`);
  });
});

// What the assistant hears after the person has answered. `pick`: the emails left chosen on the card; `next`: what the
// planner makes of the answer.
async function answered(name, run, args, next, pick) {
  const answer = new Promise((resolve) => { ctx.fsmWaiters[PID] = { resolve }; });
  const asked = new Promise((resolve) => { shown.asked = resolve; });
  const returned = await run(processToolCallLLMtoTB(name, args), { callId: PID, agentBubble: {} });
  if (!returned.fsm) return returned;
  await asked;
  if (pick) ctx.fsmSessions[PID].emails = ctx.fsmSessions[PID].emails.filter((email) => pick.includes(email.messageId));
  sendChat.mockResolvedValueOnce({ assistant: '{}' });
  processJSONResponse.mockReturnValueOnce(next);
  ctx.state = 'plan_next_action';
  await (await import('../chat/fsm/core.js')).executeAgentAction();
  return (await answer).output;
}
const missing = (count) => `\n${count} email(s) could not be found.`;

describe.each([['email_archive', archive, 'archived', 'Archived', 'Not archived'], ['email_delete', remove, 'deleted', 'Deleted', 'Not deleted']])('%s of some emails found and some not', (name, run, done, Done, not) => {
  const yes = { action: `${name}_execute` };
  it.each([
    ['all chosen', ['1', '2', '99'], undefined, `All 2 selected emails ${done}.${missing(1)}`],
    ['one chosen', ['1', '2', '3', '99'], [1], `Selected email ${done}.${missing(2)}`],
    ['none chosen', ['1', '99'], [], `Failed: No emails were selected.${missing(1)}`],
    ['one named twice, and one not found named twice', ['1', '1', '99', '99'], undefined, `Selected email ${done}.${missing(1)}`],
    ['entries that are no text', ['1', 99, null], undefined, `Selected email ${done}.${missing(2)}`],
    ['all found', ['1', '2'], undefined, `All 2 selected emails ${done}.`],
  ])('says how many were not found: %s', async (_case, unique_ids, pick, expected) => {
    expect(await answered(name, run, { unique_ids }, yes, pick)).toBe(expected);
  });

  it('keeps the ones not moved apart from the ones not found', async () => {
    shown.unmovable = [2];
    expect(await answered(name, run, { unique_ids: ['1', '2', '99'] }, yes)).toBe(`${Done} 1 of 2 selected emails. ${not} (unchanged):\nunique_id: acct:/INBOX:two@example.com${missing(1)}`);
  });

  it('says it when the person declines, too', async () => {
    expect(await answered(name, run, { unique_ids: ['1', '99'] }, { action: 'exec_fail', justification: 'The user said no.' })).toBe(`Failed: The user said no.${missing(1)}`);
  });

  it('says nothing of it for the tagged emails', async () => {
    expect(await answered(name, run, {}, { action: 'exec_fail', justification: 'The user said no.' })).toBe('Failed: The user said no.');
  });
});

describe('email_move_to_inbox of some emails found and some not', () => {
  const move = (unique_ids, next) => answered('email_move_to_inbox', moveToInbox, { unique_ids }, next);

  it.each([
    ['one found, moved without asking', ['1', '99', '3'], `Moved 1 email to inbox.${missing(2)}`],
    ['no text, and one named twice', ['1', 99, '98', '98'], `Moved 1 email to inbox.${missing(2)}`],
    ['all found', ['1'], 'Moved 1 email to inbox.'],
  ])('says how many were not found: %s', async (_case, unique_ids, expected) => {
    expect(await move(unique_ids)).toBe(expected);
  });

  it('says it after the card, where the person sees the result without it', async () => {
    expect(await move(['1', '2', '99'], { action: 'save_confirm_exec' })).toBe(`Moved 2 emails to inbox.${missing(1)}`);
    expect(streamText.mock.calls.map(([, text]) => text)).toContain('Moved 2 emails to inbox.');
    expect(streamText.mock.calls.flat().join('')).not.toContain('could not be found');
  });

  it('says it when the person declines', async () => {
    expect(await move(['1', '2', '99'], { action: 'exec_fail', justification: 'The user said no.' })).toEqual({ ok: false, error: `The user didn't confirm, so nothing was saved. The user said no.${missing(1)}` });
  });

  it('says it when the move fails', async () => {
    globalThis.browser.messages.get = async () => null;
    expect(await move(['1', '99'])).toEqual({ error: `Failed to move emails:\nNot found:\nunique_id: acct:/INBOX:one@example.com${missing(1)}` });
  });

  it('answers as before when none is found', async () => {
    expect(await move(['99'])).toEqual({ error: 'No valid unique_ids provided' });
  });
});
