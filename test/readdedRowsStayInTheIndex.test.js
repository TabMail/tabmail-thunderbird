/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// #661: the attachment repair removes rows and adds them again. However many there are, and whichever call the add-on gives
// up on, every row is in the index once the helper has done what it was sent. The real indexer, engine and native adapter
// over a stand-in helper that does its writes in order, also those the add-on no longer waits for.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SETTINGS } from '../agent/modules/config.js';

vi.hoisted(() => { globalThis.browser = { storage: { onChanged: { addListener: () => {} }, local: { get: async () => ({}) } } }; }); // for the config
vi.mock('../agent/modules/utils.js', () => ({
  getRealSubject: async m => m.subject,
  getUniqueMessageKey: async m => `${m.folder.accountId}:${m.folder.path}:${m.headerMessageId}`,
  log: vi.fn(),
  safeGetFull: vi.fn(),
}));
vi.mock('../agent/modules/inboxContext.js', () => ({ getInboxForAccount: async () => null }));
vi.mock('../agent/modules/onMoved.js', () => ({ sanitizeMessageTags: async () => ({ stripped: false }) }));
vi.mock('../fts/bodyExtract.js', () => ({ extractPlainText: vi.fn() }));

const SIZE = SETTINGS.memoryManagement.embeddingRowsPerRequest;
const LIMIT = SETTINGS.memoryManagement.nativeRpcTimeoutMs;
const COUNT = 2 * SIZE + 10;
const ROOT = { id: 'account1://', accountId: 'account1', path: '/', name: 'Root' };
const INBOX = { id: 'account1://INBOX', accountId: 'account1', path: '/INBOX', name: 'INBOX' };
const sent = Date.now();
const messages = Array.from({ length: COUNT }, (_, i) => ({
  id: i + 1, headerMessageId: `m${i}@example.com`, subject: `Subject ${i}`, author: 'sender@example.com',
  recipients: ['me@example.com'], ccList: [], date: new Date(sent - i * 60000), folder: INBOX,
}));
/** A row as an old version stored it: "no attachments". */
const oldRow = i => ({
  msgId: `account1:/INBOX:m${i}@example.com`, folderId: 'tm-folder:v1:["account1","/INBOX"]', subject: `Subject ${i}`,
  from_: 'sender@example.com', to_: 'me@example.com', cc: 'cc@example.com', bcc: '', body: `stored body ${i}`,
  attachmentNames: `scan ${i} pdf`, dateMs: sent - i * 60000, hasAttachments: false, parsedIcsAttachments: `invite ${i}`,
});
const byId = rows => Object.fromEntries(rows.map(row => [row.msgId, row]));

let index, storage, busyBefore, repair;

/** Its writer does one request at a time; `busyBefore[method]` = [n, ms]: it does something else that long before the nth. */
function helper() {
  const receives = [], seen = {};
  let free = 0;
  const writes = {
    removeBatch({ ids }) { ids.forEach(id => index.delete(id)); return { ok: true, count: ids.length }; },
    indexBatch({ rows }) {
      const added = rows.filter(row => !index.has(row.msgId));
      added.forEach(row => index.set(row.msgId, row));
      return { ok: true, count: added.length, skippedDuplicates: rows.length - added.length };
    },
  };
  const answers = {
    hello: () => ({ hostVersion: '0.12.6', schemaVersion: 1, canSelfUpdate: false, capabilities: { folderMembershipV1: true } }),
    filterNewMessages: ({ rows }) => ({ newMsgIds: rows.map(row => row.msgId).filter(id => !index.has(id)) }),
    getMessageByMsgId: ({ msgId }) => index.get(msgId) ?? null,
  };
  return {
    onMessage: { addListener: fn => receives.push(fn) },
    onDisconnect: { addListener: () => {} },
    disconnect: () => {},
    postMessage({ id, method, params }) {
      const send = result => receives.forEach(fn => fn({ id, result }));
      if (!writes[method]) { queueMicrotask(() => send(answers[method]?.(params) ?? { ok: true })); return; }
      seen[method] = (seen[method] ?? 0) + 1;
      const [nth, ms] = busyBefore[method] ?? [];
      free = Math.max(free, Date.now()) + (seen[method] === nth ? ms : 0) + 1;
      setTimeout(() => send(writes[method](params)), free - Date.now());
    },
  };
}

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => ({ latest: { version: '0.12.6' } }) }));
  index = new Map(messages.map((_, i) => [oldRow(i).msgId, oldRow(i)]));
  storage = {};
  busyBefore = {};
  Object.assign(browser, {
    storage: { onChanged: { addListener: () => {} }, local: {
      get: async keys => typeof keys === 'string' ? (keys in storage ? { [keys]: storage[keys] } : {})
        : Object.fromEntries(Object.entries(keys ?? {}).map(([k, other]) => [k, storage[k] ?? other])),
      set: async values => { Object.assign(storage, structuredClone(values)); },
      remove: async keys => { [keys].flat().forEach(k => delete storage[k]); },
    } },
    runtime: {
      getManifest: () => ({ version: '1.12.7' }), getPlatformInfo: async () => ({ os: 'mac', arch: 'aarch64' }),
      sendMessage: async () => {}, connectNative: helper,
    },
    accounts: { list: async () => [{ id: 'account1', name: 'A', type: 'imap', rootFolder: ROOT }] },
    folders: { getSubFolders: async id => id === ROOT.id ? [INBOX] : [] },
    messages: { list: async () => ({ messages }), continueList: vi.fn() },
    tmHdr: { getHasAttachmentBulk: async ids => ids.map(() => true) },
    tmMsgNotify: { getFtsDataDir: async () => '/test/profile/extension-data' },
    tmUpdates: { showUpdateBar: async () => {} },
    alarms: { create: vi.fn(), clear: vi.fn(), onAlarm: { addListener: vi.fn() } },
  });
  const { initNativeFts } = await import('../fts/nativeEngine.js');
  const { ftsSearch } = await import('../fts/engine.js');
  const { indexMessages } = await import('../fts/indexer.js');
  await initNativeFts();
  /** One smart reindex; its repair's result, once the helper has done all it was sent. */
  repair = async () => {
    const ended = indexMessages(ftsSearch);
    await vi.runAllTimersAsync();
    return (await ended).attachmentRepair;
  };
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const repaired = byId(messages.map((_, i) => ({ ...oldRow(i), hasAttachments: true })));

describe('rows removed and added again stay in the index (#661)', () => {
  it('writes the flag into more rows than one request takes, and keeps everything else of them', async () => {
    expect(await repair()).toEqual({ repaired: COUNT, failedBatches: 0, accountsRepaired: ['account1'] });
    expect(Object.fromEntries(index)).toEqual(repaired);
  });

  it.each([
    ['the first re-add', { indexBatch: [1, LIMIT + 1000] }],
    ['the first remove and the re-add after it', { removeBatch: [1, 2 * LIMIT + 1000] }],
    ['a later re-add', { indexBatch: [2, LIMIT + 1000] }],
  ])('has every row when the add-on gives up on %s, and the next run repairs the rest', async (_, busy) => {
    busyBefore = busy;
    expect(await repair()).toMatchObject({ failedBatches: 1, accountsRepaired: [] });
    expect([...index.keys()].sort()).toEqual(Object.keys(repaired).sort());
    busyBefore = {};
    expect(await repair()).toMatchObject({ failedBatches: 0, accountsRepaired: ['account1'] });
    expect(Object.fromEntries(index)).toEqual(repaired);
  });
});
