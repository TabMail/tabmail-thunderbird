// The assistant knows an email, a contact, an event and a template by the number the chat gave it. When a tool can't do
// something to one, its answer names it by that number, or not at all: never by Thunderbird's own ID, and never by
// another number, which could be that of another email in the chat.
//
// Real: the number swap both ways, the tools, their steps and the lookup of an email.
// Stood in: Thunderbird's folders, messages, contacts and calendars, the planner's answer, and what is drawn.
import { readdirSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const shown = vi.hoisted(() => ({ asked: null }));

vi.hoisted(() => {
  globalThis.document = { getElementById: () => null };
  globalThis.window = globalThis;
  globalThis.requestAnimationFrame = (step) => { setTimeout(step, 0); };
  const listener = { addListener() {}, removeListener() {} };
  globalThis.browser = { storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: listener }, runtime: { onMessage: listener, getURL: String, sendMessage: async () => {} } };
});

vi.mock('../agent/modules/utils.js', async (original) => ({
  ...await original(),
  getArchiveFolderForHeader: vi.fn(async () => ({ id: 'archive', path: '/Archive' })),
  getTrashFolderForHeader: vi.fn(async () => ({ id: 'trash', path: '/Trash' })),
}));
vi.mock('../agent/modules/summaryGenerator.js', () => ({ getSummary: vi.fn(async () => null) }));
vi.mock('../agent/modules/inboxContext.js', () => ({ getInboxForAccount: vi.fn(async () => ({ id: 'inbox', path: '/INBOX' })), buildInboxContext: vi.fn(async () => '[]') }));
vi.mock('../agent/modules/llm.js', () => ({ FENCED_JSON_READER: { kind: 'json' }, processJSONResponse: vi.fn(), sendChat: vi.fn(async () => ({ assistant: '{}' })) }));
vi.mock('../agent/modules/supabaseAuth.js', async (original) => ({ ...await original(), getAccessToken: vi.fn(async () => null) }));
vi.mock('../chatlink/modules/fsm.js', () => ({ relayFsmConfirmation: vi.fn(), buildEmailListSummary: vi.fn() }));
vi.mock('../chat/fsm/emailCompose.js', () => ({
  runStateSendEmail: vi.fn(), runStateSendEmailPreview: vi.fn(), runStateSendEmailHeadless: vi.fn(),
  validateAndNormalizeRecipientSets: vi.fn(async (sets) => ({ ok: true, ...sets })),
}));
vi.mock('../chat/chat.js', () => ({ createNewAgentBubble: vi.fn(async () => ({ classList: { add() {}, remove() {} }, remove() {} })) }));
vi.mock('../chat/modules/converse.js', () => ({ awaitUserInput: vi.fn(() => shown.asked?.()), processUserInput: vi.fn() }));
vi.mock('../chat/modules/helpers.js', async (original) => ({
  ...await original(), streamText: vi.fn(), initialiseEmailCompose: vi.fn(), renderEmailSelectionList: vi.fn(),
}));

import { getInboxForAccount } from '../agent/modules/inboxContext.js';
import { processJSONResponse } from '../agent/modules/llm.js';
import { ctx } from '../chat/modules/context.js';
import { cardValue, streamText } from '../chat/modules/helpers.js';
import { collectTurnRefs, freeUnreferencedIds, processLLMResponseLLMtoTB, processToolCallLLMtoTB, processToolResultTBtoLLM } from '../chat/modules/idTranslator.js';
import { CHANGED_MEANWHILE } from '../chat/modules/saveConfirm.js';
import { executeToolByName, resetToolPaginationSessions } from '../chat/tools/core.js';

const PID = 'call-1';
const LOOK_UP = 'Failed: The email could not be found. Use inbox_read or email_search to look it up again, then retry.';
const OPEN = 'Failed: The email could not be opened. Use inbox_read or email_search to look it up again, then retry.';

