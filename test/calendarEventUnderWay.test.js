/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// calendarEventUnderWay.test.js — an event that covers a requested day is listed, also when it began before the first
// one (#632), and the line of an event over several days says on which it begins and ends. Runs the tools on the real
// bridge, west and east of UTC.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { formatGregorianDay } from '../agent/modules/gregorianDate.js';
import { fakeDate, fakeDateTime, fakeEvent, loadCalendarBridge } from './helpers/calendarBridgeHarness.js';

const bridgeUrl = resolve(dirname(fileURLToPath(import.meta.url)), '../chat/experiments/tmCalendar/tmCalendar.sys.mjs');

globalThis.browser = {
  storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) } },
  runtime: { sendMessage: vi.fn(async () => undefined) },
};
vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn() }));
vi.mock('../agent/modules/config.js', () => ({ SETTINGS: { debugLogging: false } }));

const calendarRead = await import('../chat/tools/calendar_read.js');
const calendarSearch = await import('../chat/tools/calendar_search.js');

/** The day `offset` days from the first requested one, a week from now. */
function day(offset) {
  const d = new Date();
  d.setDate(d.getDate() + 7 + offset);
  const pad2 = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
const allDay = (id, first, last) => fakeEvent({ id, title: `Trip ${id}`, startDate: fakeDate(day(first)), endDate: fakeDate(day(last + 1)) });
const timed = (id, first, from, last, to) => fakeEvent({ id, title: `Trip ${id}`, startDate: fakeDateTime(day(first), from), endDate: fakeDateTime(day(last), to) });

const TOOLS = {
  calendar_read: (args) => calendarRead.run(args),
  calendar_search: (args) => calendarSearch.run({ query: 'trip', ...args }),
};
/** The rows of each day listed, as [offset of the day, row], in the order shown. */
async function rows(tool, items, range = { from_date: day(0), to_date: day(1) }) {
  browser.tmCalendar = loadCalendarBridge(bridgeUrl, { items }).api;
  const { results } = await TOOLS[tool](range);
  const out = [];
  let shown = null;
  for (const line of results.split('\n')) {
    if (line.startsWith('date: ')) shown = [-7, -6, -5, -4, -3, -2, -1, 0, 1, 2, 3].find((n) => line === `date: ${pretty(day(n))}`);
    else if (line.includes('event_id: ')) out.push([shown, line.split('\t')[0]]);
  }
  return out;
}
const pretty = (d) => formatGregorianDay(d, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });

describe.each(['America/Vancouver', 'UTC', 'Pacific/Auckland'])('in %s', (zone) => {
  beforeEach(() => { process.env.TZ = zone; calendarSearch.resetPaginationSessions(); });

  describe.each(Object.keys(TOOLS))('%s', (tool) => {
    it('lists an event that began earlier on the first requested day, once, with the days it begins and ends', async () => {
      expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(zone);
      expect(await rows(tool, [allDay('a', -5, 2)])).toEqual([[0, `All day, ${day(-5)} to ${day(2)}: Trip a`]]);
      calendarSearch.resetPaginationSessions();
      expect(await rows(tool, [timed('t', -5, 10, 2, 17)])).toEqual([[0, `${day(-5)} 10:00 (10 a.m.) - ${day(2)} 17:00 (5 p.m.): Trip t`]]);
    });

    it('and one that ends on that day', async () => {
      expect(await rows(tool, [allDay('a', -1, 0), timed('t', -1, 22, 0, 1)])).toEqual([
        [0, `All day, ${day(-1)} to ${day(0)}: Trip a`],
        [0, `${day(-1)} 22:00 (10 p.m.) - ${day(0)} 01:00 (1 a.m.): Trip t`],
      ]);
    });

    it('does not list one that was over when the day began', async () => {
      expect(await rows(tool, [allDay('a', -3, -1), allDay('b', -1, -1), timed('t', -1, 22, 0, 0), timed('u', -1, 9, -1, 10), allDay('c', 0, 0)]))
        .toEqual([[0, 'All day: Trip c']]);
    });

    it('nor one that begins after the last day', async () => {
      expect(await rows(tool, [allDay('a', 2, 4), timed('t', 2, 0, 2, 1), allDay('c', 1, 1)])).toEqual([[1, 'All day: Trip c']]);
    });

    it('an event that begins on a requested day stays there, and says when it ends if that is another day', async () => {
      expect(await rows(tool, [allDay('a', 1, 3), timed('t', 0, 20, 1, 9)])).toEqual([
        [0, `${day(0)} 20:00 (8 p.m.) - ${day(1)} 09:00 (9 a.m.): Trip t`],
        [1, `All day, ${day(1)} to ${day(3)}: Trip a`],
      ]);
    });

    it('an event of one day reads as before, also when it ends at midnight or has no length', async () => {
      expect(await rows(tool, [allDay('a', 0, 0), timed('m', 0, 20, 1, 0), timed('z', 0, 0, 0, 0)])).toEqual([
        [0, 'All day: Trip a'],
        [0, '00:00 (12 a.m.) - 00:00 (12 a.m.): Trip z'],
        [0, '20:00 (8 p.m.) - 00:00 (12 a.m.): Trip m'],
      ]);
    });

    it('all-day events lead the day, then those under way, then by the clock', async () => {
      expect((await rows(tool, [timed('late', 0, 18, 0, 19), timed('t', -2, 23, 1, 9), timed('early', 0, 8, 0, 9), allDay('a', -2, 0)])).map(([, row]) => row.split('Trip ')[1]))
        .toEqual(['a', 't', 'early', 'late']);
    });

    it('a range that starts at a time of day reaches to its end', async () => {
      expect(await rows(tool, [timed('t', 1, 9, 1, 10), timed('gone', 0, 9, 0, 10)], { from_date: `${day(0)}T14:00:00`, to_date: `${day(1)}T12:00:00` }))
        .toEqual([[1, '09:00 (9 a.m.) - 10:00 (10 a.m.): Trip t']]);
    });
  });
});

it('a day whose midnight the clocks skip does not take in the event that ended the day before', async () => {
  process.env.TZ = 'America/Havana';
  const pad2 = (n) => String(n).padStart(2, '0');
  const dayAt = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const today = new Date();
  // The next day that has no midnight: the clocks go forward at 0:00 in Havana.
  let n = 1;
  const at = (offset) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + offset);
  while (at(n).getHours() === 0) { n += 1; if (n > 400) throw new Error('Havana no longer skips a midnight'); }
  const [before, skipped, after] = [dayAt(at(n - 1)), dayAt(at(n)), dayAt(at(n + 1))];
  const holiday = (id, from, to) => fakeEvent({ id, title: `Trip ${id}`, startDate: fakeDate(from), endDate: fakeDate(to) });
  const { api } = loadCalendarBridge(bridgeUrl, { items: [holiday('old', before, skipped), holiday('new', skipped, after)] });
  // Handed over whatever the calendar's own window makes of that midnight.
  const all = await api.queryCalendarItems(`${before}T01:00:00`, `${after}T12:00:00`, []);
  browser.tmCalendar = { ...api, queryCalendarItems: async () => all };
  calendarSearch.resetPaginationSessions();
  const { results } = await calendarRead.run({ from_date: skipped, to_date: skipped });
  expect(all).toHaveLength(2);
  expect(results).toContain('All day: Trip new');
  expect(results).not.toContain('Trip old');
});
