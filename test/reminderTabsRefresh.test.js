/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// #198: the settings page's open Reminders or Tasks tab shows a reminder or task turned on or off
// elsewhere (the chat, the background, another device) without being reloaded: on the rows shown, which stay
// in place, and with no new list, whose making reads the whole inbox. The real page and tab modules run on a
// simulated device whose real reminder store makes each change, so the page listens to what that store writes.

import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import { BulletDevice, BulletRelay, DeviceStore } from './support/bulletDevices.js';
import { createRealm } from './support/deviceRealm.js';
import { settleMany } from './support/promptsPage.js';

const ROOT = new URL('../', import.meta.url);
const REMINDERS = 'agent/modules/reminderStateStore.js';
const noop = () => {};
const LIST = [
  { hash: 'm:invoice', type: 'reminder', source: 'message', content: 'Pay the synthetic invoice' },
  { hash: 'k:garden', type: 'reminder', source: 'kb', content: 'Water the synthetic garden' },
  // The same text with another date: the store keeps one state for both.
  { hash: 'k:garden', type: 'reminder', source: 'kb', content: 'Water the synthetic garden', dueDate: '2999-01-02' },
  { hash: 't:digest', type: 'task', source: 'kb', content: 'Send the synthetic digest' },
  { hash: 't:backup', type: 'task', source: 'kb', content: 'Check the synthetic backup' },
  { hash: 't:backup', type: 'task', source: 'kb', content: 'Check the synthetic backup' },
];
const TITLES = {
  reminders: { on: 'Click to hide this reminder', off: 'Click to show this reminder' },
  tasks: { on: 'Click to disable this scheduled task', off: 'Click to enable this scheduled task' },
};
// Each tab lists `once` one time and `twice` two times.
const TABS = [['reminders', 'm:invoice', 'k:garden'], ['tasks', 't:digest', 't:backup']];

const open = [];
afterEach(async () => {
  for (const { dom, device } of open.splice(0)) {
    dom.window.close();
    await device.sync.cleanupDeviceSync();
  }
});

/** The settings page on a device; `background` answers the reminder list, toggles and deletions as background.js does.
 * `held`, when set to an array, keeps each list answer until the test sends it; `holdToggles` each toggle, unsaved. */
async function openSettings() {
  const device = await new BulletDevice('A', new DeviceStore({ prompt_history_migrated: true }), new BulletRelay(), { files: [REMINDERS] }).start();
  const store = device.realm.require(REMINDERS);
  const dom = new JSDOM(readFileSync(new URL('prompts/prompts.html', ROOT), 'utf8'));
  await settleMany(2);
  const { document } = dom.window;
  const background = { lists: 0, held: null, holdToggles: null };
  let listed = LIST;
  const sendMessage = async ({ command, hash }) => {
    if (command === 'get-all-reminders') {
      background.lists++;
      const disabled = await store.getDisabledHashes();
      const answer = { ok: true, reminders: listed.map((r) => ({ ...r, enabled: !disabled.has(r.hash) })) };
      if (background.held) await new Promise((send) => { background.held.push(send); });
      return answer;
    }
    if (command === 'enable-reminder' || command === 'disable-reminder') {
      if (background.holdToggles) await new Promise((save) => { background.holdToggles.push(save); });
      await store.setEnabled(hash, command === 'enable-reminder');
    }
    if (command === 'delete-kb-reminder') listed = listed.filter((r) => r.hash !== hash);
    return { ok: true, connected: false };
  };
  const realm = createRealm({
    files: ['prompts/prompts.js', 'prompts/modules/reminders.js', 'prompts/modules/tasks.js', 'prompts/modules/utils.js'],
    stubs: {
      'agent/modules/utils.js': { log: noop },
      'agent/modules/statusLine.js': { scheduleStatusHide: noop },
      [REMINDERS]: store,
      'agent/modules/actionCompactConfig.js': { ACTION_CONFIG_TS_KEY: 'action-config-ts' },
      'theme/palette/palette.js': { injectPaletteIntoDocument: async () => {} },
      'prompts/modules/developer.js': { clearTestOutput: noop, runKbRefineTest: noop },
      'prompts/modules/history.js': { initHistoryHandlers: noop, loadChatHistory: async () => '', showClearAllConfirmation: noop },
      'agent/modules/promptStore.js': { BULLET_STATE_KEYS: {}, PROMPT_KEYS: {}, SECTION_MARKER_REFUSAL: 'refused', readView: async () => ({ content: '', captured: {} }) },
      'agent/modules/storedText.js': { decodedLines: async () => [], decodedText: async (text) => text },
      'prompts/modules/markdown.js': { pageSections: () => [], removeItem: noop },
      'prompts/modules/storage.js': Object.fromEntries(['addLine', 'editShown', 'loadActionConfig', 'loadKbConfig', 'resetSection', 'resetWholeField', 'saveActionConfig', 'saveKbConfig'].map((name) => [name, async () => {}])),
    },
    globals: {
      document, window: dom.window, navigator: { platform: 'MacIntel' }, requestAnimationFrame: noop, confirm: () => true,
      setTimeout: () => 1, clearTimeout: noop, setInterval: () => 1, clearInterval: noop,
      console: { log: noop, warn: noop },
      browser: { storage: device.store.api(), runtime: { sendMessage, getURL: (path) => `moz-extension://synthetic/${path}` } },
    },
  });
  realm.require('prompts/prompts.js');
  document.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
  await settleMany();
  open.push({ dom, device });
  const rows = (tab) => [...document.querySelectorAll(`#${tab}-list .reminder-item`)];
  return {
    document, store, background, rows,
    clearMap: () => device.store.api().local.remove('disabled_reminders_v2'),
    show: async (tab) => {
      document.querySelector(`.prompt-tab[data-prompt="${tab}"]`).click();
      await settleMany();
    },
    /** The rows shown, each as `on`, `off`, or what its checkbox, look and title say when they disagree. */
    shown: (tab) => rows(tab).map((el) => {
      const box = el.querySelector('input');
      const said = [box.checked, !el.classList.contains('disabled'), box.title === TITLES[tab].on];
      const word = said.every(Boolean) ? 'on' : said.some(Boolean) || box.title !== TITLES[tab].off ? JSON.stringify(said) : 'off';
      return [el.dataset.hash, word];
    }),
  };
}

