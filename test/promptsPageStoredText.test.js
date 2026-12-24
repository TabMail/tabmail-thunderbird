/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The prompts page and stored AI text. A knowledge-base bullet the AI wrote holds each hidden value as its keyed id,
// with the entries of those ids kept on the bullet. The page shows each line decoded (the values, never the ids), the
// raw view included; an edit on it (a removed line, a typed one) works on the stored text, and every bullet it keeps
// keeps its entries.

import { afterEach, describe, expect, it } from 'vitest';
import { BulletDevice, BulletRelay, DeviceStore } from './support/bulletDevices.js';
import { openPage, settleMany } from './support/promptsPage.js';
import { storedTextStub } from './helpers/storedFields.js';

const CODE = { kind: 'CODE', id: 'a1b2c3d4e5', value: '482193' };
const OTHER = { kind: 'CODE', id: 'b2c3d4e5f6', value: '771234' };
/** A value no line holds yet: what the stand-in encoder hides in a typed line. */
const NEW = { kind: 'CODE', id: 'c3d4e5f6g7', value: '555123' };
const token = (e) => `[${e.kind}_${e.id}]`;

/** encodedTyped's calls, as the page made them. */
let typed = [];
/** When set, encodedTyped fails with it (the engine could not be read). */
let failure = null;
/** When set, encodedTyped gives the line back as typed (as it does signed out). */
let asTyped = false;

/** storedText.js for the page's realm: a stored text decoded from its entries, each id replaced by its value. */
function decodingStoredText() {
  const decode = (text, values) => (Array.isArray(values) ? values : []).reduce((out, e) => out.replaceAll(`[${e.kind}_${e.id}]`, e.value), text);
  // A typed line as stored: each held value becomes its id, and NEW's value becomes NEW's id (a detection).
  const encodedTyped = async (line, heldText, held) => {
    typed.push({ line, heldText, held });
    if (failure) throw failure;
    if (asTyped) return { text: line, values: [] };
    const used = [...held, NEW].filter((e) => line.includes(e.value));
    return { text: used.reduce((out, e) => out.replaceAll(e.value, token(e)), line), values: used };
  };
  return { ...storedTextStub(), decodedText: async (text, values) => decode(text, values), decodedLines: async (lines, values) => lines.map((line) => decode(line, values)), encodedTyped };
}

const opened = [];
afterEach(() => {
  typed = [];
  failure = null;
  asTyped = false;
  for (const ui of opened.splice(0)) ui.dom.window.close();
});

async function device() {
  const a = await new BulletDevice('A', new DeviceStore(), new BulletRelay(), { acquireWaitMs: 4000 }).start();
  const stubs = a.stubs.bind(a);
  a.stubs = () => ({ ...stubs(), 'agent/modules/storedText.js': decodingStoredText() });
  await a.add('kb', '', 'My code is [CODE_a1b2c3d4e5].', [CODE]);
  await a.add('kb', '', 'Card ends [CODE_b2c3d4e5f6].', [OTHER]);
  return a;
}

const bullet = async (a, text, field = 'kb') => (await a.state(field)).bullets.find((b) => b.text === text);

