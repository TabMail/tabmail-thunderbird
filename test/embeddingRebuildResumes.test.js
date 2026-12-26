/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// #659: the refill of the search data (the embeddings) goes on after Thunderbird was closed, whenever that was, and what
// an earlier refill left behind never makes a later one skip rows. The real engine and native adapter over a stand-in
// helper that keeps its rows, as the helper's database does, from one start to the next.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { SETTINGS } from '../agent/modules/config.js';

vi.hoisted(() => { globalThis.browser = { storage: { onChanged: { addListener: () => {} }, local: { get: async () => ({}) } } }; }); // for the config
vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn() }));
vi.mock('../fts/incrementalIndexer.js', () => ({ initIncrementalIndexer: vi.fn(async () => {}) }));
vi.mock('../fts/maintenanceScheduler.js', () => ({ initMaintenanceScheduler: vi.fn(async () => {}) }));
vi.mock('../fts/memoryIndexer.js', () => ({ migrateExistingChatHistory: vi.fn(async () => ({ migrated: false })) }));
const mockIndexMessages = vi.hoisted(() => vi.fn());
vi.mock('../fts/indexer.js', () => ({ indexMessages: mockIndexMessages }));

const BATCH = SETTINGS.memoryManagement.embeddingRebuildBatchSize;
const REFILL = ['rebuildEmbeddingsStart', 'rebuildEmbeddingsBatch'];

/** What stays on disk between two starts: the add-on's storage and the helper's rows. `data` is the schema version whose
 * model made a row's search data, or null. */
function makeDisk({ emails, memory = 0, data = null, schemaVersion = 1 }) {
  const rows = n => Array.from({ length: n }, (_, i) => ({ rowid: i + 1, data }));
  return { store: { ftsLastIndexedSchemaVersion: 1 }, email: rows(emails), memory: rows(memory), schemaVersion };
}

/** One start of Thunderbird on `disk`. `quit(n, method)` true: Thunderbird is closed as the helper has done its nth refill
 * request, before the add-on has its answer ('unanswered') or as it sends its next refill request ('answered'). A clear
 * counts as one.
 * `perEmail`: the ms the helper needs for one email's search data. `unstored`: the refill's progress can't be stored. */
