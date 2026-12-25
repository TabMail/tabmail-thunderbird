/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// structuredJsonAnswers.test.js — from protocol 2.0.0 the backend sends the summary, the precache
// reply and every compose edit as one JSON object instead of labelled text. The add-on reads the
// format its protocol gets: JSON at 2.0.0 and later, labelled text below. Every case here sets
// SETTINGS.protocolVersion for the test (and restores it), so both forms are read whatever it ships at.
//
// The JSON answers below are the strings the backend's post-processor writes (JSON.stringify of
// the summary, precache reply and compose edit objects).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { textAnswer } from './helpers/storedFields.js';

const h = vi.hoisted(() => {
  globalThis.browser = {
    storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {} } },
    runtime: { getManifest: () => ({ version: '1.0.0' }) },
    tmHdr: { getHasReBulk: async ids => ids.map(() => false) },
    messages: { get: async () => ({ id: 2, subject: 'Example' }) },
  };
  return { send: vi.fn(), store: {} };
});

vi.mock('../agent/modules/llm.js', async importOriginal => ({ ...(await importOriginal()), sendChat: h.send }));
vi.mock('../agent/modules/idbStorage.js', () => ({
  get: vi.fn(async key => (typeof key === 'string' ? { [key]: h.store[key] } : Object.fromEntries(key.filter(k => k in h.store).map(k => [k, h.store[k]])))),
  // A copy, as IndexedDB stores a structured clone: the caller's later changes to the object are not stored.
  set: vi.fn(async obj => { Object.assign(h.store, structuredClone(obj)); }),
  remove: vi.fn(async keys => { for (const k of keys) delete h.store[k]; }),
  getAllKeys: vi.fn(async () => Object.keys(h.store)),
}));
vi.mock('../agent/modules/utils.js', async importOriginal => ({
  ...(await importOriginal()),
  log: vi.fn(),
  getUniqueMessageKey: vi.fn(async header => header?.headerMessageId ?? null),
  getIdentityForMessage: vi.fn(async () => null),
  getRealSubject: vi.fn(async header => header?.subject || ''),
  safeGetFull: vi.fn(async () => ({ parts: [{ contentType: 'text/plain', body: 'Synthetic message.' }] })),
  indexHeader: vi.fn(),
  saveChatLog: vi.fn(),
}));
vi.mock('../chat/modules/helpers.js', () => ({
  formatTimestampForAgent: () => 'synthetic-time',
  getUserName: async () => 'Example User',
  getSenderName: async () => 'Example User',
}));
vi.mock('../agent/modules/messagePrefilter.js', () => ({ analyzeEmailForReplyFilter: async () => ({ isNoReply: false, hasUnsubscribe: false }) }));
vi.mock('../agent/modules/promptGenerator.js', () => ({ getUserCompositionPrompt: async () => '', getUserKBPrompt: async () => '' }));
vi.mock('../agent/modules/deviceSync.js', () => ({ probeAICache: vi.fn(async () => null) }));
vi.mock('../agent/modules/senderFilter.js', () => ({ computeRecipientStatus: async () => '' }));
vi.mock('../chat/tools/core.js', () => ({ executeToolsHeadless: vi.fn() }));
vi.mock('../chat/modules/idTranslator.js', () => ({ createIsolatedContext: vi.fn() }));
vi.mock('../chat/modules/persistentChatStore.js', () => ({ loadIdMap: vi.fn(), saveIdMap: vi.fn(), saveIdMapImmediate: vi.fn() }));

const { SETTINGS } = await import('../agent/modules/config.js');
const { takesStructuredJson, processSummaryJson, processSummaryResponse, processReplyJson, processEditJson } = await import('../agent/modules/llm.js');
const { generateSummary } = await import('../agent/modules/summaryGenerator.js');
const { cacheReply } = await import('../agent/modules/replyGenerator.js');
const { runComposeEdit } = await import('../compose/modules/edit.js');

const SHIPPED_PROTOCOL = SETTINGS.protocolVersion;
beforeEach(() => {
  vi.clearAllMocks();
  for (const k of Object.keys(h.store)) delete h.store[k];
  SETTINGS.protocolVersion = '2.0.0';
});
afterEach(() => { SETTINGS.protocolVersion = SHIPPED_PROTOCOL; });