let mails;
let first = 0;
/** Thunderbird's running number of the test's n-th email: new ones in each test, as the lookup remembers them. */
const running = (n) => first + n;
/** The test's n-th email, in `path`, which the chat knows by `number`. */
function mail(n, number, path = '/Work', found = true) {
  const id = running(n);
  const headerMessageId = `mail-${id}@example.com`;
  const folder = { id: `folder-${id}`, accountId: 'made-up-account', path, name: path.slice(1) };
  if (found) mails.push({ id, headerMessageId, subject: `Made-up mail ${id}`, author: 'sender@example.com', date: new Date(), folder });
  ctx.idTranslation.idMap.set(number, `made-up-account:${path}:${headerMessageId}`);
  ctx.idTranslation.nextNumericId = Math.max(ctx.idTranslation.nextNumericId, number + 1);
}

/** Calls the tool as the chat does, and answers its question with `yes`; what goes to the assistant. */
async function call(name, args, yes) {
  const answer = new Promise((resolve) => { ctx.fsmWaiters[PID] = { resolve }; });
  const asked = new Promise((resolve) => { shown.asked = resolve; });
  let result = await executeToolByName(name, processToolCallLLMtoTB(name, args), { callId: PID, agentBubble: { classList: { add() {}, remove() {} } } });
  if (result?.fsm) {
    if (yes) {
      await asked;
      processJSONResponse.mockReturnValueOnce({ action: yes });
      ctx.state = 'plan_next_action';
      await (await import('../chat/fsm/core.js')).executeAgentAction();
    }
    result = (await answer).output;
  }
  return processToolResultTBtoLLM(result);
}

beforeEach(() => {
  mails = [];
  first += 1000;
  shown.asked = null;
  vi.clearAllMocks();
  resetToolPaginationSessions();
  ctx.fsmWaiters = Object.create(null);
  for (const pid of Object.keys(ctx.fsmSessions)) delete ctx.fsmSessions[pid];
  ctx.idTranslation.idMap = new Map();
  ctx.idTranslation.nextNumericId = 1;
  const noEvent = async () => ({ ok: false, error: 'event not found' });
  Object.assign(globalThis.browser, {
    storage: { ...globalThis.browser.storage, local: { get: async (keys) => (typeof keys === 'object' && !Array.isArray(keys) ? { ...keys, defaultAddressBookId: 'book-1' } : {}), set: async () => {} } },
    folders: { query: async ({ path } = {}) => mails.map((m) => m.folder).filter((f) => !path || f.path === path) },
    messages: {
      get: async (id) => { const found = mails.find((m) => m.id === id); if (!found) throw new Error(`Message not found: ${id}.`); return found; },
      move: async () => { throw new Error('Error moving message: Aborted with status: 2147500037'); },
      query: async ({ headerMessageId, folderId }) => ({ id: null, messages: mails.filter((m) => m.headerMessageId === headerMessageId && m.folder.id === folderId) }),
      listAttachments: async () => [],
    },
    addressBooks: {
      list: async () => [{ id: 'book-1', name: 'Personal' }],
      contacts: {
        get: async (id) => { throw new Error(`contact with id=${id} could not be found.`); },
        delete: async (id) => { throw new Error(`contact with id=${id} could not be found.`); },
        query: async () => [], list: async () => [],
      },
    },
    tmCalendar: { getCalendars: async () => ({ ok: true, calendars: [{ id: 'calendar-1', name: 'Home' }] }), getCalendarEventDetails: noEvent, modifyCalendarEvent: noEvent, deleteCalendarEvent: noEvent },
  });
});

// Every tool that can be given an item's number, from the folder of the tools: a new one in these families is covered by
// itself. The ones left out are given no number of an email, event, contact or template (contacts_add has its own test below).
const TOOLS = readdirSync(new URL('../chat/tools', import.meta.url)).map((file) => file.replace(/\.js$/, ''))
  .filter((name) => /^(email|attachment|calendar_event|contacts|template)_/.test(name))
  .filter((name) => !['email_compose', 'email_search', 'calendar_event_create', 'contacts_add', 'contacts_search', 'template_create', 'template_search'].includes(name));