async function start(disk, { quit = () => false, refuse = () => false, perEmail = 0, unstored = false } = {}) {
  vi.resetModules();
  const s = { calls: [], progress: [], listeners: new Set(), closed: false };
  const gone = new Promise(() => {});
  const { store } = disk;
  const answer = (method, params) => {
    if (method === 'hello') return { hostVersion: '0.12.6', schemaVersion: disk.schemaVersion, canSelfUpdate: false };
    if (method === 'init') return { dbPath: '/test/profile/index.sqlite' };
    if (method === 'stats') return { ok: true, docs: disk.email.length, vecDocs: disk.email.filter(r => r.data).length };
    if (method === 'clear') disk.email = [];
    if (method === 'rebuildEmbeddingsStart') {
      for (const row of [...disk.email, ...disk.memory]) row.data = null;
      return { ok: true, emailTotal: disk.email.length, memoryTotal: disk.memory.length };
    }
    if (method === 'rebuildEmbeddingsBatch') {
      const batch = disk[params.target].filter(r => r.rowid > params.lastRowid).slice(0, params.batchSize);
      for (const row of batch) row.data = disk.schemaVersion;
      return { ok: true, target: params.target, lastRowid: batch.at(-1)?.rowid ?? params.lastRowid, processed: batch.length, embedded: batch.length, done: batch.length < params.batchSize };
    }
    return { ok: true };
  };
  // Once closed, nothing of this start is stored, sent or answered any more.
  const alive = fn => async (...args) => (s.closed ? gone : fn(...args));
  globalThis.browser = {
    storage: { onChanged: { addListener: () => {} }, local: {
      get: alive(keys => structuredClone(typeof keys === 'string' ? { [keys]: store[keys] }
        : Array.isArray(keys) ? Object.fromEntries(keys.map(k => [k, store[k]])) : { ...keys, ...store })),
      set: alive(values => { if (unstored && STATUS in values) throw new Error('synthetic full disk'); Object.assign(store, structuredClone(values)); }),
      remove: alive(keys => { for (const k of [keys].flat()) delete store[k]; }),
      getKeys: alive(() => Object.keys(store)),
    } },
    runtime: {
      getManifest: () => ({ version: '1.12.7' }),
      getPlatformInfo: async () => ({ os: 'mac', arch: 'aarch64' }),
      onMessage: { addListener: fn => s.listeners.add(fn), removeListener: fn => s.listeners.delete(fn) },
      sendMessage: async ({ type, phase, processed, embedded, total }) => { if (type === 'ftsProgress') s.progress.push({ phase, processed, embedded, total }); },
      connectNative: () => {
        const receives = [];
        return {
          onMessage: { addListener: fn => receives.push(fn) },
          onDisconnect: { addListener: () => {} },
          disconnect: () => {},
          postMessage({ id, method, params }) {
            if (s.closing && REFILL.includes(method)) s.closed = true;
            if (s.closed) return;
            s.calls.push(method);
            const reply = refuse(method) ? { id, error: `${method} failed` } : { id, result: answer(method, params) };
            const counted = [...REFILL, 'clear'];
            const when = counted.includes(method) && quit(s.calls.filter(m => counted.includes(m)).length, method);
            if (when === 'unanswered') { s.closed = true; return; }
            s.closing = when === 'answered';
            const send = () => receives.forEach(fn => fn(structuredClone(reply)));
            if (perEmail && reply.result?.processed) setTimeout(send, reply.result.processed * perEmail);
            else queueMicrotask(send);
          },
        };
      },
    },
    tmMsgNotify: { getFtsDataDir: async () => '/test/profile/extension-data' },
    tmUpdates: { showUpdateBar: async () => {} },
    alarms: { create: vi.fn(), clear: vi.fn(), onAlarm: { addListener: vi.fn() } },
  };
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ latest: { version: '0.12.6' } }) })));
  const engine = await import('../fts/engine.js');
  s.send = message => new Promise(resolve => { for (const fn of s.listeners) fn({ type: 'fts', ...message }, {}, resolve); });
  s.count = method => s.calls.filter(m => m === method).length;
  // A start whose Thunderbird is closed never ends by itself.
  await Promise.race([engine.initFtsEngine(), settle()]);
  await settle();
  return s;
}
const settle = async () => { for (let n = 0; n < 30; n++) await new Promise(resolve => setTimeout(resolve, 0)); };
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const STATUS = 'fts_embedding_rebuild_status';
const stoppedAt = (rowid, total) => ({ interrupted: true, schemaVersion: 1, phase: 'email', emailTotal: total, emailLastRowid: rowid, emailProcessed: rowid, emailEmbedded: rowid });
const without = disk => [...disk.email, ...disk.memory].filter(r => r.data !== disk.schemaVersion).length;
// 3 batches of emails and 2 of the chat memory: a start and 5 batches.
const SIZE = { emails: 2 * BATCH + 10, memory: BATCH + 5 };
const REQUESTS = 6;

