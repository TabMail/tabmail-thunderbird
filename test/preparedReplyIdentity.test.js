/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// preparedReplyIdentity.test.js — a reply window is offered a reply signed as the identity it sends from (#474).
// A prepared reply is written before any window exists, signed as the message's account's identity, and Thunderbird's
// Reply can open the window as another one (the alias the message was addressed to). The real compose tracker and
// the real reply generator run here; only the model, the peer, the store and Thunderbird's API are stand-ins.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ store: {}, peer: null, created: null, removed: null, window: {}, message: null, accounts: {}, defaultAccount: '' }));
vi.hoisted(() => {
  const event = () => ({ addListener() {}, removeListener() {} });
  const identities = () => Object.values(h.accounts).flatMap(a => a.identities);
  globalThis.browser = {
    runtime: { getManifest: () => ({ version: '1.0.0' }) },
    storage: { session: { get: async () => ({}), set: async () => {}, remove: async () => {} },  local: { get: async () => ({}), set: async () => {} }, onChanged: event() },
    tabs: { onCreated: { addListener: (fn) => { h.created = fn; }, removeListener() {} }, onRemoved: { addListener: (fn) => { h.removed = fn; }, removeListener() {} } },
    compose: { getComposeDetails: async () => structuredClone(h.window), onBeforeSend: event(), onAfterSend: event() },
    messages: { get: async () => structuredClone(h.message) },
    accounts: { get: async id => structuredClone(h.accounts[id] ?? null), getDefault: async () => structuredClone(h.accounts[h.defaultAccount]) },
    identities: { get: async id => structuredClone(identities().find(i => i.id === id) ?? null) },
  };
  globalThis.TabMailQuoteDetection = { splitPlainTextForQuote: text => ({ main: text, quote: '' }) };
});

vi.mock('../agent/modules/llm.js', async importOriginal => ({ ...(await importOriginal()), sendChat: vi.fn() }));
vi.mock('../agent/modules/idbStorage.js', () => ({
  get: vi.fn(async key => ({ [key]: structuredClone(h.store[key]) })),
  getAndClearFlag: vi.fn(async (key, flag) => {
    const value = structuredClone(h.store[key]);
    if (value?.[flag]) h.store[key] = { ...value, [flag]: false };
    return { [key]: value };
  }),
  set: vi.fn(async (rows) => { Object.assign(h.store, structuredClone(rows)); }),
  remove: vi.fn(async (keys) => { for (const key of [keys].flat()) delete h.store[key]; }),
  getAllKeys: vi.fn(async () => Object.keys(h.store)),
}));
vi.mock('../agent/modules/utils.js', async importOriginal => ({
  ...(await importOriginal()),
  log: vi.fn(),
  getUniqueMessageKey: async () => 'account:/Inbox:message@example.com',
  getRealSubject: async () => 'Synthetic subject',
  safeGetFull: async () => ({ parts: [{ contentType: 'text/plain', body: 'Synthetic message.' }] }),
  saveChatLog: vi.fn(),
}));
vi.mock('../agent/modules/tagHelper.js', () => ({ applyPriorityTag: vi.fn() }));
vi.mock('../agent/modules/promptGenerator.js', () => ({ getUserCompositionPrompt: async () => '', getUserKBPrompt: async () => '' }));
vi.mock('../agent/modules/deviceSync.js', () => ({ probeAIEntry: vi.fn(async () => h.peer) }));
vi.mock('../chat/tools/core.js', () => ({ executeToolsHeadless: vi.fn() }));
vi.mock('../chat/modules/idTranslator.js', () => ({ createIsolatedContext: vi.fn() }));

import { readFileSync } from 'node:fs';
import { forgetHeldReplies, initComposeHandlers } from '../agent/modules/composeTracker.js';
import { probeAIEntry } from '../agent/modules/deviceSync.js';
import { sendChat } from '../agent/modules/llm.js';

const KEY = 'reply:account:/Inbox:message@example.com';
const CODE = { kind: 'CODE', id: 'a1b2c3d4e5', value: '482193' };
const PREPARED = { reply: 'Prepared, signed Main Person.', values: [], ts: 1 };
const offered = () => h.store['activePrecompose:41'];
const signedAs = () => sendChat.mock.calls.map(([messages]) => messages[0].user_name);
/** Thunderbird opens a reply window that sends from `identityId`. */
const openReply = async (identityId) => {
  h.window = { type: 'reply', relatedMessageId: 7, subject: 'Re: Synthetic subject', identityId };
  await h.created({ id: 41 });
};

initComposeHandlers();
beforeEach(() => {
  vi.clearAllMocks();
  for (const key of Object.keys(h.store)) delete h.store[key];
  h.peer = null;
  h.message = { id: 7, headerMessageId: 'message@example.com', author: 'sender@example.com', recipients: ['alias@example.com'], ccList: [], folder: { accountId: 'main' } };
  h.accounts = {
    main: { id: 'main', email: 'main@example.com', identities: [
      { id: 'main1', name: 'Main Person', email: 'main@example.com' },
      { id: 'alias', name: 'Alias Person', email: 'alias@example.com' },
      { id: 'twin', name: 'Main Person', email: 'twin@example.com' },
    ] },
    other: { id: 'other', email: 'other@example.com', identities: [{ id: 'other1', name: 'Other Person', email: 'other@example.com' }] },
    local: { id: 'local', identities: [] },
  };
  h.defaultAccount = 'main';
  const stored = JSON.stringify({ subject: 'Re: Synthetic subject', body: 'Written now, [CODE_a1b2c3d4e5].', text_message: '', change_command: '' });
  sendChat.mockResolvedValue({ assistant: stored, assistant_encoded: { text: stored, values: [CODE] } });
});

