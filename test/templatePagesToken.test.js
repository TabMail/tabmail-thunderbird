/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// templatePagesToken.test.js — the templates page and the marketplace page make their calls with a valid token
// of the stored session (#206): one that has expired is refreshed first, by the add-on's one token reader, and the
// refreshed session is stored by the background. The real pages and the real supabaseAuth.js.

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

/** Opens `page` on a device whose stored session is `session`; a refresh is answered by `refresh`. Returns the
 * device's stored values and every request the page made to the template server, with its token. */
async function open(page, session, refresh = async () => ({ ok: true, status: 200, json: async () => NEW })) {
  const a = await new BulletDevice('A', new DeviceStore({ supabaseSession: session }), new BulletRelay()).start();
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
  const { document } = await loadPage(a, {
    ...page,
    files: [...page.files, ...AUTH_FILES, 'agent/modules/statusLine.js'],
    stubs,
    globals: { URLSearchParams, AbortController, atob },
    runtime: { sendMessage: async (m) => (m.command === 'store-session' ? background.handleStoreSessionMessage(m) : { ok: true, templates: [] }) },
  });
  await settleMany();
  return { document, values: a.store.values, refreshes, calls };
}

const MARKETPLACE = { html: 'marketplace/marketplace.html', files: ['marketplace/marketplace.js'] };
const TEMPLATES = { html: 'templates/templates.html', files: ['templates/templates.js', 'agent/modules/templateManager.js'] };
const PAGES = [
  ['the marketplace page, Browse', MARKETPLACE, null],
  ['the marketplace page, My Templates', MARKETPLACE, '.tab-btn[data-tab="my-templates"]'],
  ["the templates page's marketplace list", TEMPLATES, '#marketplace-retry-btn'],
];

describe("the template pages' calls", () => {
  it.each(PAGES)('refresh an expired token once and store it: %s', async (_name, page, button) => {
    const p = await open(page, OLD);
    if (button) {
      p.document.querySelector(button).click();
      await settleMany();
    }
    expect(p.calls.length).toBeGreaterThan(0);
    expect(new Set(p.calls.map(([, bearer]) => bearer))).toEqual(new Set(['Bearer new']));
    expect(p.refreshes).toEqual(['refresh-old']);
    expect(p.values.supabaseSession).toEqual(NEW);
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

  it.each(PAGES)('are not made when the refresh fails offline: the page asks for a sign-in and the session stays: %s', async (_name, page, button) => {
    const p = await open(page, OLD, async () => { throw new TypeError('synthetic network off'); });
    if (button) {
      p.document.querySelector(button).click();
      await settleMany();
    }
    expect(p.refreshes.length).toBeGreaterThan(0);
    expect(p.calls).toEqual([]);
    expect(p.document.body.textContent).toContain('Please sign in');
    expect(p.values.supabaseSession).toEqual(OLD);
  });

  // The other calls (install, share, unshare) use the same reader: neither page reads the stored session.
  it.each(['templates/templates.js', 'marketplace/marketplace.js'])('%s never reads the stored session itself', (file) => {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    expect(source).not.toMatch(/supabaseSession|access_token/);
    expect(source.match(/await getAccessToken\(\)/g).length).toBe(source.match(/Bearer \$\{token\}/g).length);
  });
});
