/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// #659: the refill of the search data (the embeddings) goes on after Thunderbird was closed, whenever that was, and what
// an earlier refill left behind never makes a later one skip rows. The real engine and native adapter over a stand-in
// helper that keeps its rows, as the helper's database does, from one start to the next.
// Below, tabmail-native-fts#104: a start that finds only some emails without search data fills in those alone.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { SETTINGS } from '../agent/modules/config.js';

vi.hoisted(() => { globalThis.browser = { storage: { onChanged: { addListener: () => {} }, local: { get: async () => ({}) } } }; }); // for the config
vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn() }));
const mockInitIncrementalIndexer = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../fts/incrementalIndexer.js', () => ({ initIncrementalIndexer: mockInitIncrementalIndexer }));
vi.mock('../fts/maintenanceScheduler.js', () => ({ initMaintenanceScheduler: vi.fn(async () => {}) }));
vi.mock('../fts/memoryIndexer.js', () => ({ migrateExistingChatHistory: vi.fn(async () => ({ migrated: false })) }));
const mockIndexMessages = vi.hoisted(() => vi.fn());
vi.mock('../fts/indexer.js', () => ({ indexMessages: mockIndexMessages }));

const BATCH = SETTINGS.memoryManagement.embeddingRowsPerRequest;
const REFILL = ['rebuildEmbeddingsStart', 'rebuildEmbeddingsBatch'];

/** What stays on disk between two starts: the add-on's storage and the helper's rows. `data` is the schema version whose
 * model made a row's search data, or null; a row with `never` gets none. `capabilities`: what the helper says it can do.
 * `update` set later: the schema version of a newer helper, which the next start installs. */
function makeDisk({ emails, memory = 0, data = null, schemaVersion = 1, capabilities }) {
  const rows = n => Array.from({ length: n }, (_, i) => ({ rowid: i + 1, data }));
  return { store: { ftsLastIndexedSchemaVersion: 1 }, email: rows(emails), memory: rows(memory), schemaVersion, capabilities };
}

/** One start of Thunderbird on `disk`. `quit(n, method)` true: Thunderbird is closed as the helper has done its nth refill
 * request, before the add-on has its answer ('unanswered') or as it sends its next refill request ('answered'). A clear
 * counts as one.
 * `perEmail`: the ms the helper needs for one email's search data. `unstored`: the refill's progress can't be stored. */
async function start(disk, { quit = () => false, refuse = () => false, perEmail = 0, unstored = false, setUpFails = false } = {}) {
  vi.resetModules();
  const s = { calls: [], made: [], progress: [], listeners: new Set(), closed: false };
  const gone = new Promise(() => {});
  const { store } = disk;
  const latest = disk.update ? '0.13.0' : disk.hostVersion ?? '0.12.6';
  const session = {};
  const answer = (method, params) => {
    if (method === 'hello') return { hostVersion: disk.hostVersion ?? '0.12.6', schemaVersion: disk.schemaVersion, capabilities: disk.capabilities, canSelfUpdate: !!disk.update };
    if (method === 'updateCheck') return { needsUpdate: true, canUpdate: true };
    if (method === 'updateRequest') { Object.assign(disk, { hostVersion: '0.13.0', schemaVersion: disk.update, update: undefined }); return { success: true }; }
    if (method === 'init') return { dbPath: '/test/profile/index.sqlite' };
    if (method === 'stats') return { ok: true, docs: disk.email.length, vecDocs: disk.email.filter(r => r.data).length };
    if (method === 'clear') disk.email = [];
    if (method === 'rebuildEmbeddingsStart') {
      for (const row of [...disk.email, ...disk.memory]) row.data = null;
      return { ok: true, emailTotal: disk.email.length, memoryTotal: disk.memory.length };
    }
    if (method === 'rebuildEmbeddingsBatch') {
      // An older helper does not know onlyMissing and takes every row.
      const onlyMissing = params.onlyMissing && disk.capabilities?.rebuildOnlyMissingV1;
      const batch = disk[params.target].filter(r => r.rowid > params.lastRowid && !(onlyMissing && r.data)).slice(0, params.batchSize);
      const made = batch.filter(r => !r.never);
      for (const row of made) row.data = disk.schemaVersion;
      s.made.push(...made.map(r => r.rowid));
      return { ok: true, target: params.target, lastRowid: batch.at(-1)?.rowid ?? params.lastRowid, processed: batch.length, embedded: made.length, done: batch.length < params.batchSize };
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
    }, session: { get: async key => ({ [key]: session[key] }), set: async values => { Object.assign(session, values); } } },
    runtime: {
      getManifest: () => ({ version: '1.12.7' }),
      getPlatformInfo: async () => ({ os: 'mac', arch: 'aarch64' }),
      onMessage: { addListener: fn => s.listeners.add(fn), removeListener: fn => s.listeners.delete(fn) },
      sendMessage: async ({ type, phase, processed, embedded, total }) => { if (type === 'ftsProgress') s.progress.push({ phase, processed, embedded, total }); },
      connectNative: () => {
        const receives = [];
        const leaves = [];
        return {
          onMessage: { addListener: fn => receives.push(fn) },
          onDisconnect: { addListener: fn => leaves.push(fn) },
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
            const send = () => {
              receives.forEach(fn => fn(structuredClone(reply)));
              if (method === 'updateRequest') leaves.forEach(fn => fn()); // the old helper exits right after its answer
            };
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
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ latest: { version: latest } }) })));
  const engine = await import('../fts/engine.js');
  s.send = message => new Promise(resolve => { for (const fn of s.listeners) fn({ type: 'fts', ...message }, {}, resolve); });
  s.init = engine.initFtsEngine;
  s.count = method => s.calls.filter(m => m === method).length;
  // A start whose Thunderbird is closed never ends by itself.
  const setUp = engine.initFtsEngine();
  await Promise.race([setUpFails ? expect(setUp).rejects.toThrow('synthetic') : setUp, settle()]);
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

