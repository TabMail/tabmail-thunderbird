/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// offlineStillSignedIn.test.js — a user is signed in while a session is stored (#598). When our server or the
// sign-in service cannot be reached, or our server answers with an error, the popup, the plan and usage lines, the
// summary bubble and the toolbar icon say that the server could not be reached and never ask for a sign-in, and
// they correct themselves when the connection is back. With no session they ask for one. Real pages, real
// supabaseAuth.js.

import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { parse } from 'acorn';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { BulletDevice, BulletRelay, DeviceStore } from './support/bulletDevices.js';
import { loadPage } from './support/addonPage.js';
import { createRealm } from './support/deviceRealm.js';
import { settleMany } from './support/promptsPage.js';

const ROOT = new URL('../', import.meta.url);
const AUTH = 'agent/modules/supabaseAuth.js';
const AUTH_FILES = [AUTH, 'agent/modules/signinEnvelope.js'];
const UNREACHABLE = "TabMail's server could not be reached. Please try again.";
const inSeconds = (s) => Math.floor(Date.now() / 1000) + s;
const VALID = { access_token: 'valid', refresh_token: 'refresh', expires_at: inSeconds(3600) };
const EXPIRED = { access_token: 'expired', refresh_token: 'refresh', expires_at: inSeconds(-10) };

const json = (status, body) => async () => ({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: async () => body, text: async () => '' });
const offline = async () => { throw new TypeError('Failed to fetch'); };
const SIGNED_IN = json(200, { logged_in: true, has_subscription: true, plan_tier: 'Basic', email: 'user@example.com' });

/** `server` decides what every request is answered; the test replaces `server.answer` to change it. */
function stubsOf(server) {
  return {
    'agent/modules/config.js': {
      SETTINGS: { supabaseUrl: 'https://auth.example.com', supabaseAnonKey: 'key', authTokenRefreshRetries: 1, authTokenRefreshTimeoutMs: 5000, healthCheck: { endpoints: { api: '/health' }, timeoutMs: 5000 } },
      getBackendUrl: async () => 'https://backend.example.com',
    },
    'agent/modules/ownServerFetch.js': { ownServerFetch: async (url, init) => { server.asked.push(new URL(url).pathname); return server.answer(url, init); } },
    'agent/modules/accessAuth.js': { isMaintenanceMode: async () => server.maintenance === true },
    'agent/modules/setupChecks.js': { checkSetupConfiguration: async () => ({ ok: true, issues: [] }) },
    'agent/modules/billingBanner.js': { bannerFromWhoami: () => null, isZeroQuotaPlan: () => false },
    'agent/modules/byokStorage.js': { buildByokPayload: async () => null },
    'fts/helperPrompt.js': { FTS_HELPER_DOWNLOAD_URL: 'https://example.com/helper', getFtsHelperPrompt: async () => null },
  };
}

async function device(session) {
  const a = await new BulletDevice('A', new DeviceStore({ supabaseSession: session }), new BulletRelay()).start();
  // The device signs itself in when it starts with no session.
  if (!session) delete a.store.values.supabaseSession;
  return a;
}

async function openPopup(session, answer, more = {}) {
  const server = { answer, asked: [], ...more };
  const a = await device(session);
  // The background, which stores the session for the page.
  const background = createRealm({
    files: AUTH_FILES,
    stubs: { 'agent/modules/utils.js': { log() {} }, 'agent/modules/deviceSync.js': { changeAccount: async (write) => write() }, ...stubsOf(server) },
    globals: { browser: { storage: a.store.api() }, atob, setTimeout, clearTimeout },
  }).require(AUTH);
  background.initSessionHost();
  const page = await loadPage(a, {
    html: 'popup/popup.html',
    files: ['popup/popup.js', 'agent/modules/statusLine.js', ...AUTH_FILES],
    stubs: stubsOf(server),
    globals: { AbortController, atob },
    runtime: { sendMessage: async (m) => (m.command === 'store-session' ? background.handleStoreSessionMessage(m) : { ok: true }) },
  });
  await settleMany();
  const shown = () => {
    const button = page.document.getElementById('auth-action-btn');
    return { status: page.document.getElementById('auth-status-text').textContent, button: button.textContent, action: button.dataset.action, usable: !button.disabled };
  };
  return { a, page, server, shown };
}

