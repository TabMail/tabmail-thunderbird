/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// oneSessionRenewal.test.js: the background and every open page renew an expired session one at a time (#600). The
// sign-in service takes a refresh token once, so whoever waited uses the session the one before it stored. The real
// supabaseAuth.js, once for the background and once for each page, on one storage and one lock manager.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceStore } from './support/bulletDevices.js';
import { createLocks, createRealm } from './support/deviceRealm.js';

const AUTH = 'agent/modules/supabaseAuth.js';
const RETRIES = 3;
const TIMEOUT_MS = 15_000;
const inSeconds = (s) => Math.floor(Date.now() / 1000) + s;
const EXPIRED = { access_token: 'old', refresh_token: 'refresh-old', expires_at: inSeconds(-10) };
const renewed = async () => ({ ok: true, status: 200, json: async () => ({ access_token: 'new', refresh_token: 'refresh-new', expires_in: 3600, expires_at: inSeconds(3600) }) });
const refused = async () => ({ ok: false, status: 400, json: async () => ({ error_code: 'refresh_token_not_found' }) });
const offline = async () => { throw new TypeError('synthetic network off'); };

/** The add-on with an expired session: its background and two pages. `answer` is the sign-in service's reply to the
 * nth refresh. `sent` holds the refresh tokens it got, `atOnce` the most requests it ever had open together, and
 * `removals` how often the stored session was removed. `close(page)` closes a page: whatever it was doing stops, and
 * the browser frees its lock (measured in Thunderbird 140 and 162). */
function addOn(answer) {
  const store = new DeviceStore({ supabaseSession: EXPIRED });
  const seen = { sent: [], atOnce: 0, removals: 0 };
  let open = 0;
  store.beforeRemove = async (keys) => { if ([keys].flat().includes('supabaseSession')) seen.removals += 1; };
  const locks = createLocks();
  const closing = new Map();

  function realm(background) {
    let close;
    const closed = new Promise((resolve) => { close = resolve; });
    const auth = createRealm({
      files: [AUTH, 'agent/modules/signinEnvelope.js'],
      stubs: {
        'agent/modules/utils.js': { log() {} },
        'agent/modules/deviceSync.js': { changeAccount: async (write) => write() },
        'agent/modules/config.js': { SETTINGS: { supabaseUrl: 'https://auth.example.com', supabaseAnonKey: 'key', authTokenRefreshRetries: RETRIES, authTokenRefreshTimeoutMs: TIMEOUT_MS } },
        'agent/modules/ownServerFetch.js': {
          ownServerFetch: async (_url, init) => {
            seen.sent.push(JSON.parse(init.body).refresh_token);
            open += 1;
            seen.atOnce = Math.max(seen.atOnce, open);
            try { return await answer(seen.sent.length, init.signal); } finally { open -= 1; }
          },
        },
      },
      globals: {
        browser: { storage: store.api(), runtime: { sendMessage: async (m) => (m.command === 'store-session' ? background.handleStoreSessionMessage(structuredClone(m)) : undefined) } },
        navigator: { locks: { request: (name, ...rest) => new Promise((resolve, reject) => {
          const run = rest.pop();
          locks.request(name, ...rest, (lock) => Promise.race([Promise.resolve(run(lock)).then(resolve, reject), closed]));
        }) } },
        atob, AbortController, Date,
        setTimeout: (...args) => setTimeout(...args), clearTimeout: (id) => clearTimeout(id),
      },
    }).require(AUTH);
    closing.set(auth, close);
    return auth;
  }

  const background = realm(null);
  background.initSessionHost();
  return { store, seen, background, pages: [realm(background), realm(background)], close: (page) => closing.get(page)() };
}

/** Lets everything that waits for no timer happen. */
const settleMany = () => vi.advanceTimersByTimeAsync(0);
/** Lets the waits between attempts, and the attempts' deadlines, go by until `work` is done. */
async function done(work) {
  let settled = false;
  const result = work.finally(() => { settled = true; });
  result.catch(() => {});
  while (!settled) await vi.advanceTimersByTimeAsync(100);
  return result;
}
const tokens = (auths) => Promise.all(auths.map((auth) => auth.getAccessToken()));
const session = (a) => a.store.values.supabaseSession;