const summaryAnswer = (fields = {}) => JSON.stringify({
  todos: ['Reply to the invite', 'Book the room'],
  summary: 'The team meets on Friday.\nBring the draft.',
  reminder: { due_date: '2030-01-04', due_time: '09:30', content: 'Team meeting' },
  text_message: 'Meeting on Friday.',
  ...fields,
});
const replyAnswer = (fields = {}) => JSON.stringify({ subject: 'Re: Plan', body: 'Thanks, see you Friday.', text_message: 'Thanks!', change_command: '', ...fields });
const editAnswer = (fields = {}) => JSON.stringify({
  response: 'Done.', add_to: [], remove_to: [], add_cc: [], remove_cc: [], add_bcc: [], remove_bcc: [],
  subject: '', body: 'Edited draft.', text_message: 'Edited.', change_command: '', ...fields,
});

describe('takesStructuredJson', () => {
  it.each([
    ['1.11.6', false], ['1.99.99', false], ['1.11', false], ['2.0.0', true], ['2.0.1', true], ['2.1.0', true], ['10.0.0', true],
    ['2', true], ['2.0', true],
  ])('protocol %s takes JSON: %s', (version, expected) => {
    expect(takesStructuredJson(version)).toBe(expected);
  });

  it('reads the add-on protocol by default', () => {
    SETTINGS.protocolVersion = '1.11.6';
    expect(takesStructuredJson()).toBe(false);
    SETTINGS.protocolVersion = '2.0.0';
    expect(takesStructuredJson()).toBe(true);
  });
});

describe('processSummaryJson', () => {
  it('reads the summary into the same object the labelled reader returns', () => {
    expect(processSummaryJson(summaryAnswer())).toEqual({
      todos: '• Reply to the invite • Book the room',
      blurb: 'The team meets on Friday. Bring the draft.',
      reminder: { dueDate: '2030-01-04', dueTime: '09:30', content: 'Team meeting' },
    });
  });

  it('has no reminder when the backend sends none (null fields)', () => {
    const result = processSummaryJson(summaryAnswer({ reminder: { due_date: null, due_time: null, content: null } }));
    expect(result.reminder).toBeNull();
  });

  it('has no reminder without content, even with a date', () => {
    expect(processSummaryJson(summaryAnswer({ reminder: { due_date: '2030-01-04', due_time: null, content: ' ' } })).reminder).toBeNull();
  });

  it('keeps a reminder with no date or time, and drops a time that is not HH:MM', () => {
    expect(processSummaryJson(summaryAnswer({ reminder: { due_date: null, due_time: '9am', content: 'Call back' } })).reminder)
      .toEqual({ dueDate: null, dueTime: null, content: 'Call back' });
  });

  it('drops blank and "None" todos and puts each on one line', () => {
    expect(processSummaryJson(summaryAnswer({ todos: ['None', ' ', 'Sign\nthe form'] })).todos).toBe('• Sign the form');
  });

  // The labelled text the backend rebuilds from the same summary for a client below 2.0.0
  // (labelledSummaryText in its response post-processor).
  const labelledRebuild = ({ todos, summary, reminder }) => [
    `Todos:\n${todos.length > 0 ? todos.map(todo => `• ${todo}`).join('\n') : '• None'}`,
    `Two-line summary:\n${summary}`,
    `Reminder due date:\n${reminder.due_date ?? 'None'}`,
    `Reminder due time:\n${reminder.due_time ?? 'None'}`,
    `Reminder content:\n${reminder.content ?? 'None'}`,
  ].join('\n\n');

  it.each([
    ['no todos', { todos: [] }],
    ['todos', {}],
    ['no reminder', { reminder: { due_date: null, due_time: null, content: null } }],
    ['a reminder with no date or time', { reminder: { due_date: null, due_time: null, content: 'Call back' } }],
  ])('reads %s into the object the labelled reader makes of the same summary', (_name, fields) => {
    const summary = JSON.parse(summaryAnswer(fields));
    expect(processSummaryJson(JSON.stringify(summary))).toEqual(processSummaryResponse(labelledRebuild(summary)));
  });

  it('ignores keys it does not know', () => {
    expect(processSummaryJson(summaryAnswer({ later_field: 1 })).blurb).toBe('The team meets on Friday. Bring the draft.');
  });

  it.each([
    ['labelled text', 'Todos:\n- A\n\nTwo-line summary:\nB'],
    ['a fenced object', '```json\n' + summaryAnswer() + '\n```'],
    ['an array', '[]'],
    ['empty', ''],
  ])('is null for %s', (_name, text) => {
    expect(processSummaryJson(text)).toBeNull();
  });
});