const NOT_CHECKED = { status: UNREACHABLE, button: 'Sign out', action: 'signout', usable: true };
const SIGNED_OUT = { status: 'Not logged in', button: 'Sign in', action: 'signin', usable: true };

/** Every way our server or the sign-in service fails a signed-in user. */
const FAILURES = [
  ['the sign-in service cannot be reached for an expired token', EXPIRED, offline],
  ['our server cannot be reached', VALID, offline],
  ['our server answers 500', VALID, json(500, {})],
  ['our server answers 503 without a maintenance notice', VALID, json(503, {})],
  ['our server refuses the token', VALID, json(401, {})],
  ['our server answers that nobody is signed in', VALID, json(200, { logged_in: false })],
];

describe('the popup', () => {
  it.each(FAILURES)('says the server could not be reached and offers no sign-in when %s', async (_name, session, answer) => {
    const { shown, a } = await openPopup(session, answer);
    expect(shown()).toEqual(NOT_CHECKED);
    expect(a.store.values.supabaseSession).toBeTruthy();
  });

  it('asks for a sign-in when no session is stored, though offline', async () => {
    const { shown } = await openPopup(null, offline);
    expect(shown()).toEqual(SIGNED_OUT);
  });

  it('asks for a sign-in when the sign-in service refuses the session', async () => {
    const refused = async (url) => (String(url).startsWith('https://auth.example.com/')
      ? { ok: false, status: 400, json: async () => ({ code: 400, error_code: 'refresh_token_not_found' }) }
      : offline());
    const { shown, a } = await openPopup(EXPIRED, refused);
    expect(a.store.values.supabaseSession).toBeUndefined();
    expect(shown()).toEqual(SIGNED_OUT);
  });

  it('still says when the server is under maintenance', async () => {
    const { shown } = await openPopup(EXPIRED, offline, { maintenance: true });
    expect(shown()).toMatchObject({ status: 'Under Maintenance', action: 'check-status' });
  });

  it('corrects itself when the connection is back, with no click', async () => {
    const { page, server, shown } = await openPopup(VALID, offline);
    expect(shown()).toEqual(NOT_CHECKED);
    server.answer = SIGNED_IN;
    page.dom.window.dispatchEvent(new page.dom.window.Event('online'));
    await settleMany();
    expect(shown()).toMatchObject({ status: 'user@example.com', button: 'Sign out', action: 'signout' });
  });

  it('takes back its server warning, and the toolbar its own, when the connection is back', async () => {
    const { a, page, server } = await openPopup(VALID, offline);
    const warning = page.document.getElementById('server-status-warning');
    expect([warning.style.display, a.store.values.tabmailServerHealthy]).toEqual(['block', false]);
    server.answer = SIGNED_IN;
    page.dom.window.dispatchEvent(new page.dom.window.Event('online'));
    await settleMany();
    expect([warning.style.display, a.store.values.tabmailServerHealthy]).toEqual(['none', true]);
  });
});

describe('the popup while the session is renewed, by it or by another page', () => {
  it('says that it is checking, never that the user is signed out', async () => {
    let answer;
    const { server, shown } = await openPopup(EXPIRED, async (url) => {
      if (!String(url).startsWith('https://auth.example.com/')) return SIGNED_IN();
      await new Promise((resolve) => { answer = resolve; });
      return json(200, { access_token: 'new', refresh_token: 'refresh-new', expires_in: 3600 })();
    });
    expect(server.asked).toContain('/auth/v1/token');
    expect(shown().status).toBe('Checking signin...');
    answer();
    await settleMany();
    expect(shown()).toMatchObject({ status: 'user@example.com', action: 'signout' });
  });
});

