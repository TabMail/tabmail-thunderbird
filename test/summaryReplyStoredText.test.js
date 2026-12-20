/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A summary and a cached reply are stored AI text: each is stored as the model wrote it (its hidden values as keyed
// ids), with the entries of those ids in the same record (`values`). A summary a peer sends keeps the entries inside it,
// a reply the entries beside it (`replyValues`), and the receiver stores them with the text. Screens and requests read
// the record's own entries (storedText.js).

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

const h = vi.hoisted(() => {
  globalThis.browser = {
    storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {} } },
    runtime: { getManifest: () => ({ version: '1.0.0' }) },
    tmHdr: { getHasReBulk: async ids => ids.map(() => false) },
    messages: { get: async () => ({ id: 2, subject: 'Example' }) },
  };
  return { send: vi.fn(), store: {}, peer: null };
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
// A peer's answer to a probe, as the relay hands it over (null: no peer holds it).
vi.mock('../agent/modules/deviceSync.js', () => ({
  probeAICache: vi.fn(async (id, field) => h.peer?.[field] ?? null),
  probeAIEntry: vi.fn(async (id, field) => (h.peer?.[field] ? h.peer : null)),
}));
vi.mock('../agent/modules/senderFilter.js', () => ({ computeRecipientStatus: async () => '' }));
vi.mock('../chat/tools/core.js', () => ({ executeToolsHeadless: vi.fn() }));
vi.mock('../chat/modules/idTranslator.js', () => ({ createIsolatedContext: vi.fn() }));
vi.mock('../chat/modules/persistentChatStore.js', () => ({ loadIdMap: vi.fn(), saveIdMap: vi.fn(), saveIdMapImmediate: vi.fn() }));

const { SETTINGS } = await import('../agent/modules/config.js');
const { generateSummary } = await import('../agent/modules/summaryGenerator.js');
const { cacheReply } = await import('../agent/modules/replyGenerator.js');
const { decodedSummary, decodedText } = await import('../agent/modules/storedText.js');

const CODE = { kind: 'CODE', id: 'a1b2c3d4e5', value: '482193' };
const VECTOR_SUMMARY = JSON.parse(readFileSync(new URL('./device-sync-vectors.json', import.meta.url), 'utf8'))
  .probe.cases.find((c) => c.id === 'summary-with-entries');
const header = { id: 1, headerMessageId: 'synthetic@example.com', subject: 'Plan', author: 'Ann <ann@example.com>', date: new Date().toISOString() };
const SHIPPED_PROTOCOL = SETTINGS.protocolVersion;

/** A flagged answer as the send step gives it: restored for immediate use, and its stored form with its entries. */
const flagged = (restored, stored, values) => ({ assistant: restored, assistant_encoded: { text: stored, values } });
const summaryJson = (code) => JSON.stringify({
  todos: [`Confirm code ${code}`],
  summary: `Your code is ${code}.`,
  reminder: { due_date: '2030-01-04', due_time: null, content: `Use ${code}` },
  text_message: 'Code.',
});
const replyJson = (code) => JSON.stringify({ subject: 'Re: Code', body: `Thanks, I used ${code}.`, text_message: '', change_command: '' });

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of Object.keys(h.store)) delete h.store[k];
  h.peer = null;
});

