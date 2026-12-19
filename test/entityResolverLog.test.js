/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A chat link's id is whatever text sat in its parentheses, written by the user or the answer: when it does not
// resolve, the resolver's log names the id's length, not the id.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ resolve: vi.fn() }));

vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn(), resolveUniqueMessageKey: (...args) => h.resolve(...args) }));

const { log } = await import('../agent/modules/utils.js');
const { resolveContactDetails, resolveEventDetails, resolveEmailSubject } = await import('../chat/modules/entityResolver.js');

const logged = () => log.mock.calls.map(([message]) => String(message));

beforeEach(() => {
  log.mockClear();
  globalThis.browser = {
    addressBooks: { contacts: { get: vi.fn(async () => { throw new Error('no such contact'); }) } },
    tmCalendar: { getCalendarEventDetails: vi.fn(async (id) => (id.includes('missing') ? { ok: false } : Promise.reject(new Error('no such event')))) },
    messages: { get: vi.fn(async () => null) },
  };
});

afterEach(() => {
  delete globalThis.browser;
});

describe('entity resolver logs', () => {
  it('log a contact, an event and an email that do not resolve without the text of their ids', async () => {
    h.resolve.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('lookup failed'));
    expect(await resolveContactDetails('Quill Person')).toBeNull();
    expect(await resolveEventDetails('missing quillfeather dinner')).toBeNull();
    expect(await resolveEventDetails('quillfeather lunch')).toBeNull();
    expect(await resolveEmailSubject('quill@example.com')).toBeNull();
    expect(await resolveEmailSubject('quill@example.com')).toBeNull();
    // Non-vacuous: each failure was logged.
    for (const step of ['Failed to resolve contact', 'not found or not ok', 'Failed to resolve event',
      'Failed to resolve unique_id to one live message', 'Failed to resolve email']) {
      expect(logged().some((message) => message.includes(step)), step).toBe(true);
    }
    expect(logged().filter((message) => /quill/i.test(message))).toEqual([]);
  });
});