describe('a computer whose clock is ahead', () => {
  it('renews an expired session once, though the time the service gives has already passed', async () => {
    const renewed = { access_token: 'new', refresh_token: 'refresh-new', expires_in: 3600, expires_at: inSeconds(-10) };
    const server = { answer: json(200, renewed), asked: [] };
    const store = new DeviceStore({ supabaseSession: EXPIRED });
    const auth = createRealm({
      files: AUTH_FILES,
      stubs: { 'agent/modules/utils.js': { log() {} }, 'agent/modules/deviceSync.js': { changeAccount: async (write) => write() }, ...stubsOf(server) },
      globals: { browser: { storage: store.api() }, atob, setTimeout, clearTimeout, AbortController },
    }).require(AUTH);
    auth.initSessionHost();
    expect([await auth.getAccessToken(), await auth.getAccessToken()]).toEqual(['new', 'new']);
    expect(server.asked).toHaveLength(1);
    expect(Math.abs(store.values.supabaseSession.expires_at - inSeconds(3600))).toBeLessThan(5);
  });

  it('renews it once with the popup open, which looks at the session again whenever one is stored', async () => {
    let n = 0;
    const { server, shown } = await openPopup(EXPIRED, async (url) => {
      if (!String(url).startsWith('https://auth.example.com/')) return SIGNED_IN();
      n += 1;
      // Renewing again and again would never end the test.
      return n > 5 ? offline() : json(200, { access_token: `new-${n}`, refresh_token: `refresh-${n}`, expires_in: 3600, expires_at: inSeconds(-10) })();
    });
    expect(server.asked.filter((path) => path === '/auth/v1/token')).toHaveLength(1);
    expect(shown()).toMatchObject({ status: 'user@example.com', action: 'signout' });
  });
});

describe('a computer whose clock is wrong, or is set right while Thunderbird runs', () => {
  // Hours the clock is off when the session is renewed, and later, when our server refuses its token as expired.
  it.each([
    ['stays behind', -2, -2],
    ['stays ahead', 2, 2],
    ['was ahead and is set right', 2, 0],
    ['was behind and is set right', -2, 0],
  ])('renews a refused token once and stays signed in when the clock %s', async (_name, first, later) => {
    let off = first;
    class Clock extends Date { static now() { return Date.now() + off * 3600_000; } }
    let n = 0;
    const server = {
      asked: [],
      answer: async (url, init) => {
        // The server goes by its own clock: it refuses the first token by now.
        if (!String(url).startsWith('https://auth.example.com/')) return init.headers.Authorization === 'Bearer new-1' ? json(401, {})() : SIGNED_IN();
        n += 1;
        return json(200, { access_token: `new-${n}`, refresh_token: `refresh-${n}`, expires_in: 3600, expires_at: inSeconds(3600) })();
      },
    };
    const store = new DeviceStore({ supabaseSession: { ...EXPIRED, expires_at: 1 } });
    const auth = createRealm({
      files: AUTH_FILES,
      stubs: { 'agent/modules/utils.js': { log() {} }, 'agent/modules/deviceSync.js': { changeAccount: async (write) => write() }, ...stubsOf(server) },
      globals: { browser: { storage: store.api() }, atob, setTimeout, clearTimeout, AbortController, Date: Clock },
    }).require(AUTH);
    auth.initSessionHost();
    expect(await auth.getAccessToken()).toBe('new-1');
    off = later;
    const refused = { status: 401, clone() { return this; }, headers: { get: () => 'application/json' }, json: async () => ({}) };
    expect(await auth.handleAuthError(refused, { autoSignin: false })).not.toBe(false);
    expect([await auth.getAccessToken(), await auth.getAccessToken()]).toEqual(['new-2', 'new-2']);
    expect(store.values.supabaseSession.refresh_token).toBe('refresh-2');
    expect(server.asked.filter((path) => path === '/auth/v1/token')).toHaveLength(2);
  });
});

describe('the open settings page', () => {
  it('reads the plan and usage again when the connection is back and when the session changes', async () => {
    const INIT = readFileSync(new URL('config/modules/init.js', ROOT), 'utf8');
    const store = new DeviceStore({ supabaseSession: EXPIRED });
    const { window } = new JSDOM(readFileSync(new URL('config/config.html', ROOT), 'utf8'), { runScripts: 'outside-only' });
    // Every import of the page's start answers nothing, except the one watched here.
    for (const node of parse(INIT, { ecmaVersion: 'latest', sourceType: 'module' }).body) {
      if (node.type === 'ImportDeclaration') for (const spec of node.specifiers) window[spec.local.name] = async () => {};
    }
    let reads = 0;
    Object.assign(window, {
      $: (id) => window.document.getElementById(id),
      createPromptsUpdatedRuntimeListener: () => () => {},
      createPromptEditorsInputHandler: () => () => {},
      cleanupByokTimers: () => {},
      updateQuotaDisplay: async () => { reads += 1; },
      browser: { storage: store.api(), runtime: { onMessage: { addListener() {}, removeListener() {} }, sendMessage: async () => ({}) } },
    });
    for (const level of ['log', 'warn', 'error']) window.console[level] = () => {};
    window.eval(INIT.replace(/^import[\s\S]*?;\n/gm, '').replace(/^export /gm, ''));
    await window.initConfigPage({ SETTINGS: {}, getBackendUrl: async () => 'https://backend.example.com', log() {} });
    await settleMany(2);
    const opened = reads;
    window.dispatchEvent(new window.Event('online'));
    expect(reads).toBe(opened + 1);
    await store.api().local.set({ supabaseSession: VALID });
    await settleMany(2);
    expect(reads).toBe(opened + 2);
    await store.api().local.set({ something: 1 });
    await settleMany(2);
    expect(reads).toBe(opened + 2);
  });
});