describe.each(['2.0.0', '1.0.0'])('at protocol %s', (protocol) => {
  beforeEach(() => { SETTINGS.protocolVersion = protocol; return () => { SETTINGS.protocolVersion = SHIPPED_PROTOCOL; }; });
  const structured = protocol === '2.0.0';
  const summaryAnswer = (code) => (structured ? summaryJson(code) : `Todos:\n- Confirm code ${code}\n\nTwo-line summary:\nYour code is ${code}.\n\nReminder due date: 2030-01-04\nReminder content: Use ${code}`);
  const replyAnswer = (code) => (structured ? replyJson(code) : `Subject: Re: Code\nBody: Thanks, I used ${code}.`);

  it('a summary is stored with its ids and their entries, returned so, and decodes to the values', async () => {
    h.send.mockResolvedValueOnce(flagged(summaryAnswer('482193'), summaryAnswer('[CODE_a1b2c3d4e5]'), [CODE]));
    const result = await generateSummary(header);
    const stored = h.store['summary:synthetic@example.com'];
    const { values, ...texts } = stored;
    expect(JSON.stringify(texts)).not.toContain('482193');
    expect(stored.blurb).toContain('[CODE_a1b2c3d4e5]');
    expect(stored.reminder.content).toContain('[CODE_a1b2c3d4e5]');
    // The reminder is stored in the shape the shared vectors' probe records use (`summary-with-entries`).
    expect(stored.reminder.dueDate).toBe('2030-01-04');
    expect(Object.keys(stored.reminder).sort()).toEqual(Object.keys(VECTOR_SUMMARY.stored.summary.reminder).sort());
    expect(stored.values).toEqual([CODE]);
    // The caller gets the stored form, as a cache hit gives it.
    expect(result.blurb).toBe(stored.blurb);
    expect(result.values).toEqual([CODE]);
    const shown = await decodedSummary(result);
    expect(shown.blurb).toContain('482193');
    expect(shown.todos).toContain('482193');
    expect(shown.reminder.content).toContain('482193');
  });

  it('a cached reply is stored with its ids and their entries, and decodes to the values', async () => {
    h.send.mockResolvedValueOnce(flagged(replyAnswer('482193'), replyAnswer('[CODE_a1b2c3d4e5]'), [CODE]));
    await cacheReply('synthetic:key', header, {});
    const stored = h.store['reply:synthetic:key'];
    expect(stored.reply).toBe('Thanks, I used [CODE_a1b2c3d4e5].');
    expect(stored.values).toEqual([CODE]);
    expect(await decodedText(stored.reply, stored.values)).toBe('Thanks, I used 482193.');
  });
});

describe('a peer\'s answer', () => {
  it('a peer summary is stored with the entries inside it, and decodes to the values', async () => {
    h.peer = { summary: { blurb: 'Your code is [CODE_a1b2c3d4e5].', todos: '', detailed: '', reminderDate: null, reminderTime: null, reminderContent: null, values: [CODE] } };
    const result = await generateSummary(header);
    expect(h.send).not.toHaveBeenCalled();
    expect(h.store['summary:synthetic@example.com']).toMatchObject({ blurb: 'Your code is [CODE_a1b2c3d4e5].', values: [CODE] });
    expect((await decodedSummary(result)).blurb).toBe('Your code is 482193.');
  });

  // The shared Device Sync vectors' probe cases (the same file the iOS app reads): what the asking device keeps from an
  // answer. The time stamp is the receiver's own and is left out of the comparison.
  const PROBE_CASES = JSON.parse(readFileSync(new URL('./device-sync-vectors.json', import.meta.url), 'utf8')).probe.cases;
  const withoutTs = ({ ts, ...rest }) => rest;
  it.each(PROBE_CASES.map(c => [c.id, c]))('keeps probe case %s as the vectors say', async (_id, c) => {
    h.peer = c.answer;
    if (c.kept.summary) {
      await generateSummary(header);
      expect(withoutTs(h.store['summary:synthetic@example.com'])).toEqual(c.kept.summary);
    }
    if (c.kept.reply) {
      await cacheReply('synthetic:key', header, {});
      expect(withoutTs(h.store['reply:synthetic:key'])).toEqual(c.kept.reply);
    }
    expect(h.send).not.toHaveBeenCalled();
  });

  it('a peer reply is stored with the entries sent beside it, and decodes to the values', async () => {
    h.peer = { reply: 'Thanks, I used [CODE_a1b2c3d4e5].', replyValues: [CODE] };
    await cacheReply('synthetic:key', header, {});
    expect(h.send).not.toHaveBeenCalled();
    const stored = h.store['reply:synthetic:key'];
    expect(stored).toMatchObject({ reply: 'Thanks, I used [CODE_a1b2c3d4e5].', values: [CODE] });
    expect(await decodedText(stored.reply, stored.values)).toBe('Thanks, I used 482193.');
  });
});