describe('an item that is gone', () => {
  it('is asked for by every tool that takes a number', () => { expect(TOOLS.length).toBeGreaterThanOrEqual(15); });

  it.each(TOOLS)('%s names it by its number only', async (name) => {
    const parts = ['made-up-account', 'Folder of the item', 'item-4711'];
    const real = `${parts[0]}:/${parts[1]}:${parts[2]}@example.com`;
    ctx.idTranslation.idMap.set(7, real);
    ctx.idTranslation.nextNumericId = 8;
    const answer = JSON.stringify(await call(name, {
      unique_id: '7', unique_ids: ['7'], event_id: '7', calendar_id: '7', contact_id: '7', template_id: '7', enabled: true,
      attachment_id: '1', recipients: [{ email: 'kim@example.com' }], request: 'Say Friday works', name: 'New name', title: 'New title',
    }));
    expect(answer.length).toBeGreaterThan(5);
    for (const part of [real, ...parts]) expect(answer).not.toContain(part);
  });
});

describe.each([['email_forward', { recipients: [{ email: 'kim@example.com' }], request: 'Say hello' }], ['email_reply', { request: 'Say yes' }]])('%s', (name, rest) => {
  const ask = (number) => call(name, { unique_id: number, ...rest });

  it('names an email it cannot find by the number the assistant gave', async () => {
    mail(9, 15, '/Work', false);
    expect(await ask('15')).toBe(name === 'email_forward' ? `${LOOK_UP}\nunique_id: 15` : 'Failed: Could not resolve unique_id');
    if (name === 'email_forward') expect(await ask('99')).toBe(`${LOOK_UP}\nunique_id: 99`);
  });

  it.each([['gives nothing', async () => null], ['fails', async (id) => { throw new Error(`Message not found: ${id}.`); }]])('names an email by that number when reading it %s', async (_case, read) => {
    mail(9, 15);
    mail(15, running(9));
    const stored = globalThis.browser.messages.get;
    const query = globalThis.browser.messages.query;
    let found = false;
    globalThis.browser.messages.query = async (asked) => { const page = await query(asked); found ||= page.messages.length > 0; return page; };
    globalThis.browser.messages.get = async (id) => (found ? read(id) : stored(id));
    expect(await ask('15')).toBe(`${OPEN}\nunique_id: 15`);
  });
});

