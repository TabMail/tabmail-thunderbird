/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The privacy filter's job scopes: a reply precompute and a compose edit each send on a scope of their own (a fresh
// context per job; an edit a chat tool started, on the calling round's), read as their readers read the answer, and a
// reply a privacy stop ended is not sent again in the process. `sendChat` is a stand-in that records its options; the
// scopes it is given are built on the real engine, and test/privacyLoop.test.js runs `privacyScope` through the real
// `sendChat`.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrivacyEngine } from '../agent/modules/privacyFilter/exchange.js';
import { config } from './helpers/privacyFilter.js';
import { TEST_KEY } from "./helpers/privacyFilter.js";
import { textAnswer } from "./helpers/storedFields.js";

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
const { STRUCTURED_JSON_READER } = await import('../agent/modules/llm.js');
const { PRIVACY_REFUSED, PrivacyLoopScope, PrivacyToolLoop, _resetPrivacyRefusedJobs, privacyRefusal, privacyRefusedJobs } = await import('../agent/modules/privacyLoop.js');
const { TEXT_READER } = await import('../agent/modules/privacyFilter/exchange.js');
const { cacheReply } = await import('../agent/modules/replyGenerator.js');
const { runComposeEdit } = await import('../compose/modules/edit.js');

const engine = new PrivacyEngine(config, TEST_KEY);
const SHIPPED_PROTOCOL = SETTINGS.protocolVersion;
const header = { id: 1, headerMessageId: 'synthetic@example.com', subject: 'Plan', author: 'Ann <ann@example.com>', date: new Date().toISOString() };
/** The scope each recorded send was given, built as sendChat builds it. */
const scopes = () => h.send.mock.calls.map(([, options]) => options.privacyScope(engine));

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of Object.keys(h.store)) delete h.store[k];
  _resetPrivacyRefusedJobs();
});
afterEach(() => { SETTINGS.protocolVersion = SHIPPED_PROTOCOL; });

describe('a reply precompute', () => {
  it.each([['2.0.0', STRUCTURED_JSON_READER], ['1.11.6', null]])('at protocol %s is a job of its own, read as its reader reads it', async (protocol, reader) => {
    SETTINGS.protocolVersion = protocol;
    h.send.mockResolvedValue(textAnswer(protocol === '2.0.0' ? JSON.stringify({ body: 'Thanks.' }) : 'Body:\nThanks.'));
    await cacheReply('synthetic:one', header, {});
    await cacheReply('synthetic:two', header, {});
    const [one, two] = scopes();
    expect(one.flagsEveryRequest).toBe(true);
    expect(one.outer).toEqual([]);
    expect(one.context).not.toBe(two.context);
    expect(h.send.mock.calls.map(([, options]) => options.privacyReader)).toEqual([reader, reader]);
    expect(h.send.mock.calls[0][1].privacyLoop).toBeUndefined();
  });

  it('a reply a privacy stop ended is not sent again in this process; another failure is', async () => {
    h.send.mockResolvedValue({ err: 'The privacy filter stopped this request (frozenPrefix).', [PRIVACY_REFUSED]: true });
    await cacheReply('synthetic:stopped', header, {});
    await cacheReply('synthetic:stopped', header, {});
    expect(h.send).toHaveBeenCalledTimes(1);
    // Another key is its own job.
    await cacheReply('synthetic:other', header, {});
    expect(h.send).toHaveBeenCalledTimes(2);
    // A failure that is not a privacy stop is sent again (the control).
    h.send.mockResolvedValue({ err: 'Unavailable' });
    await cacheReply('synthetic:failed', header, {});
    await cacheReply('synthetic:failed', header, {});
    expect(h.send).toHaveBeenCalledTimes(4);
    expect(Object.keys(h.store)).toEqual([]);
  });

  it('a reply sent with no account key yet is tried again, and goes once the key exists', async () => {
    // As sendChat gives it when the key read fails (signed out, or before the background made the key).
    h.send.mockResolvedValue(privacyRefusal(Object.assign(new Error('no key'), { code: 'noKey' })));
    await cacheReply('synthetic:keyless', header, {});
    await cacheReply('synthetic:keyless', header, {});
    expect(h.send).toHaveBeenCalledTimes(2);
    expect(privacyRefusedJobs.has('reply', 'synthetic:keyless')).toBe(false);
    h.send.mockResolvedValue(textAnswer('Body:\nThanks.'));
    SETTINGS.protocolVersion = '1.11.6';
    await cacheReply('synthetic:keyless', header, {});
    expect(h.send).toHaveBeenCalledTimes(3);
    expect(Object.keys(h.store).some((key) => key.endsWith('synthetic:keyless'))).toBe(true);
  });

  it("is held by its own stop only: a message's stopped summary and action vote do not hold its reply, nor the reply theirs", async () => {
    privacyRefusedJobs.add('summary', 'synthetic:shared');
    privacyRefusedJobs.add('action', 'synthetic:shared');
    h.send.mockResolvedValue({ err: 'The privacy filter stopped this request (frozenPrefix).', [PRIVACY_REFUSED]: true });
    await cacheReply('synthetic:shared', header, {});
    await cacheReply('synthetic:shared', header, {});
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(privacyRefusedJobs.has('reply', 'synthetic:shared')).toBe(true);
    expect(privacyRefusedJobs.has('summary', 'synthetic:other')).toBe(false);
    await cacheReply('synthetic:other', header, {});
    expect(privacyRefusedJobs.has('summary', 'synthetic:other')).toBe(false);
    expect(privacyRefusedJobs.has('action', 'synthetic:other')).toBe(false);
  });
});

