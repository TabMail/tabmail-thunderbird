/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Debug mode signs in at the dev project: the sign-in window opens the dev site's sign-in page, takes the
// session only from that site's own done page, and a refresh goes to the dev project with its key. Without
// debug mode everything stays on production, whose done page is matched by exact origin too.

import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ENVELOPE, seal, sealInto, settleSignIn } from './helpers/signinSeal.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const storageData = {};
const tabUrl = vi.hoisted(() => ({ value: '' }));
vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn() }));
vi.mock('../agent/modules/deviceSync.js', () => ({ changeAccount: vi.fn(async (storeSession) => storeSession()) }));
const page = vi.hoisted(() => ({ elements: {} }));
vi.mock('../config/modules/dom.js', () => ({ $: (id) => page.elements[id] ?? null }));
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
const encoded = ENVELOPE;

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
  tabs: { query: vi.fn(async () => [{ id: 42 }]), get: vi.fn(async () => ({ id: 42, url: await sealInto(tabUrl.value, browser.windows.create.mock.calls.at(-1)[0].url, SESSION) })), update: vi.fn(async () => {}) },
  webNavigation: { onCreatedNavigationTarget: { addListener: vi.fn(), removeListener: vi.fn() } },
  runtime: { getURL: (path) => `moz-extension://synthetic/${path}`, getManifest: () => ({ version: '9.9.9' }), sendMessage: vi.fn(async () => ({ ok: true })) },
};
globalThis.document = { querySelectorAll: () => [] };

const { SETTINGS } = await import('../agent/modules/config.js');
const auth = await import('../agent/modules/supabaseAuth.js');
const { handleDebugChange } = await import('../config/modules/debugSettings.js');
auth.initSessionHost();
const realGet = browser.storage.local.get.getMockImplementation();

async function signIn() {
  return settleSignIn(vi, auth.ensureSignedIn());
}