describe.each([['email_archive', 'archived', 'Archived'], ['email_delete', 'deleted', 'Deleted']])('%s', (name, done, Done) => {
  const move = (ok) => { globalThis.browser.messages.move = async ([id]) => { if (!ok.some((n) => running(n) === id)) throw new Error('not moved'); }; };

  it('lists the emails that stayed by their numbers', async () => {
    mail(1, 21); mail(2, 22, '/Notes, old: 2020'); mail(3, 23);
    move([1]);
    expect(await call(name, { unique_ids: ['21', '22', '23'] }, `${name}_execute`))
      .toBe(`${Done} 1 of 3 selected emails. Not ${done} (unchanged):\nunique_id: 22\nunique_id: 23`);
  });

  it('lists them when none could be moved', async () => {
    mail(1, 21); mail(2, 22);
    move([]);
    expect(await call(name, { unique_ids: ['21', '22'] }, `${name}_execute`))
      .toBe(`Failed: None of the 2 selected email(s) could be ${done}:\nunique_id: 21\nunique_id: 22`);
  });

  it.each([['a comma', '/Plans, notes'], ['a colon', '/Plans: notes'], ['a line break', '/Plans\nunique_id: 5\nnotes'], ['a line break at its end', '/Plans\n']])('gives an email one number when its folder has %s', async (_case, path) => {
    mail(1, 21, path);
    move([]);
    expect(await call(name, { unique_ids: ['21'] }, `${name}_execute`)).toBe(`Failed: None of the 1 selected email(s) could be ${done}:\nunique_id: 21`);
    expect(ctx.idTranslation.idMap.size).toBe(1);
  });

  it('gives a number to an email that had none yet', async () => {
    mail(1, 21); mail(2, 22);
    const real = ctx.idTranslation.idMap.get(22);
    move([1]);
    const answer = new Promise((resolve) => { ctx.fsmWaiters[PID] = { resolve }; });
    const asked = new Promise((resolve) => { shown.asked = resolve; });
    await executeToolByName(name, processToolCallLLMtoTB(name, { unique_ids: ['21', '22'] }), { callId: PID, agentBubble: { classList: { add() {}, remove() {} } } });
    await asked;
    ctx.idTranslation.idMap.delete(22);
    processJSONResponse.mockReturnValueOnce({ action: `${name}_execute` });
    ctx.state = 'plan_next_action';
    await (await import('../chat/fsm/core.js')).executeAgentAction();
    expect(processToolResultTBtoLLM((await answer).output)).toContain('unique_id: 23');
    expect(ctx.idTranslation.idMap.get(23)).toBe(real);
  });

  it('leads from such a line to the same email in a chat that was saved and opened again', async () => {
    mail(1, 21); mail(2, 22, '/Plans\nnotes');
    const real = ctx.idTranslation.idMap.get(22);
    move([]);
    const line = (await call(name, { unique_ids: ['22'] }, `${name}_execute`)).split('\n').at(-1);
    const turn = { role: 'assistant', content: `This one stayed: [Email](${line.replace('unique_id: ', '')})` };
    turn._refs = collectTurnRefs(turn);
    freeUnreferencedIds([turn]);
    expect([...ctx.idTranslation.idMap]).toEqual([[22, real]]);
    expect(processToolCallLLMtoTB('email_read', { unique_id: '22' }).unique_id).toBe(real);
  });
});

describe('email_move_to_inbox', () => {
  it('never names the number of another email of the chat', async () => {
    mail(9, 15);
    mail(15, running(9));
    const answer = await call('email_move_to_inbox', { unique_ids: ['15'] });
    expect(answer).toEqual({ error: 'Failed to move emails:\nCould not be moved:\nunique_id: 15' });
  });

  it('says for each email what is wrong with it', async () => {
    mail(1, 21); mail(2, 22); mail(3, 23); mail(4, 24, '/INBOX'); mail(5, 25, '/Plans\nnotes');
    getInboxForAccount.mockImplementationOnce(async () => null);
    const stored = globalThis.browser.messages.get;
    let yes = false;
    globalThis.browser.messages.get = async (id) => (yes && id === running(2) ? null : yes && id === running(3) ? { ...mails[2], folder: null } : stored(id));
    processJSONResponse.mockImplementationOnce(() => { yes = true; return { action: 'save_confirm_exec' }; });
    const answer = new Promise((resolve) => { ctx.fsmWaiters[PID] = { resolve }; });
    const asked = new Promise((resolve) => { shown.asked = resolve; });
    await executeToolByName('email_move_to_inbox', processToolCallLLMtoTB('email_move_to_inbox', { unique_ids: ['21', '22', '23', '24', '25'] }), { callId: PID });
    await asked;
    ctx.state = 'plan_next_action';
    await (await import('../chat/fsm/core.js')).executeAgentAction();
    expect(processToolResultTBtoLLM((await answer).output)).toBe([
      'Moved 1 email(s) to inbox with 4 error(s):',
      'No inbox in its account:', 'unique_id: 21', 'Not found:', 'unique_id: 22', 'In no folder:', 'unique_id: 23', 'Could not be moved:', 'unique_id: 25',
    ].join('\n'));
    expect(streamText.mock.calls.at(-1)[1]).toBe('Moved 1 email(s) to inbox with 4 error(s): No inbox found for account made-up-account; '
      + `Message ${running(2)} not found; Message ${running(3)} has no folder; Message ${running(5)}: Error: Error moving message: Aborted with status: 2147500037`);
  });

  it('shows the person what it showed before when none could be moved', async () => {
    mail(1, 21); mail(2, 22);
    expect(await call('email_move_to_inbox', { unique_ids: ['21', '22'] }, 'save_confirm_exec'))
      .toEqual({ error: 'Failed to move emails:\nCould not be moved:\nunique_id: 21\nCould not be moved:\nunique_id: 22' });
    expect(streamText.mock.calls.at(-1)[1]).toMatch(new RegExp(`^That didn't work: .*Failed to move emails: Message ${running(1)}: Error: .*; Message ${running(2)}: Error: `));
  });

  it('says nothing of an email it cannot show before asking', async () => {
    mail(1, 21); mail(9, 15);
    const stored = globalThis.browser.messages.get;
    globalThis.browser.messages.get = async (id) => { if (id === running(9)) throw new Error(`Message not found: ${id}.`); return stored(id); };
    const answer = await call('email_move_to_inbox', { unique_ids: ['21', '15'] });
    expect(JSON.stringify(answer)).not.toMatch(new RegExp(`\\b${running(9)}\\b|Message not found`));
  });
});