describe.each(TABS)('the open %s tab follows changes made elsewhere (#198)', (tab, once, twice) => {
  const state = (first, second) => [[once, first], [twice, second], [twice, second]];

  it('shows an entry turned off elsewhere and on again, on the same rows and with no new list', async () => {
    const page = await openSettings();
    await page.show(tab);
    expect(page.shown(tab)).toEqual(state('on', 'on'));
    const rows = page.rows(tab);
    const { lists } = page.background;
    await page.store.setEnabled(once, false);
    await settleMany();
    expect(page.shown(tab)).toEqual(state('off', 'on'));
    await page.store.setEnabled(twice, false);
    await settleMany();
    expect(page.shown(tab)).toEqual(state('off', 'off'));
    await page.store.setEnabled(once, true);
    await settleMany();
    expect(page.shown(tab)).toEqual(state('on', 'off'));
    expect(page.rows(tab).every((row, i) => row === rows[i])).toBe(true);
    expect(page.background.lists).toBe(lists);
  });

  it.each(['input', 'button'])('keeps the keyboard focus on the %s of the second of two entries alike', async (control) => {
    const page = await openSettings();
    await page.show(tab);
    const focused = page.rows(tab)[2].querySelector(control);
    focused.focus();
    expect(page.document.activeElement).toBe(focused);
    await page.store.setEnabled(twice, false);
    await settleMany();
    expect(page.shown(tab)).toEqual(state('on', 'off'));
    expect(page.document.activeElement).toBe(focused);
    expect(page.rows(tab)[2].contains(focused)).toBe(true);
  });

  it("the tab's own checkbox keeps its new state and the focus", async () => {
    const page = await openSettings();
    await page.show(tab);
    const box = page.rows(tab)[1].querySelector('input');
    box.focus();
    box.click();
    await settleMany();
    expect(page.shown(tab)).toEqual(state('on', 'off'));
    expect(page.document.activeElement).toBe(box);
  });

  it('a click still being saved is not undone by another change', async () => {
    const page = await openSettings();
    await page.show(tab);
    page.background.holdToggles = [];
    const box = page.rows(tab)[0].querySelector('input');
    box.click();
    await settleMany();
    await page.store.setEnabled(twice, false);
    await settleMany();
    expect(box.checked).toBe(false);
    page.background.holdToggles[0]();
    await settleMany();
    expect(page.shown(tab)).toEqual(state('off', 'off'));
  });

  it('a list asked for before a change and arriving after it shows the change', async () => {
    const page = await openSettings();
    page.background.held = [];
    await page.show(tab);
    expect(page.background.held).toHaveLength(1);
    await page.store.setEnabled(once, false);
    await settleMany();
    page.background.held[0]();
    await settleMany();
    expect(page.shown(tab)).toEqual(state('off', 'on'));
  });

  it('a change made while another tab was shown is there when the tab is opened again', async () => {
    const page = await openSettings();
    await page.show(tab);
    await page.show('composition');
    await page.store.setEnabled(once, false);
    await settleMany();
    await page.show(tab);
    expect(page.shown(tab)).toEqual(state('off', 'on'));
  });

  it('an entry deleted right after a change stays gone, and the rest keep their state', async () => {
    const page = await openSettings();
    await page.show(tab);
    page.background.held = [];
    await page.store.setEnabled(once, false);
    await settleMany();
    page.rows(tab)[1].querySelector('button').click();
    await settleMany();
    for (const send of page.background.held) send();
    await settleMany();
    expect(page.shown(tab)).toEqual([[once, 'off']]);
  });

  it('a store emptied of its map shows every entry on', async () => {
    const page = await openSettings();
    await page.show(tab);
    await page.store.setEnabled(once, false);
    await settleMany();
    await page.clearMap();
    await settleMany();
    expect(page.shown(tab)).toEqual(state('on', 'on'));
  });
});
