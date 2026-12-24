/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// templatePagesToken.test.js — the templates page and the marketplace page make their calls with a valid token
// of the stored session (#206): one that has expired is refreshed first, by the add-on's one token reader, and the
// refreshed session is stored by the background. With no token, a user who is signed in is told that the server could
// not be reached, and only one who is signed out is asked to sign in. The real pages and the real supabaseAuth.js.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BulletDevice, BulletRelay, DeviceStore } from './support/bulletDevices.js';
import { loadPage } from './support/addonPage.js';
import { createRealm } from './support/deviceRealm.js';
import { settleMany } from './support/promptsPage.js';

const AUTH = 'agent/modules/supabaseAuth.js';
const AUTH_FILES = [AUTH, 'agent/modules/signinEnvelope.js'];
const inSeconds = (s) => Math.floor(Date.now() / 1000) + s;
const OLD = { access_token: 'old', refresh_token: 'refresh-old', expires_at: inSeconds(-10) };
const NEW = { access_token: 'new', refresh_token: 'refresh-new', expires_at: inSeconds(3600) };

/** A device whose stored session is `session` (none: signed out); a refresh is answered by `refresh`. Returns the
 * device, the refresh tokens sent, every request made to the template server with its token, and what a page needs. */
async function device(session, refresh = async () => ({ ok: true, status: 200, json: async () => ({ ...NEW, expires_in: 3600 }) })) {
  const a = await new BulletDevice('A', new DeviceStore({ supabaseSession: session }), new BulletRelay()).start();
  // The device signs itself in when it starts with no session.
  if (!session) delete a.store.values.supabaseSession;
  const refreshes = [];
  const calls = [];
  const stubs = {
    'agent/modules/config.js': {
      SETTINGS: { supabaseUrl: 'https://auth.example.com', supabaseAnonKey: 'key', authTokenRefreshRetries: 1, authTokenRefreshTimeoutMs: 5000 },
      getBackendUrl: async () => 'https://backend.example.com',
      getTemplateWorkerUrl: async () => 'https://templates.example.com',
    },
    'agent/modules/ownServerFetch.js': {
      ownServerFetch: async (url, init) => {
        if (url.startsWith('https://auth.example.com/')) {
          refreshes.push(JSON.parse(init.body).refresh_token);
          return refresh();
        }
        calls.push([new URL(url).pathname, init.headers.Authorization]);
        return { ok: true, status: 200, json: async () => ({ templates: [], pagination: { has_more: false, offset: 0 }, limits: { max_templates: 20, current_count: 0 } }) };
      },
    },
  };
  const background = createRealm({
    files: AUTH_FILES,
    stubs: { 'agent/modules/utils.js': { log() {} }, 'agent/modules/deviceSync.js': { changeAccount: async (write) => write() }, ...stubs },
    globals: { browser: { storage: a.store.api() }, atob, setTimeout, clearTimeout },
  }).require(AUTH);
  background.initSessionHost();
  const sendMessage = async (m) => (m.command === 'store-session' ? background.handleStoreSessionMessage(m) : { ok: true, templates: [] });
  return { a, stubs, sendMessage, refreshes, calls };
}

/** Opens `page` on such a device. */
async function open(page, session, refresh) {
  const { a, stubs, sendMessage, refreshes, calls } = await device(session, refresh);
  const { document } = await loadPage(a, {
    ...page,
    files: [...page.files, ...AUTH_FILES, 'agent/modules/statusLine.js'],
    stubs,
    globals: { URLSearchParams, AbortController, atob },
    runtime: { sendMessage },
  });
  await settleMany();
  return { document, values: a.store.values, refreshes, calls };
}

/** The chat's share of a template, confirmed, on such a device. Returns what the chat shows and why it failed. */
async function shareFromChat(session, refresh) {
  const { a, stubs, sendMessage, calls } = await device(session, refresh);
  const SHARE = 'chat/fsm/templateShare.js';
  const shown = [];
  const template = { id: 'own', name: 'Own', instructions: [], exampleReply: '' };
  const ctx = { activePid: 1, fsmSessions: { 1: { shareTemplateArgs: { template } } } };
  await createRealm({
    files: [SHARE, ...AUTH_FILES],
    stubs: {
      'agent/modules/utils.js': { log() {} },
      'agent/modules/deviceSync.js': { changeAccount: async (write) => write() },
      'chat/chat.js': { createNewAgentBubble: async () => ({ classList: { remove() {} } }) },
      'chat/modules/context.js': { ctx },
      'chat/modules/converse.js': { awaitUserInput() {} },
      'chat/modules/helpers.js': { streamText: (_, text) => shown.push(text) },
      'chatlink/modules/fsm.js': { relayFsmConfirmation: async () => {} },
      'chat/fsm/core.js': { executeAgentAction: async () => {} },
      ...stubs,
    },
    globals: { browser: { storage: a.store.api(), runtime: { sendMessage } }, atob, setTimeout, clearTimeout, AbortController },
  }).require(SHARE).runStateShareTemplateExec();
  return { shown, failReason: ctx.fsmSessions[1].failReason, state: ctx.state, calls };
}