beforeEach(() => {
  for (const key of Object.keys(storageData)) delete storageData[key];
  vi.clearAllMocks();
  browser.storage.local.get.mockImplementation(realGet);
  page.elements = { status: { textContent: '' } };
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
    storageData.debugModeDevProject = debugMode;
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
    storageData.debugModeDevProject = debugMode;
    tabUrl.value = `${site}/auth/tb-done#c=${encoded}`;
    expect(await signIn()).toBe(true);
    expect(browser.windows.create.mock.calls[0][0].url).toMatch(new RegExp(`^${site.replace(/\./g, '\\.')}/signin\\.html\\?client=thunderbird&key=[A-Za-z0-9_-]{87}$`));
    expect(storageData.supabaseSession.access_token).toBe(SESSION.access_token);
  });

  it.each([
    [true, `https://tabmail.ai/auth/tb-done#c=${encoded}`],
    [false, `https://tabmail.dev/auth/tb-done#c=${encoded}`],
    [false, `https://elsewhere.example.com/?next=tabmail.ai/auth/tb-done#c=${encoded}`],
    [false, `https://tabmail.ai.example.com/auth/tb-done#c=${encoded}`],
    // The whole done-page address inside another page's address: matched from the start only.
    [false, `https://elsewhere.example.com/?next=https://tabmail.ai/auth/tb-done#c=${encoded}`],
    [true, `https://elsewhere.example.com/?next=https://tabmail.dev/auth/tb-done#c=${encoded}`],
    // Only a sealed session: the session in the clear at the right done page is not taken.
    [false, `https://tabmail.ai/auth/tb-done#s=${Buffer.from(JSON.stringify(SESSION)).toString('base64')}`],
    [false, `https://tabmail.ai/auth/tb-done#c=not-an-envelope`],
  ])('with debug mode %s a session at %s is not taken', async (debugMode, url) => {
    storageData.debugModeDevProject = debugMode;
    tabUrl.value = url;
    expect(await signIn()).toBe(false);
    expect(storageData.supabaseSession).toBeUndefined();
  });

  it.each([
    ['another key', async () => {
      const pair = await webcrypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
      return seal(SESSION, Buffer.from(await webcrypto.subtle.exportKey('raw', pair.publicKey)).toString('base64url'));
    }],
    ["Voice's info string", (key) => seal(SESSION, key, 'tabmail-voice-signin-v1')],
  ])('a session sealed with %s is not taken', async (_name, sealOther) => {
    storageData.debugModeDevProject = false;
    const sealedGet = browser.tabs.get.getMockImplementation();
    browser.tabs.get.mockImplementation(async () => {
      const key = new URL(browser.windows.create.mock.calls.at(-1)[0].url).searchParams.get('key');
      return { id: 42, url: `https://tabmail.ai/auth/tb-done#c=${await sealOther(key)}` };
    });
    try {
      expect(await signIn()).toBe(false);
      expect(storageData.supabaseSession).toBeUndefined();
    } finally {
      browser.tabs.get.mockImplementation(sealedGet);
    }
  });

  it.each([
    [false, 'https://tabmail.ai'],
    [true, 'https://tabmail.dev'],
  ])("with debug mode %s the consent window opens %s's consent page, which writes to that site's project", async (debugMode, site) => {
    storageData.debugModeDevProject = debugMode;
    storageData.supabaseSession = { ...SESSION, expires_at: Math.floor(Date.now() / 1000) + 3600 };
    // Consent is required once; the next check finds it given.
    let asks = 0;
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ consent_required: asks++ === 0 }), { status: 200 }));
    const done = auth.ensureConsentSatisfied();
    await vi.runAllTimersAsync();
    expect(await done).toBe(true);
    expect(browser.windows.create.mock.calls[0][0].url).toBe(`${site}/consent.html?client=thunderbird`);
  });

  it('opens one consent window for a sign-in and a call refused for consent at the same time', async () => {
    storageData.supabaseSession = { ...SESSION, expires_at: Math.floor(Date.now() / 1000) + 3600 };
    let given = false;
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ consent_required: !given }), { status: 200 }));
    const both = Promise.all([auth.ensureConsentSatisfied(), auth.ensureConsentSatisfied()]);
    await vi.advanceTimersByTimeAsync(1);
    expect(browser.windows.create).toHaveBeenCalledTimes(1);
    given = true;
    await vi.runAllTimersAsync();
    expect(await both).toEqual([true, true]);
    // The next call checks for itself.
    globalThis.fetch.mockClear();
    expect(await auth.ensureConsentSatisfied()).toBe(true);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    [false, 'https://auth.tabmail.ai', () => SETTINGS.supabaseAnonKey],
    [true, 'https://oyvjfhhkhsbgqwsgtrzd.supabase.co', () => SETTINGS.devSupabaseAnonKey],
  ])('with debug mode %s a refresh goes to %s with its key', async (debugMode, supabaseUrl, key) => {
    vi.useRealTimers();
    storageData.debugModeDevProject = debugMode;
    storageData.supabaseSession = { ...SESSION, expires_at: Math.floor(Date.now() / 1000) - 1 };
    const asked = [];
    globalThis.fetch = vi.fn(async (url, init) => {
      asked.push({ url, apikey: init.headers.apikey });
      return new Response(JSON.stringify({ ...SESSION, access_token: token({ sub: 'account', n: 2 }), expires_in: 3600 }), { status: 200 });
    });
    expect(await auth.getAccessToken()).toBe(token({ sub: 'account', n: 2 }));
    expect(asked).toEqual([{ url: `${supabaseUrl}/auth/v1/token?grant_type=refresh_token`, apikey: key() }]);
  });
});

