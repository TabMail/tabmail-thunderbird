/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// sessionRenewal.test.js: the sign-in service ends a session nobody used for a long time. The add-on uses it
// only for AI, Device Sync and its own pages, so with those off it renews the session itself, soon after
// Thunderbird starts and then once a day.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn() }));
vi.mock('../agent/modules/deviceSync.js', () => ({ changeAccount: vi.fn(async (write) => write()) }));

// config.js and a page's modules read `browser` as they load; load() below puts each page's own in its place.
const onChanged = { addListener() {}, removeListener() {} };
globalThis.browser = { storage: { onChanged, local: { get: async (defaults) => ({ ...defaults }) } } };
const { SETTINGS } = await import('../agent/modules/config.js');
const MINUTE_MS = 60_000;
const DAY_MINUTES = 24 * 60;

const nowS = () => Math.floor(Date.now() / 1000);
const session = (n, expiresInS) => ({ access_token: `access-${n}`, refresh_token: `refresh-${n}`, expires_at: nowS() + expiresInS });

/** One Thunderbird process: its alarms outlive the background page and are gone after a restart. */
function thunderbird(store) {
  const alarms = new Map();
  let listeners = [];
  const api = {
    get: async (name) => alarms.get(name),
    create: async (name, info) => {
      const at = Date.now() + (info.delayInMinutes ?? info.periodInMinutes) * MINUTE_MS;
      alarms.set(name, { name, scheduledTime: at, periodInMinutes: info.periodInMinutes });
    },
    onAlarm: { addListener: (fn) => listeners.push(fn) },
  };
  return {
    /** The background page loads: at startup, and again after each suspend. */
    async load() {
      listeners = [];
      vi.resetModules();
      globalThis.browser = {
        alarms: api,
        storage: { onChanged, local: {
          get: async (keys) => (typeof keys === 'string' ? (keys in store ? { [keys]: store[keys] } : {}) : { ...keys }),
          set: async (values) => { Object.assign(store, values); },
          remove: async (key) => { delete store[key]; },
        } },
      };
      const auth = await import('../agent/modules/supabaseAuth.js');
      auth.initSessionHost();
      const setUp = auth.initSessionRenewal();
      // Added before anything is waited for: the alarm that wakes a suspended page goes only to a listener
      // the page added while it loaded.
      expect(listeners).toHaveLength(1);
      await setUp;
    },
    /** Time passes; every alarm due in it goes off, in order. */
    async pass(minutes) {
      const end = Date.now() + minutes * MINUTE_MS;
      for (;;) {
        const due = [...alarms.values()].filter((a) => a.scheduledTime <= end).sort((a, b) => a.scheduledTime - b.scheduledTime)[0];
        if (!due) break;
        vi.setSystemTime(due.scheduledTime);
        if (due.periodInMinutes) due.scheduledTime += due.periodInMinutes * MINUTE_MS;
        else alarms.delete(due.name);
        await Promise.all(listeners.map((fn) => fn({ name: due.name })));
      }
      vi.setSystemTime(end);
    },
    ring: (name) => Promise.all(listeners.map((fn) => fn({ name }))),
  };
}

describe('the session is renewed while nothing else uses it', () => {
  let store;
  let renewals;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    store = { supabaseSession: session(0, 3600) };
    renewals = [];
    globalThis.fetch = vi.fn(async (_url, init) => {
      renewals.push({ sent: JSON.parse(init.body).refresh_token, at: Date.now() });
      return { ok: true, status: 200, json: async () => ({ ...session(renewals.length, 3600), expires_in: 3600 }) };
    });
    return () => vi.useRealTimers();
  });

  it('while Thunderbird runs for days, at least once a day', async () => {
    const tb = thunderbird(store);
    await tb.load();
    const start = Date.now();
    await tb.pass(5 * DAY_MINUTES);

    const times = [start, ...renewals.map((r) => r.at), start + 5 * DAY_MINUTES * MINUTE_MS];
    const gaps = times.slice(1).map((t, i) => t - times[i]);
    // The first check can find a token still valid, so the longest wait is one day after it.
    expect(Math.max(...gaps)).toBeLessThanOrEqual((DAY_MINUTES + SETTINGS.authSessionRenewalFirstMinutes) * MINUTE_MS);
    // Each renewal continues from the session the one before it stored.
    expect(renewals.map((r) => r.sent)).toEqual(renewals.map((_, i) => `refresh-${i}`));
    expect(store.supabaseSession.refresh_token).toBe(`refresh-${renewals.length}`);
  });

  it('soon after each start, when Thunderbird never runs for a whole day', async () => {
    for (let day = 0; day < 3; day += 1) {
      const tb = thunderbird(store);
      await tb.load();
      await tb.pass(60);
      vi.setSystemTime(Date.now() + 23 * 60 * MINUTE_MS);
    }
    expect(renewals.map((r) => r.sent)).toEqual(['refresh-0', 'refresh-1']);
  });

  it('keeps its time when the background page is suspended and loads again', async () => {
    const tb = thunderbird(store);
    await tb.load();
    const start = Date.now();
    for (let hour = 0; hour < 48; hour += 1) {
      await tb.pass(60);
      await tb.load();
    }
    const firstMs = SETTINGS.authSessionRenewalFirstMinutes * MINUTE_MS;
    expect(renewals.map((r) => r.at - start)).toEqual([firstMs + DAY_MINUTES * MINUTE_MS]);
  });

  it('asks nothing when signed out, and nothing for another alarm', async () => {
    const tb = thunderbird(store);
    await tb.load();
    store.supabaseSession = session(0, -10);
    await tb.ring('another-alarm');
    delete store.supabaseSession;
    await tb.pass(2 * DAY_MINUTES);
    expect(renewals).toEqual([]);
  });
});
