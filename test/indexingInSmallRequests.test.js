/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// #661: emails go to the search helper a few at a time, one request after the other, so a slow computer answers each one
// before the add-on gives it up. The real native adapter over a stand-in helper that keeps its rows.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SETTINGS } from '../agent/modules/config.js';

vi.hoisted(() => { globalThis.browser = { storage: { onChanged: { addListener: () => {} }, local: { get: async () => ({}) } } }; }); // for the config
vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn() }));

const SIZE = SETTINGS.memoryManagement.embeddingRowsPerRequest;
const LIMIT = SETTINGS.memoryManagement.nativeRpcTimeoutMs;
const emails = n => Array.from({ length: n }, (_, i) => ({ msgId: `account:/Inbox:${i}@example.com`, folderId: 'inbox', subject: `Email ${i}`, body: 'text' }));

/** The helper: does one request at a time, needs `perEmail` ms for each new email, and stores a request's rows as it ends.
 * `refuse(n)`: the nth request is answered with an error. `goesAfter(n)`: the helper
 * goes away after its nth answer. `takesFolderIds(n)`: what the helper of the nth connection can. */
async function connect({ perEmail = 0, refuse = () => false, goesAfter = () => false, takesFolderIds = () => true } = {}) {
  vi.resetModules();
  const helper = { stored: new Set(), requests: [], waiting: 0, mostWaiting: 0, connections: 0, disconnect: null };
  let free = 0;
  browser.runtime = {
    getManifest: () => ({ version: '1.12.7' }),
    getPlatformInfo: async () => ({ os: 'mac', arch: 'aarch64' }),
    sendMessage: async () => {},
    connectNative: () => {
      const receives = [], ends = [];
      const folderMembershipV1 = takesFolderIds(++helper.connections);
      helper.disconnect = () => ends.forEach(fn => fn());
      return {
        onMessage: { addListener: fn => receives.push(fn) },
        onDisconnect: { addListener: fn => ends.push(fn) },
        disconnect: () => {},
        postMessage({ id, method, params }) {
          const send = reply => receives.forEach(fn => fn({ id, ...reply }));
          if (method !== 'indexBatch') {
            const result = method === 'hello' ? { hostVersion: '0.12.6', schemaVersion: 1, canSelfUpdate: false, capabilities: { folderMembershipV1 } } : { ok: true };
            queueMicrotask(() => send({ result }));
            return;
          }
          helper.requests.push(params.rows);
          helper.mostWaiting = Math.max(helper.mostWaiting, ++helper.waiting);
          const nth = helper.requests.length;
          const added = params.rows.filter(row => !helper.stored.has(row.msgId));
          free = Math.max(free, Date.now()) + added.length * perEmail;
          setTimeout(() => {
            helper.waiting--;
            if (refuse(nth)) { send({ error: 'indexBatch failed' }); return; }
            added.forEach(row => helper.stored.add(row.msgId));
            send({ result: { ok: true, count: added.length, skippedDuplicates: params.rows.length - added.length } });
            if (goesAfter(nth)) ends.forEach(fn => fn());
          }, free - Date.now());
        },
      };
    },
  };
  browser.tmMsgNotify = { getFtsDataDir: async () => '/test/profile/extension-data' };
  browser.tmUpdates = { showUpdateBar: async () => {} };
  browser.alarms = { create: vi.fn(), clear: vi.fn(), onAlarm: { addListener: vi.fn() } };
  const { initNativeFts, nativeFtsSearch } = await import('../fts/nativeEngine.js');
  await initNativeFts();
  /** The call's result, or its error's text, once the helper has done all it was sent. */
  helper.index = async (rows, wire) => {
    const ended = nativeFtsSearch.indexBatch(rows, wire).catch(error => error.message);
    await vi.runAllTimersAsync();
    return ended;
  };
  return helper;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ latest: { version: '0.12.6' } }) })));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('indexing emails in small requests (#661)', () => {
  it('gets all emails of a call indexed on a computer that needs longer for them than a request may take', async () => {
    const perEmail = 300;
    expect(250 * perEmail).toBeGreaterThan(LIMIT);
    const helper = await connect({ perEmail });
    expect(await helper.index(emails(250))).toEqual({ ok: true, count: 250, skippedDuplicates: 0 });
    expect(helper.stored.size).toBe(250);
  });

  it.each([1, SIZE - 1, SIZE, SIZE + 1, 3 * SIZE, 3 * SIZE + 4])('sends %i emails in order, none twice, one request after the other', async (n) => {
    const helper = await connect({ perEmail: 1 });
    const rows = emails(n);
    expect(await helper.index(rows)).toEqual({ ok: true, count: n, skippedDuplicates: 0 });
    expect(helper.requests.flat()).toEqual(rows);
    expect(helper.requests.map(r => r.length)).toEqual([...Array(Math.ceil(n / SIZE) - 1).fill(SIZE), n % SIZE || SIZE]);
    expect(helper.mostWaiting).toBe(1);
  });

  it('counts new emails and those already there over all requests', async () => {
    const helper = await connect();
    const rows = emails(3 * SIZE);
    await helper.index(rows.filter((_, i) => i % 3 === 0));
    const there = helper.stored.size;
    expect(await helper.index(rows)).toEqual({ ok: true, count: 3 * SIZE - there, skippedDuplicates: there });
  });

  it('fails when a request fails, sends no more, and the next try goes on from what is stored', async () => {
    const helper = await connect({ refuse: nth => nth === 3 });
    const rows = emails(5 * SIZE);
    expect(await helper.index(rows)).toBe('indexBatch failed');
    expect(helper.requests).toHaveLength(3);
    expect([...helper.stored]).toEqual(rows.slice(0, 2 * SIZE).map(r => r.msgId));
    expect(await helper.index(rows)).toEqual({ ok: true, count: 3 * SIZE, skippedDuplicates: 2 * SIZE });
  });

  it('fails when the helper goes away during a request, and keeps what is stored', async () => {
    const helper = await connect({ refuse: nth => { if (nth === 2) helper.disconnect(); return false; } });
    expect(await helper.index(emails(3 * SIZE))).toBe('Native helper disconnected');
    expect(helper.stored.size).toBeGreaterThanOrEqual(SIZE);
    expect(helper.requests).toHaveLength(2);
  });

  it.each([
    ['both take folder ids', () => true, true],
    ['only the first does', n => n === 1, false],
    ['only the second does', n => n === 2, false],
    ['neither does', () => false, false],
  ])('says whether every email went with its folder id when another helper takes over: %s', async (_, takesFolderIds, all) => {
    const helper = await connect({ takesFolderIds, goesAfter: nth => nth === 1 });
    await vi.advanceTimersByTimeAsync(LIMIT); // a new connection isn't tried again at once
    const wire = { withFolderIds: !all };
    expect(await helper.index(emails(2 * SIZE), wire)).toEqual({ ok: true, count: 2 * SIZE, skippedDuplicates: 0 });
    expect(helper.requests.map(r => 'folderId' in r[0])).toEqual([takesFolderIds(1), takesFolderIds(2)]);
    expect(wire.withFolderIds).toBe(all);
  });
});