describe('a refill of the search data that Thunderbird was closed in (#659)', () => {
  it('is one refill when nothing closes it, and leaves nothing stored', async () => {
    const disk = makeDisk(SIZE);
    const s = await start(disk);
    expect({ start: s.count('rebuildEmbeddingsStart'), batches: s.count('rebuildEmbeddingsBatch') }).toEqual({ start: 1, batches: REQUESTS - 1 });
    expect(without(disk)).toBe(0);
    expect(disk.store).not.toHaveProperty(STATUS);
    const next = await start(disk);
    expect(next.calls.filter(m => REFILL.includes(m))).toEqual([]);
  });

  const points = Array.from({ length: REQUESTS }, (_, i) => i + 1).flatMap(n => [[n, 'unanswered'], [n, 'answered']]);
  it.each(points)('is finished by the next start when it was closed at request %i, %s', async (n, when) => {
    const disk = makeDisk(SIZE);
    const first = await start(disk, { quit: nth => nth === n && when });
    expect(first.calls.filter(m => REFILL.includes(m))).toHaveLength(n);
    await start(disk);
    expect(without(disk)).toBe(0);
    expect(disk.store).not.toHaveProperty(STATUS);
  });

  it.each([2, 3, 5])('tells how far it is as if it had not been stopped, after request %i', async (n) => {
    const whole = (await start(makeDisk(SIZE))).progress;
    const disk = makeDisk(SIZE);
    await start(disk, { quit: nth => nth === n && 'answered' });
    const { progress } = await start(disk);
    expect(progress.length).toBeGreaterThan(1);
    expect(progress).toEqual(whole.slice(-progress.length));
  });

  it('gets to its end when its progress cannot be stored', async () => {
    const disk = makeDisk(SIZE);
    await start(disk, { unstored: true });
    expect(without(disk)).toBe(0);
  });

  it('gets further with each start, though each is closed after two requests', async () => {
    const disk = makeDisk(SIZE);
    const left = [];
    let starts = 0;
    for (; starts < 10 && (starts === 0 || disk.store[STATUS]); starts++) {
      await start(disk, { quit: nth => nth === 2 && 'answered' });
      left.push(without(disk));
    }
    expect(left).toEqual([2 * BATCH + 15, BATCH + 5, 5, 0]);
  });

  it('keeps the search data of the emails that came in while it was stopped, and fills in the rest', async () => {
    const disk = makeDisk(SIZE);
    await start(disk, { quit: nth => nth === 2 && 'answered' });
    disk.email.push({ rowid: SIZE.emails + 1, data: 1 }, { rowid: SIZE.emails + 2, data: null });
    const s = await start(disk);
    expect(s.count('rebuildEmbeddingsStart')).toBe(0);
    expect(without(disk)).toBe(0);
  });

  it('goes on when the rebuild command asks for it, too', async () => {
    const disk = makeDisk({ emails: 3 * BATCH, data: 1 });
    const s = await start(disk);
    disk.email.slice(BATCH).forEach(r => { r.data = null; });
    disk.store[STATUS] = stoppedAt(BATCH, 3 * BATCH);
    const result = await s.send({ cmd: 'rebuildEmbeddings' });
    expect(result).toMatchObject({ ok: true, emailTotal: 3 * BATCH, emailEmbedded: 3 * BATCH });
    expect(s.count('rebuildEmbeddingsStart')).toBe(0);
    expect(without(disk)).toBe(0);
  });

  it('is tried again at the next start when the helper has no model yet', async () => {
    const disk = makeDisk(SIZE);
    await start(disk, { refuse: method => REFILL.includes(method) });
    expect(disk.store).not.toHaveProperty(STATUS);
    await start(disk);
    expect(without(disk)).toBe(0);
  });
});

// The helper answers a request once every email in it is done, and the add-on waits for an answer only so long.
it('a refill gets to its end on a computer that needs a second for each email (#659)', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const disk = makeDisk({ emails: 600, memory: 600 });
  let started = false;
  start(disk, { perEmail: 1000 }).then(() => { started = true; });
  while (!started) { await vi.advanceTimersByTimeAsync(1); await new Promise(resolve => setImmediate(resolve)); }
  await vi.advanceTimersByTimeAsync(1200 * 1000);
  vi.useRealTimers();
  await settle();
  expect(without(disk)).toBe(0);
  expect(disk.store).not.toHaveProperty(STATUS);
});

