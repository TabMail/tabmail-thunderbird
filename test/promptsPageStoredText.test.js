/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The prompts page and stored AI text. A knowledge-base bullet the AI wrote holds each hidden value as its keyed id,
// with the entries of those ids kept on the bullet. The page shows each line decoded (the values, never the ids), the
// raw view included; an edit on it (a removed line, a typed one) works on the stored text, and every bullet it keeps
// keeps its entries.

import { afterEach, describe, expect, it } from 'vitest';
import { BulletDevice, BulletRelay, DeviceStore } from './support/bulletDevices.js';
import { openPage } from './support/promptsPage.js';
import { storedTextStub } from './helpers/storedFields.js';

const CODE = { kind: 'CODE', id: 'a1b2c3d4e5', value: '482193' };
const OTHER = { kind: 'CODE', id: 'b2c3d4e5f6', value: '771234' };

/** storedText.js for the page's realm: a stored text decoded from its entries, each id replaced by its value. */
function decodingStoredText() {
  const decode = (text, values) => (Array.isArray(values) ? values : []).reduce((out, e) => out.replaceAll(`[${e.kind}_${e.id}]`, e.value), text);
  return { ...storedTextStub(), decodedText: async (text, values) => decode(text, values), decodedLines: async (lines, values) => lines.map((line) => decode(line, values)) };
}

const opened = [];
afterEach(() => {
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

const bullet = async (a, text) => (await a.state('kb')).bullets.find((b) => b.text === text);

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

  it('removes the stored line of the line shown, and the bullets it keeps keep their entries', async () => {
    const a = await device();
    const ui = await openPage(a);
    opened.push(ui);
    await ui.remove('kb', '', 'My code is 482193.');
    expect(await bullet(a, 'My code is [CODE_a1b2c3d4e5].')).toBeUndefined();
    expect((await bullet(a, 'Card ends [CODE_b2c3d4e5f6].'))?.values).toEqual([OTHER]);
  });

  it('a typed line is stored as typed, and the bullets around it keep their entries', async () => {
    const a = await device();
    const ui = await openPage(a);
    opened.push(ui);
    await ui.add('kb', '', 'I like tea.');
    expect(await bullet(a, 'I like tea.')).toBeDefined();
    expect((await bullet(a, 'My code is [CODE_a1b2c3d4e5].'))?.values).toEqual([CODE]);
    expect((await bullet(a, 'Card ends [CODE_b2c3d4e5f6].'))?.values).toEqual([OTHER]);
  });
});
