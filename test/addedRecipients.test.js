/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// addedRecipients.test.js: who a draft names as added by the assistant. The cases are shared with the iPhone app, the
// same bytes in both.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

// The add-on's settings, with their own values, listen for a changed one when they load.
vi.hoisted(() => { globalThis.browser = { storage: { onChanged: { addListener() {} } } }; });
import { addedLine, findAddedRecipients, showsItsAddress, stillHeld } from '../agent/modules/addedRecipients.js';

const bytes = readFileSync(new URL('./added-recipients-cases.json', import.meta.url));
const { cases, lines } = JSON.parse(bytes);

/** A case's recipient as the app reads it: its address, or the entry as it stands when it names none. */
const address = (entry) => /<([^<>]+)>$/.exec(entry)?.[1] ?? entry;
const read = (recipients) => recipients && Object.fromEntries(Object.entries(recipients).map(([field, entries]) => [field, entries.map(address)]));

describe('the shared cases', () => {
  it('are the iPhone app\'s file, byte for byte', () => {
    expect(createHash('sha256').update(bytes).digest('hex')).toBe('b462f29c8cb92dce03adeab3e6845b64a3e0bc6e1c6722aed1bb8de95defb9b5');
    expect(cases).toHaveLength(46);
  });

  it.each(cases)('$name', async ({ before, now, words, contacts, named, shownInFull }) => {
    const found = await findAddedRecipients(read(now), read(before), words, async () => contacts);
    const byField = { to: [], cc: [], bcc: [] };
    for (const entry of found.named) byField[entry.field].push(entry.address);
    expect(byField).toEqual(named);
    expect(found.shownInFull).toBe(shownInFull);
  });

  it.each(lines)('the line $line', ({ field, addresses, line, all }) => {
    expect(addedLine(field, addresses)).toBe(line);
    expect(addedLine(field, addresses, true)).toBe(all ?? line);
  });
});

describe('contacts', () => {
  const now = { to: ['ann@example.com'], cc: ['kim@example.com'], bcc: [] };
  const before = { to: ['ann@example.com'], cc: [], bcc: [] };

  it('are not read when nobody was added, or when the words hold every added address', async () => {
    const contacts = vi.fn(async () => []);
    await findAddedRecipients(before, before, ['make it shorter'], contacts);
    await findAddedRecipients(now, before, ['cc kim@example.com'], contacts);
    expect(contacts).not.toHaveBeenCalled();
    await findAddedRecipients(now, before, ['cc Kim'], contacts);
    expect(contacts).toHaveBeenCalledTimes(1);
  });
});

describe('a named recipient', () => {
  it('is named only while its field holds it', () => {
    const named = [{ field: 'cc', address: 'Records@example.net' }, { field: 'to', address: 'kim@example.com' }];
    expect(stillHeld(named, { to: ['kim@example.com'], cc: ['records@example.net'], bcc: [] })).toEqual(named);
    expect(stillHeld(named, { to: [], cc: ['records@example.net'], bcc: ['kim@example.com'] })).toEqual([named[0]]);
  });
});
