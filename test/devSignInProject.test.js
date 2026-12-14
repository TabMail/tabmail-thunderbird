/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Debug mode signs in at the dev project: the sign-in window opens the dev site's sign-in page, takes the
// session only from that site's own done page, and a refresh goes to the dev project with its key. Without
// debug mode everything stays on production, whose done page is matched by exact origin too.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const storageData = {};
const tabUrl = vi.hoisted(() => ({ value: '' }));
vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn() }));
vi.mock('../agent/modules/deviceSync.js', () => ({ changeAccount: vi.fn(async (storeSession) => storeSession()) }));
vi.mock('../agent/modules/config.js', async () => {
  const actual = await vi.importActual('../agent/modules/config.js');
  return {
    getBackendUrl: vi.fn(async () => 'https://backend.example.com'),
    SETTINGS: { ...actual.SETTINGS, authSignInTimeoutMs: 60 * 1000, authTokenRefreshRetries: 1 },
  };
});

function token(claims) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${part({ alg: 'none' })}.${part(claims)}.signature`;
}
const SESSION = { access_token: token({ sub: 'account' }), refresh_token: 'synthetic-refresh', expires_at: 0, user: { id: 'account', email: 'user@example.com' } };
const encoded = Buffer.from(JSON.stringify(SESSION)).toString('base64');

globalThis.browser = {
  storage: {
    local: {
      get: vi.fn(async (keys) => {
        const list = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys ?? {});
        const defaults = typeof keys === 'object' && !Array.isArray(keys) && keys !== null ? keys : {};
        return Object.fromEntries(list.map((key) => [key, storageData[key] !== undefined ? structuredClone(storageData[key]) : defaults[key]]).filter(([, value]) => value !== undefined));
      }),
      set: vi.fn(async (values) => { Object.assign(storageData, structuredClone(values)); }),
      remove: vi.fn(async (keys) => { for (const key of typeof keys === 'string' ? [keys] : keys) delete storageData[key]; }),
    },
    onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
  },
  windows: { create: vi.fn(async () => ({ id: 41 })), get: vi.fn(async () => ({ id: 41 })), remove: vi.fn(async () => {}) },
  tabs: { query: vi.fn(async () => [{ id: 42 }]), get: vi.fn(async () => ({ id: 42, url: tabUrl.value })), update: vi.fn(async () => {}) },
  webNavigation: { onCreatedNavigationTarget: { addListener: vi.fn(), removeListener: vi.fn() } },
  runtime: { getURL: (path) => `moz-extension://synthetic/${path}`, getManifest: () => ({ version: '9.9.9' }) },
};

const { SETTINGS } = await import('../agent/modules/config.js');
const auth = await import('../agent/modules/supabaseAuth.js');
auth.initSessionHost();

async function signIn() {
  const result = auth.ensureSignedIn();
  await vi.runAllTimersAsync();
  return result;
}

beforeEach(() => {
  for (const key of Object.keys(storageData)) delete storageData[key];
  vi.clearAllMocks();
  vi.useFakeTimers();
  globalThis.fetch = vi.fn(async () => { throw new Error('synthetic network off'); });
});

afterEach(() => {
  vi.useRealTimers();
  delete globalThis.fetch;
});

describe("debug mode's sign-in project", () => {
  it.each([
    [false, 'https://auth.tabmail.ai', 'https://tabmail.ai'],
    [true, 'https://oyvjfhhkhsbgqwsgtrzd.supabase.co', 'https://tabmail.dev'],
  ])('debug mode %s names %s and the site %s', async (debugMode, supabaseUrl, siteUrl) => {
    storageData.debugMode = debugMode;
    const project = await auth.authProject();
    expect(project).toEqual({
      supabaseUrl,
      supabaseAnonKey: debugMode ? SETTINGS.devSupabaseAnonKey : SETTINGS.supabaseAnonKey,
      siteUrl,
    });
  });

  it('is production when debug mode was never set', async () => {
    expect((await auth.authProject()).supabaseUrl).toBe('https://auth.tabmail.ai');
  });

  it.each([
    [false, 'https://tabmail.ai'],
    [true, 'https://tabmail.dev'],
  ])("with debug mode %s the window opens %s's sign-in page and takes the session from its done page", async (debugMode, site) => {
    storageData.debugMode = debugMode;
    tabUrl.value = `${site}/auth/tb-done#s=${encoded}`;
    expect(await signIn()).toBe(true);
    expect(browser.windows.create.mock.calls[0][0].url).toBe(`${site}/signin.html?client=thunderbird`);
    expect(storageData.supabaseSession.access_token).toBe(SESSION.access_token);
  });

  it.each([
    [true, `https://tabmail.ai/auth/tb-done#s=${encoded}`],
    [false, `https://tabmail.dev/auth/tb-done#s=${encoded}`],
    [false, `https://elsewhere.example.com/?next=tabmail.ai/auth/tb-done#s=${encoded}`],
    [false, `https://tabmail.ai.example.com/auth/tb-done#s=${encoded}`],
  ])('with debug mode %s a session at %s is not taken', async (debugMode, url) => {
    storageData.debugMode = debugMode;
    tabUrl.value = url;
    expect(await signIn()).toBe(false);
    expect(storageData.supabaseSession).toBeUndefined();
  });

  it.each([
    [false, 'https://tabmail.ai'],
    [true, 'https://tabmail.dev'],
  ])("with debug mode %s the consent window opens %s's consent page, which writes to that site's project", async (debugMode, site) => {
    storageData.debugMode = debugMode;
    storageData.supabaseSession = { ...SESSION, expires_at: Math.floor(Date.now() / 1000) + 3600 };
    // Consent is required once; the next check finds it given.
    let asks = 0;
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ consent_required: asks++ === 0 }), { status: 200 }));
    const done = auth.ensureConsentSatisfied();
    await vi.runAllTimersAsync();
    expect(await done).toBe(true);
    expect(browser.windows.create.mock.calls[0][0].url).toBe(`${site}/consent.html?client=thunderbird`);
  });

  it.each([
    [false, 'https://auth.tabmail.ai', () => SETTINGS.supabaseAnonKey],
    [true, 'https://oyvjfhhkhsbgqwsgtrzd.supabase.co', () => SETTINGS.devSupabaseAnonKey],
  ])('with debug mode %s a refresh goes to %s with its key', async (debugMode, supabaseUrl, key) => {
    vi.useRealTimers();
    storageData.debugMode = debugMode;
    storageData.supabaseSession = { ...SESSION, expires_at: Math.floor(Date.now() / 1000) - 1 };
    const asked = [];
    globalThis.fetch = vi.fn(async (url, init) => {
      asked.push({ url, apikey: init.headers.apikey });
      return new Response(JSON.stringify({ ...SESSION, access_token: token({ sub: 'account', n: 2 }), expires_at: Math.floor(Date.now() / 1000) + 3600 }), { status: 200 });
    });
    expect(await auth.getAccessToken()).toBe(token({ sub: 'account', n: 2 }));
    expect(asked).toEqual([{ url: `${supabaseUrl}/auth/v1/token?grant_type=refresh_token`, apikey: key() }]);
  });
});