describe('the background and the open pages, when all need a new token at once', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('make one request, and each gets the new token', async () => {
    const a = addOn(async () => { await settleMany(); return renewed(); });
    const start = Date.now();
    expect(await done(tokens([...a.pages, a.background]))).toEqual(['new', 'new', 'new']);
    // Those that waited use it at once, without the pause before another attempt.
    expect(Date.now() - start).toBeLessThan(1000);
    expect(a.seen.sent).toEqual(['refresh-old']);
    expect(session(a).refresh_token).toBe('refresh-new');
  });

  it('try again one at a time when a renewal fails, and use the first that succeeds', async () => {
    const a = addOn(async (n) => { await settleMany(); return n === 1 ? offline() : renewed(); });
    expect(await done(tokens([...a.pages, a.background]))).toEqual(['new', 'new', 'new']);
    expect(a.seen.sent).toEqual(['refresh-old', 'refresh-old']);
    expect(a.seen.atOnce).toBe(1);
  });

  it('wait together, not one after another, on a connection where every attempt runs into its deadline', async () => {
    const a = addOn((_n, signal) => new Promise((_, reject) => { signal.addEventListener('abort', () => reject(new Error('aborted'))); }));
    const start = Date.now();
    expect(await done(tokens([...a.pages, a.background]))).toEqual([null, null, null]);
    // As long as one page alone takes: its attempts, and the waits of one and two seconds between them.
    expect(Date.now() - start).toBeLessThanOrEqual(RETRIES * TIMEOUT_MS + 3000 + 1000);
    expect(a.seen.sent).toHaveLength(RETRIES);
    expect(a.seen.removals).toBe(0);
    expect(session(a)).toEqual(EXPIRED);
  });

  it('stay signed in offline', async () => {
    const a = addOn(async () => { await settleMany(); return offline(); });
    expect(await done(tokens([...a.pages, a.background]))).toEqual([null, null, null]);
    expect(a.seen.atOnce).toBe(1);
    expect(a.seen.removals).toBe(0);
    expect(session(a)).toEqual(EXPIRED);
  });

  it('go on when a page is closed while it renews', async () => {
    const a = addOn((n) => (n === 1 ? new Promise(() => {}) : renewed()));
    a.pages[0].getAccessToken();
    await settleMany();
    const others = tokens([a.pages[1], a.background]);
    await settleMany();
    expect(a.seen.sent).toHaveLength(1);
    a.close(a.pages[0]);
    expect(await done(others)).toEqual(['new', 'new']);
    expect(a.seen.sent).toHaveLength(2);
  });

  it('sign out once when the sign-in service refuses the session', async () => {
    const a = addOn(async () => { await settleMany(); return refused(); });
    expect(await done(tokens([...a.pages, a.background]))).toEqual([null, null, null]);
    expect(a.seen.removals).toBe(1);
    expect(session(a)).toBeUndefined();
  });

  const OTHER = { access_token: 'other', refresh_token: 'refresh-other', expires_at: inSeconds(3600) };
  it.each([
    ['a new sign-in replaced', OTHER, 'other'],
    ['a sign-out ended', undefined, null],
  ])('never send a session %s while they waited', async (_name, stored, token) => {
    let answerFirst;
    const a = addOn(() => new Promise((_, reject) => { answerFirst = () => reject(new TypeError('synthetic network off')); }));
    const waiting = tokens(a.pages);
    await settleMany();
    if (stored) a.store.values.supabaseSession = stored; else delete a.store.values.supabaseSession;
    answerFirst();
    expect(await done(waiting)).toEqual([token, token]);
    expect(a.seen.sent).toEqual(['refresh-old']);
    expect(session(a)).toEqual(stored);
  });
});