describe('a compose edit', () => {
  const emptyThenBody = () => {
    // The labelled reader finds no body in the first answer, so the edit retries once.
    h.send.mockResolvedValueOnce(textAnswer('Response: Expanded the draft.\n\nSubject: Plan\n\nHello team.'))
      .mockResolvedValueOnce(textAnswer('Subject: Plan\n\nBody:\nEdited draft.'));
  };

  it('a chat tool started sends on the calling round\'s scope, its body retry a new chain on the same scope', async () => {
    const outer = new PrivacyToolLoop(TEXT_READER, PrivacyLoopScope.job(engine));
    outer.prepare({ messages: [{ role: 'user', content: 'Your verification code is 482193.' }] });
    const round = outer.roundScope(outer.recorder());
    SETTINGS.protocolVersion = '1.11.6';
    emptyThenBody();
    const result = await runComposeEdit({ body: 'Draft.', request: 'Expand', privacyRound: round });
    expect(result.body).toBe('Edited draft.');
    expect(h.send).toHaveBeenCalledTimes(2);
    for (const scope of scopes()) {
      expect(scope.context).toBe(outer.context);
      expect(scope.outer).toEqual(outer.chain.sent);
    }
    expect(h.send.mock.calls.map(([, options]) => options.privacyLoop)).toEqual([undefined, undefined]);
  });

  it('with no round is one job: its body retry keeps the job\'s context, and the next edit gets a fresh one', async () => {
    SETTINGS.protocolVersion = '1.11.6';
    emptyThenBody();
    await runComposeEdit({ body: 'Draft.', request: 'Expand' });
    h.send.mockResolvedValueOnce(textAnswer('Subject: Plan\n\nBody:\nEdited draft.'));
    await runComposeEdit({ body: 'Draft.', request: 'Again' });
    const [first, retry, next] = scopes();
    expect(first.outer).toEqual([]);
    expect(first.flagsEveryRequest).toBe(true);
    expect(retry).toBe(first);
    expect(next.context).not.toBe(first.context);
  });

  it.each([['2.0.0', STRUCTURED_JSON_READER], ['1.11.6', null]])('at protocol %s reads both requests as readEditAnswer does', async (protocol, reader) => {
    SETTINGS.protocolVersion = protocol;
    h.send.mockResolvedValue({ assistant: '' });
    await runComposeEdit({ body: 'Draft.', request: 'Expand' });
    expect(h.send.mock.calls.map(([, options]) => options.privacyReader)).toEqual([reader, reader]);
  });
});