describe('the plan and usage lines', () => {
  /** The settings page's lines on a device with `session`; `draw` reads them again. */
  async function open(session, answer) {
    const server = { answer, asked: [] };
    const a = await device(session);
    const elements = Object.fromEntries(['usage-bar', 'usage-label', 'usage-reset', 'plan-status-label', 'upgrade-to-pro-btn', 'subscription-status']
      .map((id) => [id, { textContent: '', className: '', value: 50, style: {} }]));
    const PLAN = 'config/modules/planUsage.js';
    const realm = createRealm({
      files: [PLAN, 'config/modules/dom.js', ...AUTH_FILES],
      stubs: { 'agent/modules/utils.js': { log() {} }, ...stubsOf(server) },
      globals: { document: { getElementById: (id) => elements[id] ?? null }, browser: { storage: a.store.api() }, console: { log() {}, warn() {} }, AbortController, atob, setTimeout, clearTimeout },
    });
    const draw = async () => {
      await realm.require(PLAN).updateQuotaDisplay(async () => 'https://backend.example.com');
      return { usage: elements['usage-label'].textContent, plan: elements['plan-status-label'].textContent, bar: elements['usage-bar'].value, reset: elements['usage-reset'].textContent };
    };
    return { draw, server, store: a.store, bar: elements['usage-bar'] };
  }
  const lines = async (session, answer) => (await open(session, answer)).draw();

  it.each(FAILURES)('say the server could not be reached when %s', async (_name, session, answer) => {
    expect(await lines(session, answer)).toEqual({ usage: UNREACHABLE, plan: 'Plan: N/A', bar: 0, reset: '' });
  });

  it('say that nobody is signed in when no session is stored', async () => {
    expect(await lines(null, offline)).toEqual({ usage: 'Monthly usage: N/A (Not logged in)', plan: 'Plan: Not logged in', bar: 0, reset: '' });
  });

  const PLAN_SHOWN = { logged_in: true, has_subscription: true, plan_tier: 'Basic', quota_percentage: 10, billing_period_end: inSeconds(86400) };

  it.each([
    ['a sign-out', (page) => { delete page.store.values.supabaseSession; }],
    ['a change to an account with no plan', (page) => { page.server.answer = json(200, { logged_in: true, has_subscription: false }); }],
    ['a plan whose usage is not known yet', (page) => { page.server.answer = json(200, { ...PLAN_SHOWN, quota_percentage: null }); }],
  ])("keep nothing of the plan shown before after %s", async (_name, change) => {
    const page = await open(VALID, json(200, PLAN_SHOWN));
    expect(await page.draw()).toMatchObject({ bar: 10, reset: expect.stringMatching(/^Resets /) });
    change(page);
    expect(await page.draw()).toMatchObject({ bar: 0, reset: '' });
  });

  it('show the bar again after a plan that hides it', async () => {
    const page = await open(VALID, json(200, PLAN_SHOWN));
    page.store.values.tabmailBillingBannerDebug = 'byok';
    await page.draw();
    expect(page.bar.style.display).toBe('none');
    delete page.store.values.supabaseSession;
    await page.draw();
    expect(page.bar.style.display).toBe('');
  });
});

const BACKGROUND = readFileSync(new URL('agent/background.js', ROOT), 'utf8');