const MARKETPLACE = { html: 'marketplace/marketplace.html', files: ['marketplace/marketplace.js'] };
const TEMPLATES = { html: 'templates/templates.html', files: ['templates/templates.js', 'agent/modules/templateManager.js'] };
const UNREACHABLE = "TabMail's server could not be reached. Please try again.";
const offline = async () => { throw new TypeError('synthetic network off'); };
const PAGES = [
  ['the marketplace page, Browse', MARKETPLACE, null],
  ['the marketplace page, My Templates', MARKETPLACE, '.tab-btn[data-tab="my-templates"]'],
  ["the templates page's marketplace list", TEMPLATES, '#marketplace-retry-btn'],
];

describe("the template pages' calls", () => {
  it.each(PAGES)('refresh an expired token once and store it: %s', async (_name, page, button) => {
    const earliest = inSeconds(3600);
    const p = await open(page, OLD);
    if (button) {
      p.document.querySelector(button).click();
      await settleMany();
    }
    expect(p.calls.length).toBeGreaterThan(0);
    expect(new Set(p.calls.map(([, bearer]) => bearer))).toEqual(new Set(['Bearer new']));
    expect(p.refreshes).toEqual(['refresh-old']);
    // It expires an hour after it was stored: some time between the page's opening and now.
    const { expires_at } = p.values.supabaseSession;
    expect(p.values.supabaseSession).toEqual({ ...NEW, expires_at });
    expect(expires_at).toBeGreaterThanOrEqual(earliest);
    expect(expires_at).toBeLessThanOrEqual(inSeconds(3600));
  });

  it.each(PAGES)('use a token that is still valid as it is: %s', async (_name, page, button) => {
    const p = await open(page, { ...NEW, access_token: 'valid' });
    if (button) {
      p.document.querySelector(button).click();
      await settleMany();
    }
    expect(p.calls.length).toBeGreaterThan(0);
    expect(new Set(p.calls.map(([, bearer]) => bearer))).toEqual(new Set(['Bearer valid']));
    expect(p.refreshes).toEqual([]);
  });

  it.each(PAGES)('are not made when the refresh fails offline: the page says the server could not be reached, never to sign in, and the session stays: %s', async (_name, page, button) => {
    const p = await open(page, OLD, offline);
    if (button) {
      p.document.querySelector(button).click();
      await settleMany();
    }
    expect(p.refreshes.length).toBeGreaterThan(0);
    expect(p.calls).toEqual([]);
    expect(p.document.body.textContent).toContain(UNREACHABLE);
    expect(p.document.body.textContent).not.toContain('Please sign in');
    expect(p.values.supabaseSession).toEqual(OLD);
  });

  it.each(PAGES)('are not made signed out: the page asks for a sign-in: %s', async (_name, page, button) => {
    const p = await open(page, null);
    if (button) {
      p.document.querySelector(button).click();
      await settleMany();
    }
    expect(p.calls).toEqual([]);
    expect(p.document.body.textContent).toContain('Please sign in');
    expect(p.document.body.textContent).not.toContain(UNREACHABLE);
  });

  it.each([
    ['offline with an expired token, says the server could not be reached', OLD, UNREACHABLE],
    ['signed out, asks for a sign-in', null, 'Authentication not available. Please sign in first.'],
  ])('a share from the chat %s', async (_name, session, text) => {
    const share = await shareFromChat(session, offline);
    expect(share.shown).toEqual([text]);
    expect(share.failReason).toBe(text);
    expect(share.state).toBe('exec_fail');
    expect(share.calls).toEqual([]);
  });

  // The other calls (install, share, unshare) use the same reader: neither page reads the stored session.
  it.each(['templates/templates.js', 'marketplace/marketplace.js'])('%s never reads the stored session itself', (file) => {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    expect(source).not.toMatch(/supabaseSession|access_token/);
    const reads = source.match(/await getAccessToken\(\)/g).length;
    expect(source.match(/Bearer \$\{token\}/g).length).toBe(reads);
    // Each of them asks for a sign-in only through noTokenText, which looks for a stored session first.
    expect(source.match(/await noTokenText\("Please sign in/g).length).toBe(reads);
    expect(source.match(/Please sign in/g).length).toBe(reads);
  });
});
