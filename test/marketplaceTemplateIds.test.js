/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// marketplaceTemplateIds.test.js — a template's id is the server's text, never markup: every marketplace card
// (the marketplace page's Browse and My Templates lists, the templates page's marketplace list) keeps the id it
// was given and builds nothing from it, whatever characters it holds; and installing from a card still finds that
// card. The real pages, on a simulated device.

import { describe, expect, it } from 'vitest';
import { BulletDevice, BulletRelay, DeviceStore } from './support/bulletDevices.js';
import { loadPage } from './support/addonPage.js';
import { settleMany } from './support/promptsPage.js';

/** Ids no server should send, each holding characters that mean something in markup. */
const ODD_IDS = ['a" data-extra="1', "b' data-extra='1", 'c><i data-extra="1">x</i>', 'd&amp;e'];

const template = (id, n) => ({
  id,
  name: `Template ${n}`,
  description: 'A description',
  instructions: ['Be brief'],
  example_reply: 'Thanks!',
  download_count: 3,
  status: 'approved',
});

/** A worker answering every list with `templates` and every download with the template asked for. */
function worker(templates) {
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    const path = new URL(url).pathname;
    if (path.startsWith('/download/')) {
      const id = decodeURIComponent(path.slice('/download/'.length));
      const found = templates.find((t) => t.id === id);
      return { ok: !!found, status: found ? 200 : 404, json: async () => ({ template: found }) };
    }
    return { ok: true, status: 200, json: async () => ({ templates, pagination: { has_more: false, offset: templates.length }, limits: { max_templates: 20, current_count: templates.length } }) };
  };
  return { fetch, calls };
}

async function signedInDevice() {
  const a = await new BulletDevice('A', new DeviceStore(), new BulletRelay()).start();
  return a;
}

const STUBS = (server) => ({
  'agent/modules/config.js': { getTemplateWorkerUrl: async () => 'https://templates.example.com' },
  'agent/modules/ownServerFetch.js': { ownServerFetch: server.fetch },
  'agent/modules/supabaseAuth.js': { getAccessToken: async () => 'token' },
});

/** Every card in `list` keeps its template's id, and nothing in the list was built from an id. */
function expectIdsKept(document, listId, ids) {
  const list = document.getElementById(listId);
  const cards = [...list.querySelectorAll('.marketplace-card')];
  expect(cards.map((card) => card.dataset.id)).toEqual(ids);
  expect(list.querySelectorAll('[data-extra]').length).toBe(0);
  expect(list.querySelectorAll('i').length).toBe(0);
}

describe('template ids on the marketplace page', () => {
  it('the Browse list keeps each id as text, and Install finds its own card', async () => {
    const a = await signedInDevice();
    const templates = ODD_IDS.map(template);
    const server = worker(templates);
    const page = await loadPage(a, { html: 'marketplace/marketplace.html', files: ['marketplace/marketplace.js', 'agent/modules/statusLine.js'], stubs: STUBS(server), globals: { URLSearchParams } });
    expectIdsKept(page.document, 'marketplace-list', ODD_IDS);

    const card = [...page.document.querySelectorAll('#marketplace-list .marketplace-card')][0];
    card.querySelector('.install-btn').click();
    await settleMany();
    expect(server.calls.filter((url) => url.includes('/download/'))).toEqual([`https://templates.example.com/download/${ODD_IDS[0]}`]);
    expect(card.querySelector('.install-btn').textContent).toContain('Installed');
  });

  it('Install in a card\'s detail view marks that card installed, and no other', async () => {
    const a = await signedInDevice();
    const server = worker(ODD_IDS.map(template));
    const page = await loadPage(a, { html: 'marketplace/marketplace.html', files: ['marketplace/marketplace.js', 'agent/modules/statusLine.js'], stubs: STUBS(server), globals: { URLSearchParams } });
    const cards = [...page.document.querySelectorAll('#marketplace-list .marketplace-card')];
    cards[2].querySelector('.marketplace-card-preview').click();
    await settleMany();
    page.document.getElementById('modal-install-btn').click();
    await settleMany();
    expect(server.calls.filter((url) => url.includes('/download/'))).toEqual([`https://templates.example.com/download/${ODD_IDS[2]}`]);
    expect(page.document.getElementById('modal-install-btn').textContent).toContain('Installed');
    cards.forEach((card, i) => {
      const button = card.querySelector('.install-btn');
      expect([i, button.textContent.includes('Installed'), button.disabled]).toEqual([i, i === 2, i === 2]);
    });
  });

  it('the My Templates list keeps each id as text', async () => {
    const a = await signedInDevice();
    const server = worker(ODD_IDS.map(template));
    const page = await loadPage(a, { html: 'marketplace/marketplace.html', files: ['marketplace/marketplace.js', 'agent/modules/statusLine.js'], stubs: STUBS(server), globals: { URLSearchParams } });
    page.document.querySelector('.tab-btn[data-tab="my-templates"]').click();
    await settleMany();
    expectIdsKept(page.document, 'my-templates-list', ODD_IDS);
    expect(page.document.querySelectorAll('#my-templates-list .unshare-btn').length).toBe(ODD_IDS.length);
  });
});

describe('template ids on the templates page', () => {
  it('its marketplace list keeps each id as text, and Install finds its own card', async () => {
    const a = await signedInDevice();
    const server = worker(ODD_IDS.map(template));
    const page = await loadPage(a, {
      html: 'templates/templates.html',
      files: ['templates/templates.js', 'agent/modules/templateManager.js', 'agent/modules/statusLine.js'],
      stubs: STUBS(server),
      globals: { URLSearchParams },
      runtime: { sendMessage: async (m) => (m.command === 'templates-add' ? { ok: true, template: { ...m.template, enabled: true } } : { ok: true, templates: [] }) },
    });
    page.document.getElementById('marketplace-retry-btn').click();
    await settleMany();
    expectIdsKept(page.document, 'marketplace-list', ODD_IDS);

    // Each card in turn, the ones with a double quote in their id among them.
    const cards = [...page.document.querySelectorAll('#marketplace-list .marketplace-card')];
    for (const [i, card] of cards.entries()) {
      card.querySelector('.install-btn').click();
      await settleMany();
      expect(server.calls.filter((url) => url.includes('/download/'))).toEqual(ODD_IDS.slice(0, i + 1).map((id) => `https://templates.example.com/download/${id}`));
      expect(cards.map((c) => c.querySelector('.install-btn').textContent.includes('Installed'))).toEqual(cards.map((_, j) => j <= i));
    }
  });
});