/** background.js's top-level statement that follows the stored session, run on `store`. */
function iconFollowing(store) {
  const wanted = parse(BACKGROUND, { ecmaVersion: 'latest', sourceType: 'module' }).body
    .filter((n) => n.type === 'ExpressionStatement')
    .map((n) => BACKGROUND.slice(n.start, n.end))
    .filter((text) => text.startsWith('browser.storage.onChanged.addListener(') && text.includes('supabaseSession'));
  expect(wanted).toHaveLength(1);
  const icon = [];
  vm.runInNewContext(wanted.join('\n'), {
    browser: { storage: store.api() },
    updateIconBasedOnAuthState: async (signedIn) => { icon.push(signedIn); },
  });
  return icon;
}

describe('the toolbar icon', () => {
  it('follows the stored session, whoever stores or removes it', async () => {
    const store = new DeviceStore({});
    const icon = iconFollowing(store);
    const { local } = store.api();
    await local.set({ supabaseSession: VALID });
    await local.set({ something: 1 });
    await local.remove('supabaseSession');
    await settleMany(2);
    expect(icon).toEqual([true, false]);
  });

  it('is set at startup from the stored session, with no request', () => {
    expect(BACKGROUND).toContain('await updateIconBasedOnAuthState(!!(await getSession()));');
    expect(BACKGROUND).not.toMatch(/\bisLoggedIn\b/);
  });
});

describe('a summary bubble that shows no summary', () => {
  const RENDERER = readFileSync(new URL('theme/modules/bubblesRenderer.js', ROOT), 'utf8');

  /** bubblesRenderer.js in a displayed message; `load` runs it once more, as a repeated injection does. */
  function openMessage(store) {
    const { window } = new JSDOM('<body></body>', { runScripts: 'outside-only' });
    const listeners = new Set();
    const asked = [];
    window.console.log = () => {};
    window.browser = {
      storage: store.api(),
      runtime: {
        sendMessage: async (m) => { asked.push(m.command); },
        onMessage: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) },
      },
    };
    window.TabMailSummaryBubble = { displaySummary() {}, setProcessing() {} };
    const load = () => window.eval(RENDERER);
    load();
    return {
      load,
      processing: () => listeners.forEach((fn) => fn({ command: 'summaryProcessing' })),
      show: (message) => listeners.forEach((fn) => fn({ command: 'displaySummary', blurb: 'Text', todos: '', ...message })),
      online: () => window.dispatchEvent(new window.Event('online')),
      retries: () => asked.filter((command) => command === 'tm-summary-retry').length,
    };
  }

  it('asks for the summary again when the connection is back and when a session was stored, not when it ended', async () => {
    const store = new DeviceStore({ supabaseSession: EXPIRED });
    const message = openMessage(store);
    message.show({ isWarning: true });
    message.online();
    expect(message.retries()).toBe(1);
    await store.api().local.set({ supabaseSession: VALID });
    await settleMany(2);
    expect(message.retries()).toBe(2);
    await store.api().local.remove('supabaseSession');
    await settleMany(2);
    expect(message.retries()).toBe(2);
  });

  it.each([
    ['its first summary failed', () => {}],
    ['the summary asked for again after a notice failed too', (message) => message.show({ isWarning: true })],
  ])('asks again while it shows the loading text: %s', async (_name, before) => {
    const store = new DeviceStore({ supabaseSession: VALID });
    const message = openMessage(store);
    before(message);
    message.processing();
    message.online();
    expect(message.retries()).toBe(1);
    await store.api().local.set({ supabaseSession: { ...VALID, access_token: 'renewed' } });
    await settleMany(2);
    expect(message.retries()).toBe(2);
  });

  it('asks for nothing once a summary is shown', async () => {
    const store = new DeviceStore({ supabaseSession: EXPIRED });
    const message = openMessage(store);
    message.show({ isWarning: true });
    message.processing();
    message.show({ isWarning: false });
    message.online();
    await store.api().local.set({ supabaseSession: VALID });
    await settleMany(2);
    expect(message.retries()).toBe(0);
  });

  it('asks once, though its script was loaded twice', async () => {
    const store = new DeviceStore({ supabaseSession: EXPIRED });
    const message = openMessage(store);
    message.show({ isWarning: true });
    message.load();
    message.online();
    await store.api().local.set({ supabaseSession: VALID });
    await settleMany(2);
    expect(message.retries()).toBe(2);
  });
});