describe('emails without search data beside others that have it (tabmail-native-fts#104)', () => {
  const NEW = { rebuildOnlyMissingV1: true };
  const EMAILS = 4 * BATCH;
  /** Every email has search data but those `gone` names. */
  const withGaps = (gone, more = {}) => {
    const disk = makeDisk({ emails: EMAILS, memory: 5, data: 1, capabilities: NEW, ...more });
    for (const row of disk.email) if (gone(row.rowid)) row.data = null;
    return disk;
  };
  const refill = s => s.calls.filter(m => REFILL.includes(m));

  it('get theirs at the next start, and no other email is done again', async () => {
    const disk = withGaps(id => id % 2 === 0);
    const s = await start(disk);
    expect(s.made).toEqual(Array.from({ length: EMAILS / 2 }, (_, i) => 2 * (i + 1)));
    expect(s.count('rebuildEmbeddingsStart')).toBe(0);
    expect(without(disk)).toBe(0);
    expect(disk.store).not.toHaveProperty(STATUS);
    expect(s.progress.at(-1)).toEqual({ phase: 'email', processed: EMAILS / 2, embedded: EMAILS / 2, total: EMAILS / 2 });
    expect(refill(await start(disk))).toEqual([]);
  });

  it('stay as they are with an older helper, which would do every email again', async () => {
    const disk = withGaps(id => id > BATCH, { capabilities: { folderMembershipV1: true } });
    expect(refill(await start(disk))).toEqual([]);
    expect(without(disk)).toBe(EMAILS - BATCH);
  });

  it('are fewer after each start, though each is closed after one request', async () => {
    const disk = withGaps(id => id > BATCH);
    const left = [];
    for (let n = 0; n < 4; n++) {
      const s = await start(disk, { quit: nth => nth === 1 && 'answered' });
      left.push(without(disk));
      expect(s.count('rebuildEmbeddingsStart')).toBe(0);
      expect(disk.store).not.toHaveProperty(STATUS);
    }
    expect(left).toEqual([2 * BATCH, BATCH, 0, 0]);
  });

  it('cost one walk at a start when more of them than one request takes can never have it', async () => {
    const NEVER = BATCH + 2;
    const disk = withGaps(id => id <= NEVER + 3);
    disk.email.slice(0, NEVER).forEach(r => { r.never = true; });
    let asked = 0;
    const refuse = method => REFILL.includes(method) && ++asked > 10; // so that a walk without an end fails here
    // A later step of the set-up fails, so the add-on sets itself up again in the same session. That is not a new start.
    mockInitIncrementalIndexer.mockRejectedValueOnce(new Error('synthetic set-up failure'));
    const first = await start(disk, { setUpFails: true, refuse });
    expect({ requests: refill(first).length, left: without(disk) }).toEqual({ requests: 2, left: NEVER });
    expect(first.progress.at(-1)).toEqual({ phase: 'email', processed: NEVER + 3, embedded: 3, total: NEVER + 3 });
    await first.init();
    await settle();
    expect(first.count('stats')).toBe(2);
    expect(refill(first)).toHaveLength(2);
    const next = await start(disk);
    expect({ requests: refill(next).length, made: next.made }).toEqual({ requests: 2, made: [] });
  });

  it('wait for a refill that was stopped: the start only goes on with that one', async () => {
    const disk = withGaps(id => id > BATCH || id === 3);
    disk.store[STATUS] = stoppedAt(BATCH, EMAILS);
    const s = await start(disk);
    expect(s.made.slice(0, EMAILS - BATCH)).toEqual(Array.from({ length: EMAILS - BATCH }, (_, i) => BATCH + 1 + i));
    expect(without(disk)).toBe(1);
    expect((await start(disk)).made).toEqual([3]);
    expect(without(disk)).toBe(0);
  });

  // The start looks at the schema version before the new helper is there, and makes the missing search data once it is.
  it('do not make the refill that a helper update needs look done', async () => {
    const disk = withGaps(id => id > BATCH);
    disk.update = 2;
    const s = await start(disk);
    await new Promise(resolve => setTimeout(resolve, 1200)); // past the reconnect the add-on sets for 1 s after an update: it finds the new helper connected
    await settle();
    expect(s.count('hello')).toBe(2);
    expect(disk.email.map(r => r.data)).toEqual(disk.email.map(r => (r.rowid > BATCH ? 2 : 1)));
    expect(disk.store.ftsLastIndexedSchemaVersion).toBe(1);
    await start(disk);
    expect(without(disk)).toBe(0);
    expect(disk.store.ftsLastIndexedSchemaVersion).toBe(2);
  });

  it('are tried again at the next start when the helper has no model yet', async () => {
    const disk = withGaps(id => id > BATCH);
    const s = await start(disk, { refuse: method => REFILL.includes(method) });
    expect(refill(s)).toEqual(['rebuildEmbeddingsBatch']);
    expect(without(disk)).toBe(EMAILS - BATCH);
    await start(disk);
    expect(without(disk)).toBe(0);
  });
});
