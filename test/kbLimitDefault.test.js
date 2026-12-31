/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// kbLimitDefault.test.js — the prompts page shows the knowledge base limits that an update sends. The shipped page, its
// storage module and the real knowledge base update run on a simulated device (promptsPage.js) with the add-on's own
// default limits. The backend is a stand-in that keeps what it was asked; so are the chat store, the stored texts and
// the page's other tabs.

import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { BulletDevice, BulletRelay, DeviceStore } from './support/bulletDevices.js';
import { openPage, settleMany } from './support/promptsPage.js';
import { kbAnswer, plain, storedTextStub } from './helpers/storedFields.js';

// config.js registers a storage listener at import time.
vi.hoisted(() => {
  globalThis.browser = { storage: { onChanged: { addListener: () => {} } } };
});
const { SETTINGS } = await import('../agent/modules/config.js');

const KEY = 'user_prompts:kb_config';
const KNOWLEDGE = 'agent/modules/knowledgebase.js';
const DEFAULTS = { reminder_retention_days: 14, max_bullets: 200 };
/** A chat long enough for an update after it. */
const CHAT = [1, 2, 3].flatMap((i) => [{ _id: `u${i}`, role: 'user', content: `Question ${i}` }, { _id: `a${i}`, role: 'assistant', content: `Answer ${i}` }]);
const SLIDERS = { reminder_retention_days: 'kb-reminder-retention', max_bullets: 'kb-max-bullets' };

/** A device with `stored` in its storage and one knowledge base entry, and its prompts page. */
async function openWith(stored) {
  const asked = [];
  const device = await new BulletDevice('A', new DeviceStore(stored), new BulletRelay(), {
    files: ['agent/modules/patchApplier.js', KNOWLEDGE, 'agent/modules/gregorianDate.js'],
    settings: { knowledgeBase: SETTINGS.knowledgeBase },
    stubs: {
      'agent/modules/utils.js': { log: () => {}, normalizeUnicode: (text) => text, saveChatLog: () => {} },
      'agent/modules/llm.js': {
        sendChat: async ([request]) => {
          asked.push({ reminder_retention_days: request.reminder_retention_days, max_bullets: request.max_bullets });
          return kbAnswer(plain(request.current_user_kb_md));
        },
      },
      'chat/modules/helpers.js': { formatTimestampForAgent: () => 'now', renderToPlainText: async (text) => text },
      'chat/modules/persistentChatStore.js': {
        getTurnsAfterCursor: (turns) => turns, advanceCursor: () => {}, saveMeta: () => {}, indexTurnToFTS: async () => {}, sendableTurn: () => true,
      },
      'agent/modules/kbReminderGenerator.js': { generateKBReminders: async () => {} },
      'agent/modules/storedText.js': storedTextStub(),
    },
  }).start();
  await device.add('kb', '', 'Fact one.');
  const knowledge = device.realm.require(KNOWLEDGE);
  const ui = await openPage(device, { commands: { 'kb-compress': () => knowledge.kbCompress() } });
  return {
    ui,
    saved: () => device.store.values[KEY],
    /** What the page shows for both limits: each slider's place and the number beside it. */
    shown: () => Object.fromEntries(Object.entries(SLIDERS).map(([name, id]) => {
      const [slider, number] = [id, `${id}-val`].map((one) => ui.document.getElementById(one));
      expect(number.textContent, `the number beside ${id}`).toBe(slider.value);
      return [name, Number(slider.value)];
    })),
    /** Moves one slider as a person does, and waits for the page to save it. */
    move: async (name, value) => {
      const slider = ui.document.getElementById(SLIDERS[name]);
      slider.value = String(value);
      slider.dispatchEvent(new ui.dom.window.Event('input'));
      slider.dispatchEvent(new ui.dom.window.Event('change'));
      await settleMany();
    },
    /** What each kind of update asks the backend for: a Compress, and the one after a chat. */
    updates: async () => {
      asked.length = 0;
      await ui.click('#compress-kb');
      await knowledge.periodicKbUpdate(CHAT, {});
      expect(asked).toHaveLength(2);
      expect(asked[1]).toEqual(asked[0]);
      return asked[0];
    },
  };
}

describe('the knowledge base limits on the prompts page', () => {
  it('with nothing saved, the page shows what an update sends', async () => {
    const page = await openWith({});
    expect(page.shown()).toEqual(DEFAULTS);
    expect(page.ui.document.getElementById('kb-entry-count').textContent).toMatch(/^\(\d+\/200\)$/);
    expect(await page.updates()).toEqual(DEFAULTS);
    expect(page.saved(), 'opening the page saves nothing').toBeUndefined();
  });

  it('moving only the reminder slider keeps the entry limit an update sent before', async () => {
    const page = await openWith({});
    const before = await page.updates();
    await page.move('reminder_retention_days', 30);
    expect(page.saved()).toEqual({ ...before, reminder_retention_days: 30 });
    expect(await page.updates()).toEqual({ ...before, reminder_retention_days: 30 });
  });

  it('moving only the entry slider keeps the reminder days an update sent before', async () => {
    const page = await openWith({});
    const before = await page.updates();
    await page.move('max_bullets', 300);
    expect(page.saved()).toEqual({ ...before, max_bullets: 300 });
    expect(await page.updates()).toEqual({ ...before, max_bullets: 300 });
  });

  it('a saved limit of 100 stays, on the page and in an update', async () => {
    const stored = { reminder_retention_days: 7, max_bullets: 100 };
    const page = await openWith({ [KEY]: stored });
    expect(page.shown()).toEqual(stored);
    expect(await page.updates()).toEqual(stored);
    expect(page.saved()).toEqual(stored);
  });

  it('the page as shipped, before its script ran, already shows the same numbers', () => {
    const { document } = new JSDOM(readFileSync(new URL('../prompts/prompts.html', import.meta.url), 'utf8')).window;
    for (const [name, id] of Object.entries(SLIDERS)) {
      expect(document.getElementById(id).getAttribute('value')).toBe(String(DEFAULTS[name]));
      expect(document.getElementById(`${id}-val`).textContent).toBe(String(DEFAULTS[name]));
    }
  });
});