describe('the summary of a displayed message', () => {
  const SUMMARY = 'agent/modules/summary.js';
  const NOT_SIGNED_IN = 'Not logged in, please signin from the toolbar menu on the top-right';

  /** summary.js on a device with `session`; every message sent to a tab is recorded in `sent`. */
  async function summaries(session, server) {
    const a = await device(session);
    const sent = [];
    const summary = async (_message, _force, cacheOnly) => (cacheOnly || server.summaryFails ? null : { id: 'key', blurb: 'The summary', todos: '' });
    const realm = createRealm({
      files: [SUMMARY, 'agent/modules/displayedMessage.js', ...AUTH_FILES],
      stubs: {
        ...stubsOf(server),
        'agent/modules/utils.js': { log() {}, getUniqueMessageKey: async () => 'key' },
        'chat/modules/privacySettings.js': { getPrivacyOptOutAllAiEnabled: async () => false },
        'agent/modules/actionGenerator.js': { getAction: async () => null },
        'agent/modules/folderUtils.js': { isInboxFolder: () => false },
        'agent/modules/deviceSync.js': { isAutoEnabled: () => false, changeAccount: async (write) => write() },
        'agent/modules/senderFilter.js': { isInternalSender: async () => false },
        'agent/modules/summaryDisplaySettings.js': { getShowAiSummariesEnabled: async () => true },
        'agent/modules/storedText.js': { decodedSummary: async (stored) => stored },
        'agent/modules/summaryGenerator.js': { getSummary: summary },
        'agent/modules/tagHelper.js': { runThreadAggregation: async () => {} },
      },
      globals: {
        browser: {
          storage: a.store.api(),
          tabs: { sendMessage: async (tab, m) => { sent.push([tab, m.command, m.blurb, m.isWarning]); } },
          messageDisplay: { getDisplayedMessages: async (tab) => ({ messages: tab === 7 ? [{ id: 1, folder: {} }] : [] }) },
        },
        AbortController, atob, clearTimeout, setTimeout: (run) => setTimeout(run, 0),
      },
    });
    realm.require(AUTH).initSessionHost();
    return { retry: (tab) => realm.require(SUMMARY).retrySummary({ id: tab }), sent };
  }

  it.each([
    ['the server could not be reached, to a signed-in user', EXPIRED, UNREACHABLE],
    ['to sign in, to a user with no session', null, NOT_SIGNED_IN],
  ])('says %s', async (_name, session, text) => {
    const { retry, sent } = await summaries(session, { answer: offline, asked: [] });
    await retry(7);
    expect(sent.at(-1)).toEqual([7, 'displaySummary', text, true]);
  });

  it('replaces the notice when it is asked for again, in the tab that asked', async () => {
    const server = { answer: offline, asked: [] };
    const { retry, sent } = await summaries(EXPIRED, server);
    await retry(7);
    server.answer = json(200, { access_token: 'new', refresh_token: 'refresh-new', expires_in: 3600, expires_at: inSeconds(3600) });
    await retry(7);
    expect(sent.at(-1).slice(0, 3)).toEqual([7, 'displaySummary', 'The summary']);
    expect(sent.at(-1)[3]).not.toBe(true);
    const before = sent.length;
    await retry(8); // no message displayed there
    expect(sent).toHaveLength(before);
  });

  it('replaces the loading text of one that failed, when it is asked for again', async () => {
    const server = { answer: offline, asked: [], summaryFails: true };
    const { retry, sent } = await summaries(VALID, server);
    await retry(7);
    // The loading text stays: nothing but the error, which the bubble does not show, follows it.
    expect(sent.map(([, command]) => command)).toEqual(['summaryProcessing', 'summaryError']);
    server.summaryFails = false;
    await retry(7);
    expect(sent.at(-1).slice(0, 3)).toEqual([7, 'displaySummary', 'The summary']);
  });

  it('is asked for again by the background for the tab whose bubble asks', () => {
    const tree = parse(BACKGROUND, { ecmaVersion: 'latest', sourceType: 'module' });
    const node = tree.body.find((n) => n.type === 'FunctionDeclaration' && n.id.name === 'setupRuntimeMessageListener');
    const asked = [];
    let listener;
    vm.runInNewContext(`${BACKGROUND.slice(node.start, node.end).replaceAll('import(', '__import(')}\nsetupRuntimeMessageListener();`, {
      log() {}, cleanupRuntimeListeners() {},
      retrySummary: (tab) => { asked.push(tab.id); },
      browser: { runtime: { onMessage: { addListener: (fn) => { listener = fn; } } } },
    });
    listener({ command: 'tm-summary-retry' }, { tab: { id: 7 } }, () => {});
    expect(asked).toEqual([7]);
  });
});