describe('what a stopped refill left behind (#659)', () => {
  it('is not used after an update that needs all search data anew', async () => {
    const disk = makeDisk(SIZE);
    await start(disk, { quit: nth => nth === 3 && 'answered' });
    expect(disk.store[STATUS]).toBeDefined();
    disk.schemaVersion = 2;
    const s = await start(disk);
    expect(s.count('rebuildEmbeddingsStart')).toBe(1);
    expect(without(disk)).toBe(0);
    expect(disk.store.ftsLastIndexedSchemaVersion).toBe(2);
  });

  it('is used by the update\'s own refill, which is not started over at each start', async () => {
    const disk = makeDisk({ ...SIZE, data: 1, schemaVersion: 2 });
    await start(disk, { quit: nth => nth === 3 && 'answered' });
    const s = await start(disk);
    expect(s.count('rebuildEmbeddingsStart')).toBe(0);
    expect(s.count('rebuildEmbeddingsBatch')).toBe(REQUESTS - 1 - 2);
    expect(without(disk)).toBe(0);
  });

  it('is not used when an older version of the add-on stored it, without a schema version', async () => {
    const disk = makeDisk(SIZE);
    disk.store[STATUS] = { ...stoppedAt(BATCH, SIZE.emails), schemaVersion: undefined };
    await start(disk);
    expect(without(disk)).toBe(0);
  });

  // A refill's start takes the search data of the emails and of the chat memory; a clear takes the emails alone.
  const CLEARED = ['clear', 'reindexAll'].flatMap(cmd => [[2, 'the emails'], [5, 'the chat memory']].flatMap(([n, phase]) => [[cmd, phase, 'with', n, 1], [cmd, phase, 'without', n, null]]));
  it.each(CLEARED)('is right after a %s, stopped in %s: the emails indexed anew %s a model, and the chat memory, all have theirs', async (cmd, _phase, _with, n, data) => {
    const disk = makeDisk(SIZE);
    const indexAnew = async () => { disk.email = makeDisk({ emails: SIZE.emails, data }).email; return { ok: true }; };
    mockIndexMessages.mockImplementation(indexAnew);
    await start(disk, { quit: nth => nth === n && 'answered' });
    // The helper answers no request of the refill, so this start cannot go on with it.
    const s = await start(disk, { refuse: method => REFILL.includes(method) });
    await s.send({ cmd });
    if (cmd === 'clear') await indexAnew();
    expect(without(disk)).toBeGreaterThan(0);
    await start(disk);
    expect(without(disk)).toBe(0);
    expect(disk.store).not.toHaveProperty(STATUS);
  });

  it('is right when Thunderbird was closed in the clear itself, once the emails were gone', async () => {
    const disk = makeDisk(SIZE);
    await start(disk, { quit: nth => nth === 2 && 'answered' });
    const s = await start(disk, { refuse: method => REFILL.includes(method), quit: (_nth, method) => method === 'clear' && 'unanswered' });
    s.send({ cmd: 'clear' });
    await settle();
    expect(disk.email).toEqual([]);
    disk.email = makeDisk({ emails: SIZE.emails }).email;
    const next = await start(disk);
    expect(without(disk)).toBe(0);
    // It counts from the first email again.
    expect(next.progress[0]).toMatchObject({ phase: 'email', processed: 0, embedded: 0 });
    expect(next.progress.at(-1)).toEqual({ phase: 'memory', processed: SIZE.memory, embedded: SIZE.memory, total: SIZE.memory });
  });

  it('a clear with nothing stopped leaves nothing to do', async () => {
    const disk = makeDisk({ ...SIZE, data: 1 });
    const s = await start(disk);
    await s.send({ cmd: 'clear' });
    expect(disk.store).not.toHaveProperty(STATUS);
  });

  it('stays when the clear failed, as every row does', async () => {
    const disk = makeDisk(SIZE);
    await start(disk, { quit: nth => nth === 3 && 'answered' });
    const s = await start(disk, { refuse: method => method === 'clear' || REFILL.includes(method) });
    expect(await s.send({ cmd: 'clear' })).toMatchObject({ error: expect.any(String) });
    await start(disk);
    expect(without(disk)).toBe(0);
  });
});
