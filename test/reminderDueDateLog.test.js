/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A reminder's due date is kept as the summary model wrote it when it cannot be read: the reminder list shows the
// reminder with no due label, and its log line carries the value's length only.

import { describe, expect, it, vi } from 'vitest';

globalThis.browser = {
  storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) }, onChanged: { addListener: vi.fn() } },
  runtime: { sendMessage: vi.fn(async () => {}), onMessage: { addListener: vi.fn() } },
};

vi.mock('../agent/modules/utils.js', async (importOriginal) => ({ ...(await importOriginal()), log: vi.fn() }));

const { log } = await import('../agent/modules/utils.js');
const { formatRemindersForDisplay } = await import('../agent/modules/reminderBuilder.js');

describe('the reminder list', () => {
  it.each([
    ['not in the date format', 'quillfeather', 'Invalid date format'],
    ['in the format but not a date', 'quillfeather-03-25', 'Date parsing mismatch'],
  ])('logs no due date %s', (_name, dueDate, line) => {
    log.mockClear();
    const shown = formatRemindersForDisplay([{ content: 'Synthetic reminder', dueDate, hash: 'h1' }]);

    // Non-vacuous: the reminder is listed with no due label, and the refusal was logged.
    expect(shown).toContain('[reminder] Synthetic reminder');
    const logged = log.mock.calls.map(([message]) => String(message));
    expect(logged.some((message) => message.includes(line))).toBe(true);
    expect(logged.filter((message) => message.includes('quillfeather'))).toEqual([]);
  });
});
