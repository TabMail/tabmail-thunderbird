/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Prompt history and stored AI text. A bullet the AI wrote holds each hidden value as its keyed id, with the entries of
// those ids on the bullet; the entries leave the field with the bullet. A history entry keeps each field's entries beside
// its text, so restoring a deleted bullet brings its value back, and the history page shows both sides as a person reads
// them. An entry recorded before entries were kept restores and shows its text as written.

import { afterEach, describe, expect, it } from 'vitest';
import { BulletDevice, BulletRelay, DeviceStore } from './support/bulletDevices.js';
import { loadPage } from './support/addonPage.js';
import { storedTextStub } from './helpers/storedFields.js';

const CODE = { kind: 'CODE', id: 'a1b2c3d4e5', value: '482193' };
const NOTE = 'Door code [CODE_a1b2c3d4e5]';

const history = (d) => d.store.values.prompt_history ?? [];
const bullet = async (d, text) => (await d.state('kb')).bullets.find((item) => item.text === text);

/** A device whose knowledge base holds NOTE with its entry, recorded in a history entry, then deleted. */
async function deletedAfterRecord() {
  const a = await new BulletDevice('A', new DeviceStore(), new BulletRelay()).start();
  await a.add('kb', '', NOTE, [CODE]);
  // A reset of another field records the three texts as they stand.
  await a.reset('composition');
  const entry = history(a).at(-1);
  await a.delete('kb', '', NOTE);
  expect(await bullet(a, NOTE)).toBeUndefined();
  return { a, entry };
}

/** storedText.js for the page's realm: a stored text decoded from its entries, each id replaced by its value. */
function decodingStoredText() {
  const decode = (text, values) => (Array.isArray(values) ? values : []).reduce((out, e) => out.replaceAll(`[${e.kind}_${e.id}]`, e.value), text);
  return { ...storedTextStub(), decodedText: async (text, values) => (typeof text === 'string' ? decode(text, values) : text) };
}

const opened = [];
afterEach(() => {
  for (const page of opened.splice(0)) page.dom.window.close();
});

describe('a history restore and stored AI text', () => {
  it('brings a deleted bullet back with its value: the restored bullet holds the entry of its id', async () => {
    const { a, entry } = await deletedAfterRecord();

    await a.sync.restoreFromHistory(entry);

    expect(await bullet(a, NOTE)).toMatchObject({ values: [CODE] });
  });

  it('restores an entry recorded before entries were kept with its text as written', async () => {
    const { a, entry } = await deletedAfterRecord();
    const { values: _kept, ...older } = entry;

    await a.sync.restoreFromHistory(older);

    const restored = await bullet(a, NOTE);
    expect(restored).toBeDefined();
    expect(restored.values).toBeUndefined();
  });

  it('a bullet a person typed keeps no entries after a restore (control)', async () => {
    const a = await new BulletDevice('A', new DeviceStore(), new BulletRelay()).start();
    await a.add('kb', '', NOTE, [CODE]);
    await a.add('kb', '', 'Typed note');
    await a.reset('composition');
    const entry = history(a).at(-1);
    await a.delete('kb', '', 'Typed note');

    await a.sync.restoreFromHistory(entry);

    expect(await bullet(a, 'Typed note')).toEqual(expect.not.objectContaining({ values: expect.anything() }));
    expect(await bullet(a, NOTE)).toMatchObject({ values: [CODE] });
  });
});

describe('the prompt history page and stored AI text', () => {
  it('shows each side of a change as a person reads it: the value, never the id', async () => {
    const { a, entry } = await deletedAfterRecord();
    const page = await loadPage(a, {
      html: 'prompts/sync-history.html',
      files: ['prompts/sync-history.js'],
      stubs: { 'agent/modules/storedText.js': decodingStoredText() },
      runtime: { sendMessage: async () => ({ ok: true, entries: [entry] }) },
    });
    opened.push(page);

    const shown = page.document.getElementById('sync-history-list').textContent;
    expect(shown).toContain('Door code 482193');
    expect(shown).not.toContain('[CODE_a1b2c3d4e5]');
  });

  it('shows each change between two entries, and from the newest to the live texts, decoded on both sides', async () => {
    const OTHER = { kind: 'CODE', id: 'b2c3d4e5f6', value: '771234' };
    const recorded = (minute, kb, values) => ({
      id: `entry-${minute}`, timestamp: `2026-01-01T00:0${minute}:00.000Z`, source: 'local_edit', fields: ['kb'],
      composition: '', action: '', kb, templatesJSON: '[]', values: { kb: values },
    });
    const older = recorded(1, `- ${NOTE}`, [CODE]);
    const newer = recorded(2, `- ${NOTE}\n- Gate code [CODE_b2c3d4e5f6]`, [CODE, OTHER]);
    const live = { kb: { content: `- ${NOTE}\n- Gate code [CODE_b2c3d4e5f6]\n- Typed note`, values: [CODE, OTHER] } };
    const a = await new BulletDevice('A', new DeviceStore(), new BulletRelay()).start();
    const page = await loadPage(a, {
      html: 'prompts/sync-history.html',
      files: ['prompts/sync-history.js'],
      stubs: {
        'agent/modules/storedText.js': decodingStoredText(),
        'agent/modules/promptStore.js': {
          withPromptStore: async (body) => body({ view: async (field) => live[field] ?? { content: '', values: [] } }),
        },
      },
      runtime: { sendMessage: async () => ({ ok: true, entries: [older, newer] }) },
    });
    opened.push(page);

    const diffs = [...page.document.querySelectorAll('.sync-history-diff-line')].map((line) => line.textContent);
    // The older entry's change: the gate code added. The newer entry's change, to the live texts: the typed note added.
    expect(diffs).toContain('+ - Gate code 771234');
    expect(diffs).toContain('+ - Typed note');
    expect(diffs.filter((line) => line.includes('Door code'))).toEqual([]);
    expect(page.document.getElementById('sync-history-list').textContent).not.toMatch(/\[CODE_/);
  });

  it('restores the entry as it was recorded, its entries included, never the text it showed', async () => {
    const { a, entry } = await deletedAfterRecord();
    const sent = [];
    const page = await loadPage(a, {
      html: 'prompts/sync-history.html',
      files: ['prompts/sync-history.js'],
      stubs: { 'agent/modules/storedText.js': decodingStoredText() },
      runtime: { sendMessage: async (message) => { sent.push(message); return { ok: true, entries: [entry] }; } },
      timers: { confirm: () => true },
    });
    opened.push(page);

    page.document.querySelector('.sync-history-restore-btn').click();
    await new Promise((resolve) => setImmediate(resolve));

    const restore = sent.find((message) => message.command === 'prompt-history-restore');
    expect(restore.entry).toEqual(entry);
  });
});