describe('processReplyJson', () => {
  it('returns the body', () => {
    expect(processReplyJson(replyAnswer())).toBe('Thanks, see you Friday.');
  });

  it.each([
    ['a blank body', replyAnswer({ body: '  ' })],
    ['no body', JSON.stringify({ subject: 'Re: Plan' })],
    ['labelled text', 'Subject: Re: Plan\nBody: Thanks'],
    ['not JSON', 'Thanks, see you Friday.'],
  ])('is null for %s', (_name, text) => {
    expect(processReplyJson(text)).toBeNull();
  });
});

describe('processEditJson', () => {
  it('reads subject and body and leaves untouched recipient fields undefined', () => {
    expect(processEditJson(editAnswer({ subject: 'Plan', body: 'Edited draft.\n' }))).toEqual({
      subject: 'Plan', body: 'Edited draft.', toDelta: undefined, ccDelta: undefined, bccDelta: undefined,
    });
  });

  it('keeps the draft subject when the subject is blank', () => {
    expect(processEditJson(editAnswer({ subject: ' ' })).subject).toBeUndefined();
  });

  it('maps each recipient change to the delta the labelled reader returns', () => {
    const result = processEditJson(editAnswer({
      add_to: [{ name: 'Ann Example', email: 'ann@example.com' }, { name: '', email: 'Bo <bo@example.com>' }],
      remove_cc: ['Cy@Example.com'],
      remove_bcc: ['*'],
    }));
    expect(result.toDelta).toEqual({ adds: [{ name: 'Ann Example', email: 'ann@example.com' }, { name: 'Bo', email: 'bo@example.com' }], removes: [] });
    expect(result.ccDelta).toEqual({ adds: [], removes: ['cy@example.com'] });
    expect(result.bccDelta).toEqual({ adds: [], removes: ['*'] });
  });

  it.each([
    ['a blank body', { body: ' ' }],
    ['a missing body', { body: undefined }],
    ['an add with no address', { add_to: [{ name: 'Ann', email: '' }] }],
    ['an add naming two addresses', { add_cc: [{ name: '', email: 'a@example.com, b@example.com' }] }],
    ['an add that is not an object', { add_bcc: ['a@example.com'] }],
    ['a blank removal', { remove_to: [' '] }],
    ['a removal that is not an address', { remove_cc: ['Ann'] }],
    ['"*" beside another removal', { remove_to: ['*', 'a@example.com'] }],
    ['a recipient list that is not a list', { add_to: null }],
  ])('fails the edit (no body) for %s', (_name, fields) => {
    expect(processEditJson(editAnswer(fields))).toEqual({ message: undefined });
  });

  it.each([['labelled text', 'Subject: Plan\nBody: Edited'], ['not JSON', 'Edited draft.']])('fails the edit for %s', (_name, text) => {
    expect(processEditJson(text)).toEqual({ message: undefined });
  });
});