describe('the other screens that need a token', () => {
  const said = (run) => run.then((answer) => answer.error, (error) => error.message);
  const BYOK = 'config/modules/byokSettings.js';
  const LINK = 'chatlink/modules/core.js';
  const DOWNLOAD = 'chat/fsm/templateDownload.js';

  /** `file` on a device with `session`, offline. Imports it does not use here answer nothing. */
  async function load(file, session, stubs = {}) {
    const a = await device(session);
    const source = readFileSync(new URL(file, ROOT), 'utf8');
    const unused = Object.fromEntries(parse(source, { ecmaVersion: 'latest', sourceType: 'module' }).body
      .filter((n) => n.type === 'ImportDeclaration')
      .map((n) => [new URL(n.source.value, new URL(file, ROOT)).href.slice(ROOT.href.length), {}])
      .filter(([path]) => path !== AUTH));
    const base = stubsOf({ answer: offline, asked: [] });
    base['agent/modules/config.js'].getTemplateWorkerUrl = async () => 'https://templates.example.com';
    return createRealm({
      files: [file, ...AUTH_FILES],
      stubs: { ...unused, ...base, 'agent/modules/utils.js': { log() {} }, ...stubs },
      globals: { browser: { storage: a.store.api() }, console: { log() {}, warn() {}, error() {} }, AbortController, atob, setTimeout, clearTimeout },
    }).require(file);
  }

  async function download(session) {
    const ctx = { activePid: 1, fsmSessions: { 1: { downloadTemplateArgs: { templateId: 't' } } } };
    const shown = [];
    const chat = await load(DOWNLOAD, session, {
      'chat/chat.js': { createNewAgentBubble: async () => ({ classList: { remove() {} } }) },
      'chat/modules/context.js': { ctx },
      'chat/modules/helpers.js': { streamText: (_, text) => shown.push(text) },
      'chat/fsm/core.js': { executeAgentAction: async () => {} },
    });
    await chat.runStateDownloadTemplateList();
    expect(ctx.state).toBe('exec_fail');
    expect(ctx.fsmSessions[1].failReason).toBe(shown[0]);
    return { error: shown[0] };
  }

  it.each([
    ['WhatsApp linking', async (session) => (await load(LINK, session)).generateLinkingCode(), 'Not logged in'],
    ['the own-key catalog', async (session) => (await load(BYOK, session)).fetchByokCatalog(), 'Not authenticated'],
    ['the own-key test', async (session) => (await load(BYOK, session)).listByokModels('openai', 'key'), 'Not authenticated'],
    ["the chat's template download", download, 'Authentication not available. Please sign in first.'],
  ])('%s says the server could not be reached to a signed-in user, and asks only one with no session to sign in', async (_name, run, signedOut) => {
    expect(await said(run(EXPIRED))).toBe(UNREACHABLE);
    expect(await said(run(null))).toBe(signedOut);
  });
});

describe('every text that asks for a sign-in', () => {
  // A line that names the sign-in text goes through noTokenText, or is one of these, reached with no session only.
  const NO_SESSION_ONLY = [
    'notLoggedInMessage: "Not logged in, please signin from the toolbar menu on the top-right",',
    'planStatusLabel.textContent = "Plan: Not logged in";',
    'statusText.textContent = "Not logged in";',
  ];
  it('is only for a user with no session', async () => {
    const { execFileSync } = await import('node:child_process');
    const files = execFileSync('git', ['ls-files', '*.js'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter((f) => f && !f.startsWith('test/'));
    const loose = files.flatMap((file) => readFileSync(new URL(file, ROOT), 'utf8').split('\n')
      .map((line) => line.trim())
      .filter((line) => !line.startsWith('//') && !line.startsWith('*') && /["'`][^"'`]*(not (logged|signed) in|not authenticated|please sign ?in|sign in first)/i.test(line))
      .filter((line) => !line.includes('noTokenText(') && !/\blog\(|console\./.test(line)));
    expect(loose.sort()).toEqual([...NO_SESSION_ONLY].sort());
  });
});