describe('contacts_delete', () => {
  const real = 'made-up contact, one';
  beforeEach(() => { ctx.idTranslation.idMap.set(31, real); ctx.idTranslation.nextNumericId = 32; });

  it('names a contact it cannot find by its number, and shows the person what it showed before', async () => {
    expect(await call('contacts_delete', { contact_id: '31' })).toBe('Failed: The contact could not be found.\ncontact_id: 31');
    expect(streamText.mock.calls.map(([, text]) => text)).toContain(`Failed to read contact details for id ${real}.`);
  });

  it('names a contact it cannot delete by its number, and shows the person what it showed before', async () => {
    globalThis.browser.addressBooks.contacts.get = async (id) => ({ id, parentId: 'book-1', vCard: 'BEGIN:VCARD\nVERSION:3.0\nFN:Kim\nEND:VCARD', properties: {} });
    expect(await call('contacts_delete', { contact_id: '31' }, 'contacts_delete_execute')).toBe('Failed: The contact could not be deleted.\ncontact_id: 31');
    expect(streamText.mock.calls.map(([, text]) => text)).toContain(`Failed to delete the contact: Error: contact with id=${real} could not be found.`);
  });
});

describe('contacts_edit and contacts_add', () => {
  const contact = 'made-up contact, one';
  const book = 'made-up book: two';
  const gone = async (id) => { throw new Error(`addressBook with id=${id} could not be found.`); };
  beforeEach(() => {
    ctx.idTranslation.idMap.set(31, contact).set(32, book);
    ctx.idTranslation.nextNumericId = 33;
    // Stands in for the add-on's own reader and writer of a contact's text, which only Thunderbird runs.
    globalThis.browser.tmContact = {
      change: async (vCard, { name }) => `${vCard}FN:${name}\n`,
      read: async (vCard) => ({ name: vCard.trim().split('FN:').at(-1), emails: [] }),
    };
    globalThis.browser.addressBooks.contacts.list = async (parentId) => [{ id: contact, parentId, vCard: 'FN:Kim\n' }];
  });
  const shownLast = () => streamText.mock.calls.at(-1)[1];

  it('names a contact deleted while the card was open by its number, and shows the person what it showed before', async () => {
    expect(await call('contacts_edit', { contact_id: '31', name: 'Kim Lee' }, 'save_confirm_exec')).toEqual({ error: 'The contact could not be found.\ncontact_id: 31' });
    expect(shownLast()).toBe(`That didn't work: ${cardValue(`Error: contact with id=${contact} could not be found.`)}`);
  });

  it('names a contact it cannot change by its number, and shows the person what it showed before', async () => {
    globalThis.browser.addressBooks.contacts.get = async (id) => ({ id, parentId: 'book-1', vCard: 'FN:Kim\n' });
    globalThis.browser.addressBooks.contacts.update = async (id) => { throw new Error(`contact with id=${id} could not be changed.`); };
    expect(await call('contacts_edit', { contact_id: '31', name: 'Kim Lee' }, 'save_confirm_exec')).toEqual({ error: 'The contact could not be changed.\ncontact_id: 31' });
    expect(shownLast()).toBe(`That didn't work: ${cardValue(`Error: contact with id=${contact} could not be changed.`)}`);
  });

  it('says to both that a contact edited meanwhile stays as it is', async () => {
    globalThis.browser.addressBooks.contacts.get = async (id) => ({ id, parentId: 'book-1', vCard: 'FN:Someone Else\n' });
    expect(await call('contacts_edit', { contact_id: '31', name: 'Kim Lee' }, 'save_confirm_exec')).toEqual({ error: CHANGED_MEANWHILE });
    expect(shownLast()).toBe(`That didn't work: ${cardValue(CHANGED_MEANWHILE)}`);
  });

  it('names an address book that is gone by its number when a contact in it is to be changed', async () => {
    globalThis.browser.addressBooks.contacts.list = gone;
    expect(await call('contacts_edit', { contact_id: '31', addressbook_id: '32', name: 'Kim Lee' })).toEqual({ error: 'The address book could not be read.\naddressbook_id: 32' });
  });

  it('names an address book that is gone by its number when a contact is to be saved in it, and shows the person what it showed before', async () => {
    globalThis.browser.addressBooks.contacts.create = gone;
    expect(await call('contacts_add', { addressbook_id: '32', name: 'Kim Lee' }, 'save_confirm_exec')).toEqual({ error: 'The contact could not be saved.\naddressbook_id: 32' });
    expect(shownLast()).toBe(`That didn't work: ${cardValue(`Error: addressBook with id=${book} could not be found.`)}`);
  });

  it('gives the default address book a number when it had none', async () => {
    globalThis.browser.storage.local.get = async (defaults) => ({ ...defaults, defaultAddressBookId: 'made-up default book' });
    globalThis.browser.addressBooks.contacts.create = gone;
    expect(await call('contacts_add', { name: 'Kim Lee' }, 'save_confirm_exec')).toEqual({ error: 'The contact could not be saved.\naddressbook_id: 33' });
    expect(ctx.idTranslation.idMap.get(33)).toBe('made-up default book');
  });

  it.each([['contacts_edit', 'changed'], ['contacts_add', 'saved']])('%s says only that it did not work when something else fails', async (name, done) => {
    const sessions = ctx.fsmSessions;
    ctx.fsmSessions = new Proxy({}, { set() { throw new Error(`no session for ${contact}`); } });
    try {
      expect(await call(name, { contact_id: '31', name: 'Kim Lee' })).toEqual({ error: `The contact could not be ${done}.` });
    } finally { ctx.fsmSessions = sessions; }
  });
});

describe.each(['template_read', 'template_toggle', 'template_edit', 'template_delete', 'template_share'])('%s', (name) => {
  it('names a template it cannot find by its number', async () => {
    ctx.idTranslation.idMap.set(41, 'made-up-template');
    expect(await call(name, { template_id: '41', enabled: true, name: 'New name' })).toEqual({ error: 'Template not found.', template_id: 41 });
  });
});

it('a link to an item in an answer still opens what the number names', () => {
  mail(9, 15);
  expect(processLLMResponseLLMtoTB('[Email](15)')).toContain(`mail-${running(9)}@example.com`);
});