describe('the prompts page and stored AI text', () => {
  it('shows each knowledge-base line decoded, the raw view included', async () => {
    const a = await device();
    const ui = await openPage(a);
    opened.push(ui);
    const items = ui.items('kb', '');
    expect(items).toContain('My code is 482193.');
    expect(items).toContain('Card ends 771234.');
    expect(items.join('\n')).not.toContain('[CODE_');
    expect(ui.raw('kb')).toContain('My code is 482193.');
    expect(ui.raw('kb')).not.toContain('[CODE_');
  });

  it('shows a line decoded as soon as its missing entry arrives, though its text stays the same', async () => {
    const a = await new BulletDevice('A', new DeviceStore(), new BulletRelay(), { acquireWaitMs: 4000 }).start();
    const stubs = a.stubs.bind(a);
    a.stubs = () => ({ ...stubs(), 'agent/modules/storedText.js': decodingStoredText() });
    await a.add('kb', '', 'My code is [CODE_a1b2c3d4e5].');
    const ui = await openPage(a);
    opened.push(ui);
    expect(ui.items('kb', '')).toContain('My code is [CODE_a1b2c3d4e5].');
    const { name, n } = await bullet(a, 'My code is [CODE_a1b2c3d4e5].');

    await a.receive({
      type: 'bullet_state', v: 1, field: 'kb', sender: 'ffffffffffffffff', snap: '0000000000000001', part: 1, parts: 1,
      bullets: [['', 'My code is [CODE_a1b2c3d4e5].', name, n]], seen: { [name]: n }, values: [[name, n, [CODE]]],
    });
    await settleMany();

    expect(ui.items('kb', '')).toContain('My code is 482193.');
    expect(ui.raw('kb')).not.toContain('[CODE_');
  });

  it('removes the stored line of the line shown, and the bullets it keeps keep their entries', async () => {
    const a = await device();
    const ui = await openPage(a);
    opened.push(ui);
    await ui.remove('kb', '', 'My code is 482193.');
    expect(await bullet(a, 'My code is [CODE_a1b2c3d4e5].')).toBeUndefined();
    expect((await bullet(a, 'Card ends [CODE_b2c3d4e5f6].'))?.values).toEqual([OTHER]);
  });

  it('a typed line with no value is stored as typed, and the bullets around it keep their entries', async () => {
    const a = await device();
    const ui = await openPage(a);
    opened.push(ui);
    await ui.add('kb', '', 'I like tea.');
    expect(await bullet(a, 'I like tea.')).toBeDefined();
    expect((await bullet(a, 'My code is [CODE_a1b2c3d4e5].'))?.values).toEqual([CODE]);
    expect((await bullet(a, 'Card ends [CODE_b2c3d4e5f6].'))?.values).toEqual([OTHER]);
  });

  it('stores a typed line encoded, read against the field as stored, with its entries on its bullet', async () => {
    const a = await device();
    const ui = await openPage(a);
    opened.push(ui);
    const view = await a.prompts.readView('kb');
    await ui.add('kb', '', 'Bank code 555123, card 771234.');
    expect(typed).toEqual([{ line: 'Bank code 555123, card 771234.', heldText: view.content, held: [CODE, OTHER] }]);
    const stored = await bullet(a, 'Bank code [CODE_c3d4e5f6g7], card [CODE_b2c3d4e5f6].');
    expect(stored?.values).toEqual([OTHER, NEW]);
    expect(ui.items('kb', '')).toContain('Bank code 555123, card 771234.');
    expect(ui.lastStatus()[0]).toBe('Saved');
  });

  it('a typed line equal to a line held encoded saves nothing and says it is already there', async () => {
    const a = await device();
    const ui = await openPage(a);
    opened.push(ui);
    const before = (await a.state('kb')).bullets;
    await ui.add('kb', '', 'My code is 482193.');
    expect((await a.state('kb')).bullets).toEqual(before);
    expect(ui.items('kb', '').filter((item) => item === 'My code is 482193.')).toHaveLength(1);
    expect(ui.lastStatus()[0]).toBe('That line is already there');
  });

  it('a typed line that reads the same as a line stored plain (before encoding) saves nothing and says so', async () => {
    const a = await device();
    await a.add('kb', '', 'Old code 555123.');
    const ui = await openPage(a);
    opened.push(ui);
    const before = (await a.state('kb')).bullets;
    await ui.add('kb', '', 'Old code 555123.');
    expect((await a.state('kb')).bullets).toEqual(before);
    expect(ui.lastStatus()[0]).toBe('That line is already there');
  });

  it('stores a writing-style line as typed: that field is read back as it is stored, never decoded', async () => {
    const a = await device();
    const ui = await openPage(a);
    opened.push(ui);
    await ui.tab('composition');
    await ui.add('composition', 'general', 'Sign as code 555123.');
    expect(typed).toEqual([]);
    expect(await bullet(a, 'Sign as code 555123.', 'composition')).toBeDefined();
    expect((await a.state('composition')).bullets.some((b) => b.values !== undefined)).toBe(false);
  });

  it('compares a typed line with each line as shown, so one kept encoded is not stored again in plain form', async () => {
    const a = await device();
    const ui = await openPage(a);
    opened.push(ui);
    const before = (await a.state('kb')).bullets;
    asTyped = true;
    await ui.add('kb', '', 'My code is 482193.');
    expect((await a.state('kb')).bullets).toEqual(before);
    expect(ui.lastStatus()[0]).toBe('That line is already there');
  });

  it('stores a typed action rule encoded, with its entry on its bullet', async () => {
    const a = await device();
    const ui = await openPage(a);
    opened.push(ui);
    await ui.tab('action');
    await ui.add('action', 'delete', 'Delete mail about code 555123.');
    expect(typed).toHaveLength(1);
    expect((await bullet(a, 'Delete mail about code [CODE_c3d4e5f6g7].', 'action'))?.values).toEqual([NEW]);
  });

  it('adds a typed action rule that another section already holds', async () => {
    const a = await device();
    await a.add('action', 'delete', 'Mail from the synthetic sender.');
    const ui = await openPage(a);
    opened.push(ui);
    await ui.tab('action');
    await ui.add('action', 'archive', 'Mail from the synthetic sender.');
    const held = (await a.state('action')).bullets.filter((b) => b.text === 'Mail from the synthetic sender.');
    expect(held.map((b) => b.section).sort()).toEqual(['archive', 'delete']);
    expect(ui.lastStatus()[0]).toBe('Saved');
  });

  it('adds nothing to a section copy no longer in the text: "gone"', async () => {
    const a = await device();
    const storage = a.page(['prompts/modules/markdown.js', 'prompts/modules/storage.js']).require('prompts/modules/storage.js');
    const view = await a.prompts.readView('action');
    const before = (await a.state('action')).bullets;
    expect(await storage.addLine('action', view, { key: 'delete', copy: 5 }, 'Delete mail about code 555123.')).toBe('gone');
    expect((await a.state('action')).bullets).toEqual(before);
  });

  it('saves nothing when the line cannot be encoded, and says the save failed', async () => {
    const a = await device();
    const ui = await openPage(a);
    opened.push(ui);
    const before = (await a.state('kb')).bullets;
    failure = new Error('config unreadable');
    await ui.add('kb', '', 'Bank code 555123.');
    expect((await a.state('kb')).bullets).toEqual(before);
    expect(ui.lastStatus()).toEqual(['Failed to save: config unreadable', true]);
  });
});