describe('a reply window is offered a reply signed as the identity it sends from (#474)', () => {
  it.each([
    ['the account\'s own identity', 'main1'],
    ['another identity with the same name', 'twin'],
  ])('sending from %s, it is offered the prepared reply', async (_, identityId) => {
    h.store[KEY] = PREPARED;
    await openReply(identityId);
    expect(offered()).toEqual({ content: PREPARED.reply, values: [], directReplace: false });
    expect(sendChat).not.toHaveBeenCalled();
  });

  it('when Thunderbird names no identity, it is offered the prepared reply', async () => {
    h.message.folder.accountId = 'other';
    h.store[KEY] = PREPARED;
    await openReply(undefined);
    expect(offered().content).toBe(PREPARED.reply);
    expect(sendChat).not.toHaveBeenCalled();
  });

  it.each([['another name', 'alias'], ['the account\'s own', 'main1']])(
    'a window sending under %s, closed before its reply is written, leaves none for a later window', async (_, identityId) => {
      const answer = await sendChat();
      let finish;
      sendChat.mockClear().mockReturnValue(new Promise((resolve) => { finish = () => resolve(answer); }));
      const opening = openReply(identityId);
      await vi.waitFor(() => expect(sendChat).toHaveBeenCalledTimes(1));
      await h.removed(41);
      finish();
      await opening;
      expect(offered()).toBeUndefined();
    });

  it.each([['with a prepared reply', PREPARED], ['with none', undefined]])(
    'sending from an identity with another name, %s, its reply is written then in that name and kept to that window', async (_, prepared) => {
      if (prepared) h.store[KEY] = prepared;
      // A peer's reply is a prepared one too: signed as the account's identity.
      h.peer = { reply: 'From a peer, signed Main Person.', replyValues: [] };
      await openReply('alias');
      expect(signedAs()).toEqual(['Alias Person']);
      // The user is waiting: not queued behind the inbox scan's requests.
      expect(sendChat.mock.calls[0][1].ignoreSemaphore).toBe(true);
      expect(offered()).toEqual({ content: 'Written now, [CODE_a1b2c3d4e5].', values: [CODE], directReplace: false });
      expect(h.store[KEY]).toEqual(prepared);
      expect(probeAIEntry).not.toHaveBeenCalled();
    });

  it('when that reply cannot be written, the window is offered none, never one in another name', async () => {
    h.store[KEY] = PREPARED;
    sendChat.mockResolvedValue({ err: 'synthetic failure' });
    await openReply('alias');
    expect(sendChat).toHaveBeenCalledTimes(1);
    expect(offered()).toBeUndefined();
    expect(h.store[KEY]).toEqual(PREPARED);
  });

  it('a draft the chat wrote for the window is used whatever identity it sends from', async () => {
    h.store[KEY] = { reply: 'The chat\'s draft.', source: 'chat_compose', ts: 1, directReplace: true };
    await openReply('alias');
    expect(offered()).toEqual({ content: 'The chat\'s draft.', directReplace: true });
    expect(sendChat).not.toHaveBeenCalled();
  });

  it('a message whose account has no identity was prepared in the default account\'s name', async () => {
    h.message.folder.accountId = 'local';
    h.store[KEY] = PREPARED;
    await openReply('main1');
    expect(offered().content).toBe(PREPARED.reply);
    expect(sendChat).not.toHaveBeenCalled();
    await openReply('other1');
    expect(signedAs()).toEqual(['Other Person']);
    expect(offered().content).toBe('Written now, [CODE_a1b2c3d4e5].');
  });

  it('with no prepared reply, a window sending from the account\'s own identity has one prepared as before', async () => {
    await openReply('main1');
    expect(signedAs()).toEqual(['Main Person']);
    expect(probeAIEntry).toHaveBeenCalledTimes(1);
    expect(h.store[KEY]).toMatchObject({ reply: 'Written now, [CODE_a1b2c3d4e5].', values: [CODE] });
    expect(offered()).toEqual({ content: 'Written now, [CODE_a1b2c3d4e5].', values: [CODE], directReplace: false });
  });

  // Closing a window clears what is held for it, a crash does not, and tab ids are given again after a start.
  it('after a crash, the next start clears what was held for the old windows and nothing else', async () => {
    h.store[KEY] = PREPARED;
    await openReply('main1');
    expect(offered().content).toBe(PREPARED.reply);
    await startThunderbird();
    await vi.waitFor(() => expect(offered()).toBeUndefined());
    expect(h.store).toEqual({ [KEY]: PREPARED });
  });

  it('a store that cannot be read at the start stops nothing else that runs then', async () => {
    const { getAllKeys } = await import('../agent/modules/idbStorage.js');
    getAllKeys.mockRejectedValueOnce(new Error('synthetic failure'));
    const ran = await startThunderbird();
    expect(ran).toEqual(['enforceMailSyncPrefs', 'checkAndShowWelcomeWizard']);
  });
});

/** Runs background.js's own start listener with the real `forgetHeldReplies`; the other steps it ran, in order. */
async function startThunderbird() {
  const source = readFileSync(new URL('../agent/background.js', import.meta.url), 'utf8');
  const [, body] = source.match(/browser\.runtime\.onStartup\.addListener\(async \(\) => \{\n([\s\S]*?)\n\}\);/);
  const ran = [];
  const step = name => async () => { ran.push(name); };
  const start = new Function('log', 'forgetHeldReplies', 'enforceMailSyncPrefs', 'checkAndShowWelcomeWizard', `return (async () => {${body}})();`);
  await start(() => {}, forgetHeldReplies, step('enforceMailSyncPrefs'), step('checkAndShowWelcomeWizard'));
  return ran;
}