describe('the callers read JSON at protocol 2.0.0', () => {
  const header = { id: 1, headerMessageId: 'synthetic@example.com', subject: 'Plan', author: 'Ann <ann@example.com>', date: new Date().toISOString() };

  it('a summary is cached as the labelled reader would have cached it', async () => {
    h.send.mockResolvedValueOnce(textAnswer(summaryAnswer()));
    const result = await generateSummary(header);
    expect(result.blurb).toBe('The team meets on Friday. Bring the draft.');
    expect(h.store['summary:synthetic@example.com']).toEqual({
      todos: '• Reply to the invite • Book the room',
      blurb: 'The team meets on Friday. Bring the draft.',
      reminder: { dueDate: '2030-01-04', dueTime: '09:30', content: 'Team meeting' },
      // Its texts' entries (none in an unflagged answer).
      values: [],
    });
  });

  it('an unreadable summary caches nothing', async () => {
    h.send.mockResolvedValueOnce(textAnswer('Todos:\n- A\n\nTwo-line summary:\nB'));
    expect(await generateSummary(header)).toBeNull();
    expect(Object.keys(h.store)).toEqual([]);
  });

  it('a precache reply stores the body, never the JSON', async () => {
    h.send.mockResolvedValueOnce(textAnswer(replyAnswer()));
    await cacheReply('synthetic:key', header, {});
    expect(h.store['reply:synthetic:key'].reply).toBe('Thanks, see you Friday.');
  });

  it('an unreadable precache reply stores nothing', async () => {
    h.send.mockResolvedValueOnce(textAnswer(replyAnswer({ body: '' })));
    await cacheReply('synthetic:key', header, {});
    expect(Object.keys(h.store)).toEqual([]);
  });

  it('a compose edit applies the JSON subject, body and recipients, and keeps the raw answer as history', async () => {
    const answer = editAnswer({ subject: 'New plan', body: 'Edited draft.', add_to: [{ name: '', email: 'ann@example.com' }] });
    h.send.mockResolvedValueOnce(textAnswer(answer));
    const result = await runComposeEdit({ subject: 'Plan', body: 'Draft.', request: 'Add Ann' });
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(result.subject).toBe('New plan');
    expect(result.body).toBe('Edited draft.');
    expect(result.toDelta).toEqual({ adds: [{ name: '', email: 'ann@example.com' }], removes: [] });
    expect(result.ccDelta).toBeUndefined();
    expect(result.chatHistory[0].assistantResponse).toBe(answer);
  });

  it('a compose edit with a body and a recipient that is not one address is asked for once more', async () => {
    h.send.mockResolvedValueOnce(textAnswer(editAnswer({ add_cc: [{ name: 'Ann', email: 'Ann from work' }] }))).mockResolvedValueOnce(textAnswer(editAnswer()));
    const result = await runComposeEdit({ subject: 'Plan', body: 'Draft.', request: 'Copy Ann' });
    expect(h.send).toHaveBeenCalledTimes(2);
    expect(result.body).toBe('Edited draft.');
    expect(result.error).toBeUndefined();
  });

  it('a compose edit whose JSON is unreadable retries once, then fails with no body', async () => {
    h.send.mockResolvedValue(textAnswer(editAnswer({ remove_to: ['*', 'a@example.com'] })));
    const result = await runComposeEdit({ subject: 'Plan', body: 'Draft.', request: 'Edit' });
    expect(h.send).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ body: '', error: 'empty_edit_body' });
  });
});

describe('the callers read labelled text below 2.0.0', () => {
  beforeEach(() => { SETTINGS.protocolVersion = '1.11.6'; });

  it('a labelled summary is cached', async () => {
    h.send.mockResolvedValueOnce(textAnswer('Todos:\n- Reply\n\nTwo-line summary:\nThe team meets.\n\nReminder due date: none\nReminder content: none'));
    const result = await generateSummary({ id: 1, headerMessageId: 'old@example.com', subject: 'Plan', author: 'Ann', date: new Date().toISOString() });
    expect(result.blurb).toBe('The team meets.');
    expect(h.store['summary:old@example.com'].blurb).toBe('The team meets.');
  });

  it('a labelled precache reply stores its body', async () => {
    h.send.mockResolvedValueOnce(textAnswer('Subject: Re: Plan\nBody: Thanks.'));
    await cacheReply('synthetic:key', { id: 1, headerMessageId: 'old@example.com' }, {});
    expect(h.store['reply:synthetic:key'].reply).toBe('Thanks.');
  });

  it.each([['no Body: line', 'Subject: Re: Plan\n\nThanks.'], ['no label at all', 'Thanks.'], ['nothing after Body:', 'Subject: Re: Plan\nBody:  ']])('a precache reply with %s stores nothing, never the raw text', async (_name, text) => {
    h.send.mockResolvedValueOnce(textAnswer(text));
    await cacheReply('synthetic:key', { id: 1, headerMessageId: 'old@example.com' }, {});
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(Object.keys(h.store)).toEqual([]);
  });

  it('a labelled compose edit is applied', async () => {
    h.send.mockResolvedValueOnce(textAnswer('Subject: New plan\n+To: ann@example.com\nBody: Edited draft.'));
    const result = await runComposeEdit({ subject: 'Plan', body: 'Draft.', request: 'Add Ann' });
    expect(result).toMatchObject({ subject: 'New plan', body: 'Edited draft.', toDelta: { adds: [{ name: '', email: 'ann@example.com' }], removes: [] } });
  });
});