describe('the sign-in window timing out', () => {
  it('shows the timeout page, which returns to the sign-in page, and leaves the window open', async () => {
    tabUrl.value = 'https://tabmail.ai/signin.html?client=thunderbird';
    expect(await signIn()).toBe(false);
    // Back to the very address the window was opened with.
    const timeoutPage = `moz-extension://synthetic/agent/pages/auth-timeout.html?returnUrl=${encodeURIComponent(browser.windows.create.mock.calls[0][0].url)}`;
    expect(browser.windows.create.mock.calls[0][0].url).toMatch(/^https:\/\/tabmail\.ai\/signin\.html\?client=thunderbird/);
    expect(browser.tabs.update).toHaveBeenCalledWith(42, { url: timeoutPage });
    expect(browser.windows.remove).not.toHaveBeenCalled();
    expect(storageData.supabaseSession).toBeUndefined();
  });
});

describe('the consent page', () => {
  it.each([
    [false, 'https://tabmail.ai/consent.html?client=thunderbird'],
    [true, 'https://tabmail.dev/consent.html?client=thunderbird'],
  ])('with debug mode %s is %s', async (debugMode, url) => {
    storageData.debugModeDevProject = debugMode;
    expect(await auth.consentPageUrl()).toBe(url);
  });

  // The popup's consent link, the chat's consent button and the AI request's consent error all open it: none names
  // a consent page of its own.
  it.each(['popup/popup.js', 'chat/modules/converse.js', 'agent/modules/llm.js'])('%s opens the sign-in project\'s consent page', (file) => {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    // Awaited: without it the page would show "[object Promise]".
    expect(source).toMatch(/await (\(await import\("\.\/supabaseAuth\.js"\)\)\.)?consentPageUrl\(\)/);
    expect(source).not.toMatch(/https?:\/\/[^'"`\s]*consent\.html/);
  });
});

describe('a failed read of debug mode', () => {
  it('names no project, and a refresh then fails as transient without asking either project', async () => {
    vi.useRealTimers();
    storageData.supabaseSession = { ...SESSION, expires_at: Math.floor(Date.now() / 1000) - 1 };
    browser.storage.local.get.mockImplementation(async (keys) => {
      if (keys && typeof keys === 'object' && 'debugModeDevProject' in keys) throw new Error('synthetic storage failure');
      return realGet(keys);
    });
    globalThis.fetch = vi.fn(async () => { throw new Error('no request expected'); });
    await expect(auth.authProject()).rejects.toThrow('synthetic storage failure');
    await auth.getAccessToken();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    // A transient failure keeps the session for the next try.
    expect(storageData.supabaseSession.refresh_token).toBe(SESSION.refresh_token);
  });
});

describe('switching debug mode', () => {
  const toggle = (checked) => handleDebugChange({ target: { id: 'debug-mode', checked } }, async () => 'https://backend.example.com');

  it.each([true, false])('to %s signs the account out before the change, so its tokens never reach the other environment', async (to) => {
    globalThis.fetch = vi.fn(async () => new Response(null, { status: 204 }));
    const project = to
      ? { url: SETTINGS.supabaseUrl, key: SETTINGS.supabaseAnonKey }
      : { url: SETTINGS.devSupabaseUrl, key: SETTINGS.devSupabaseAnonKey };
    storageData.debugModeDevProject = !to;
    storageData.supabaseSession = { ...SESSION, expires_at: Math.floor(Date.now() / 1000) + 3600 };
    const order = [];
    browser.storage.local.set.mockImplementation(async (values) => {
      order.push(Object.keys(values).join(','));
      Object.assign(storageData, structuredClone(values));
    });
    browser.storage.local.remove.mockImplementation(async (keys) => {
      for (const key of typeof keys === 'string' ? [keys] : keys) { order.push(`-${key}`); delete storageData[key]; }
    });
    await toggle(to);
    expect([storageData.supabaseSession ?? null, storageData.debugModeDevProject]).toEqual([null, to]);
    // The sign-out happened before debug mode changed.
    expect(order.at(-1)).toBe('debugModeDevProject');
    expect(order.slice(0, -1).length).toBeGreaterThan(0);
    // With the shipped settings, the session is ended at the project in use before the change, and nowhere else.
    expect(globalThis.fetch.mock.calls.map(([url, init]) => [url, init.headers.apikey, init.headers.Authorization])).toEqual([
      [`${project.url}/auth/v1/logout?scope=local`, project.key, `Bearer ${SESSION.access_token}`],
    ]);
  });

  it('to the value it already has keeps the sign-in', async () => {
    storageData.debugModeDevProject = true;
    storageData.supabaseSession = { ...SESSION, expires_at: Math.floor(Date.now() / 1000) + 3600 };
    await toggle(true);
    expect(storageData.supabaseSession.refresh_token).toBe(SESSION.refresh_token);
  });

  it('is not made when the sign-out fails: debug mode and the box stay as they were', async () => {
    storageData.debugModeDevProject = false;
    storageData.supabaseSession = { ...SESSION, expires_at: Math.floor(Date.now() / 1000) + 3600 };
    // The session cannot be removed; debug mode itself could be written.
    browser.storage.local.remove.mockRejectedValue(new Error('synthetic storage failure'));
    const target = { id: 'debug-mode', checked: true };
    await handleDebugChange({ target }, async () => 'https://backend.example.com');
    expect([storageData.debugModeDevProject, target.checked, storageData.supabaseSession.refresh_token]).toEqual([false, false, SESSION.refresh_token]);
  });
});

describe("the sign-in pages' content scripts", () => {
  it('cover every sign-in origin, both projects and both sites', () => {
    const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
    const matches = manifest.content_scripts.flatMap((script) => script.matches);
    for (const origin of [SETTINGS.siteUrl, SETTINGS.devSiteUrl, SETTINGS.supabaseUrl, SETTINGS.devSupabaseUrl]) {
      expect(matches, origin).toContain(`${origin}/*`);
    }
  });
});

describe('a refresh across a debug mode switch', () => {
  it('sends every retry to the project the refresh started at', async () => {
    const retries = SETTINGS.authTokenRefreshRetries;
    SETTINGS.authTokenRefreshRetries = 3;
    try {
      storageData.supabaseSession = { ...SESSION, expires_at: Math.floor(Date.now() / 1000) - 1 };
      const asked = [];
      globalThis.fetch = vi.fn(async (url, init) => {
        asked.push({ url, apikey: init.headers.apikey });
        // Debug mode is switched on while the first attempt fails.
        storageData.debugModeDevProject = true;
        throw new Error('synthetic network failure');
      });
      const done = auth.getAccessToken();
      await vi.runAllTimersAsync();
      await done;
      expect(asked).toEqual(Array(3).fill({ url: 'https://auth.tabmail.ai/auth/v1/token?grant_type=refresh_token', apikey: SETTINGS.supabaseAnonKey }));
    } finally {
      SETTINGS.authTokenRefreshRetries = retries;
    }
  });
});

describe('an install that had debug mode on before it signed in at the dev project', () => {
  // Its session is a production one: the earlier key is not read, so it stays on production until debug mode is
  // turned on again, which signs out first.
  it('refreshes at production and opens the production consent page', async () => {
    vi.useRealTimers();
    storageData.debugMode = true;
    storageData.supabaseSession = { ...SESSION, expires_at: Math.floor(Date.now() / 1000) - 1 };
    const asked = [];
    globalThis.fetch = vi.fn(async (url) => {
      asked.push(url);
      return new Response(JSON.stringify({ ...SESSION, access_token: token({ sub: 'account', n: 3 }), expires_in: 3600 }), { status: 200 });
    });
    await auth.getAccessToken();
    expect(asked).toEqual(['https://auth.tabmail.ai/auth/v1/token?grant_type=refresh_token']);
    expect(await auth.consentPageUrl()).toBe('https://tabmail.ai/consent.html?client=thunderbird');
  });
});
