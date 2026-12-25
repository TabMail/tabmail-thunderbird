/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// calendarAllDayInHours.test.js — an all-day event is found by any part of a day it covers (#634): a range of hours, or
// its start as the tools print it. The calendar compares its date as midnight UTC, which is another moment than the
// day's own midnight everywhere but on UTC. Runs the tools on the real bridge.

import { describe, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { CAL_ERRORS, FLOATING_ZONE, fakeDate, fakeDateTime, fakeEvent, fakeRecurrenceInfo, fixedZone, loadCalendarBridge, recurrenceItem } from './helpers/calendarBridgeHarness.js';

const bridgeUrl = resolve(dirname(fileURLToPath(import.meta.url)), '../chat/experiments/tmCalendar/tmCalendar.sys.mjs');

globalThis.browser = {
  storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) } },
  runtime: { sendMessage: vi.fn(async () => undefined) },
};
vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn() }));
vi.mock('../agent/modules/config.js', () => ({ SETTINGS: { debugLogging: false } }));

const calendarRead = await import('../chat/tools/calendar_read.js');
const calendarSearch = await import('../chat/tools/calendar_search.js');
const calendarEventRead = await import('../chat/tools/calendar_event_read.js');

const pad2 = (n) => String(n).padStart(2, '0');
const keyOf = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
/** The day `offset` days after the one that begins at `day` on the computer's clock. */
const shifted = (day, offset) => keyOf(new Date(day.getFullYear(), day.getMonth(), day.getDate() + offset, 12));
const allDay = (id, first, last, day) => fakeEvent({ id, title: `Trip ${id}`, startDate: fakeDate(shifted(day, first)), endDate: fakeDate(shifted(day, last + 1)) });
const timed = (id, day, from, to) => fakeEvent({ id, title: `Trip ${id}`, startDate: fakeDateTime(shifted(day, 0), from), endDate: fakeDateTime(shifted(day, 0), to) });
/** An all-day event whose end is its start, as older versions and other programs wrote it: a day, not nothing. */
const noLength = (id, offset, day) => fakeEvent({ id, title: `Trip ${id}`, startDate: fakeDate(shifted(day, offset)), endDate: fakeDate(shifted(day, offset)) });
/** An all-day event whose date is kept in a zone `hours` from UTC. */
const zoned = (id, offset, day, hours) => {
  const zone = fixedZone(`Etc/${hours}`, hours * 60);
  return fakeEvent({ id, title: `Trip ${id}`, startDate: fakeDate(shifted(day, offset), zone), endDate: fakeDate(shifted(day, offset + 1), zone) });
};
/** An all-day event every seventh day, the third time on the day `offset`. */
const weekly = (id, offset, day) => {
  const series = allDay(id, offset - 14, offset - 14, day);
  series.recurrenceInfo = fakeRecurrenceInfo([recurrenceItem('RRULE', 'FREQ=WEEKLY')]);
  series.recurrenceInfo.item = series;
  return series;
};
const load = (items, calendarProperties = {}) => {
  browser.tmCalendar = loadCalendarBridge(bridgeUrl, { items, calendarProperties }).api;
  calendarSearch.resetPaginationSessions();
};

const TOOLS = {
  calendar_read: (args) => calendarRead.run(args),
  calendar_search: (args) => calendarSearch.run({ query: 'trip', ...args }),
};
/** The titles listed for the hours `from` to `to` of `day`. */
async function titles(tool, items, day, from, to) {
  load(items);
  const at = (hour) => (hour === 24 ? `${shifted(day, 1)}T00:00:00` : `${shifted(day, 0)}T${pad2(hour)}:00:00`);
  const { results } = await TOOLS[tool]({ from_date: at(from), to_date: at(to) });
  return [...results.matchAll(/: Trip (\S+)/g)].map((m) => m[1]);
}

/** The next days whose noon has another UTC offset than the noon before, or none in a zone without clock changes. */
function clockChanges() {
  const now = new Date();
  const noon = (n) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + n, 12);
  return Array.from({ length: 366 }, (_, i) => i + 1).filter((n) => noon(n).getTimezoneOffset() !== noon(n - 1).getTimezoneOffset()).map(noon);
}
const ordinary = () => { const now = new Date(); return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 7, 12); };

describe.each(['America/Los_Angeles', 'America/New_York', 'UTC', 'Europe/Paris', 'Pacific/Auckland', 'Pacific/Kiritimati', 'Pacific/Pago_Pago'])('in %s', (zone) => {
  it.each(Object.keys(TOOLS))('%s lists a day off for any hours of it, and no other day\'s, on days the clocks change too', async (tool) => {
    process.env.TZ = zone;
    const changes = clockChanges();
    if (['America/Los_Angeles', 'America/New_York', 'Europe/Paris', 'Pacific/Auckland'].includes(zone)) expect(changes.length).toBeGreaterThan(0);
    for (const day of [ordinary(), ...changes]) {
      const items = [allDay('off', 0, 0, day), allDay('trip', -2, 3, day), allDay('before', -1, -1, day), allDay('after', 1, 1, day)];
      for (const [from, to] of [[0, 1], [4, 6], [8, 10], [9, 12], [12, 13], [17, 23], [23, 24], [0, 24]]) {
        expect([keyOf(day), from, to, (await titles(tool, items, day, from, to)).sort()]).toEqual([keyOf(day), from, to, ['off', 'trip']]);
      }
    }
  });

  it.each(Object.keys(TOOLS))('%s does so for one without a length, one with its own zone and a repeating one', async (tool) => {
    process.env.TZ = zone;
    const day = ordinary();
    const items = [];
    for (const [suffix, offset] of [['', 0], ['-before', -1], ['-after', 1]]) {
      items.push(noLength(`point${suffix}`, offset, day), zoned(`east${suffix}`, offset, day, 14), zoned(`west${suffix}`, offset, day, -11), weekly(`weekly${suffix}`, offset, day));
    }
    for (const [from, to] of [[0, 1], [8, 10], [17, 23], [23, 24], [0, 24]]) {
      expect([from, to, (await titles(tool, items, day, from, to)).sort()]).toEqual([from, to, ['east', 'point', 'weekly', 'west']]);
    }
  });

  it.each(Object.keys(TOOLS))('%s keeps to the hours asked for with an event that has a time', async (tool) => {
    process.env.TZ = zone;
    const day = ordinary();
    const items = [timed('ends', day, 8, 9), timed('over', day, 7, 8), timed('into', day, 8, 10), timed('moment', day, 9, 9), timed('gone', day, 7, 7), timed('in', day, 10, 11),
      timed('beyond', day, 11, 13), timed('whole', day, 6, 14), timed('next', day, 12, 13), timed('last', day, 12, 12)];
    expect((await titles(tool, items, day, 9, 12)).sort()).toEqual(['beyond', 'in', 'into', 'moment', 'whole']);
  });

  it.each(Object.keys(TOOLS))('%s goes by the time it shows for an event without a zone', async (tool) => {
    process.env.TZ = zone;
    const day = ordinary();
    const items = [2, 7, 10, 13, 20].map((h) => fakeEvent({
      id: `at-${h}`, title: `Trip at-${h}`, startDate: fakeDateTime(shifted(day, 0), h, 0, FLOATING_ZONE), endDate: fakeDateTime(shifted(day, 0), h + 1, 0, FLOATING_ZONE),
    }));
    expect(await titles(tool, items, day, 9, 12)).toEqual(['at-10']);
    load(items);
    expect((await calendarEventRead.run({ start_iso: `${shifted(day, 0)}T10:00:00` })).results).toMatch(/title: Trip at-10\nstart_iso: \S+T10:00:00\n/);
  });

  it.each(Object.keys(TOOLS))('%s places a day off by the zone asked in', async (tool) => {
    process.env.TZ = zone;
    const day = ordinary();
    load([allDay('off', 0, 0, day), allDay('before', -1, -1, day), allDay('after', 1, 1, day)]);
    // 8:00 to 9:00 on that date in Auckland, UTC+13 or UTC+12, given as moments.
    const evening = Date.parse(`${shifted(day, -1)}T20:00:00Z`);
    const { results } = await TOOLS[tool]({ from_date: new Date(evening).toISOString(), to_date: new Date(evening + 3_600_000).toISOString(), timezone: 'Pacific/Auckland' });
    expect([...results.matchAll(/: Trip (\S+)/g)].map((m) => m[1])).toEqual(['off']);
  });

  it('calendar_event_read does not open an event that is only under way at the start asked for', async () => {
    process.env.TZ = zone;
    const day = ordinary();
    load([timed('whole', day, 6, 14)]);
    expect((await calendarEventRead.run({ start_iso: `${shifted(day, 0)}T09:00:00` })).results).toBe('No entries matched.');
  });

  it('calendar_event_read opens a day off by its start as the tools print it', async () => {
    process.env.TZ = zone;
    const day = ordinary();
    load([allDay('off', 0, 0, day), allDay('before', -1, -1, day), allDay('after', 1, 1, day)]);
    const { results } = await calendarEventRead.run({ start_iso: `${shifted(day, 0)}T00:00:00` });
    expect([...results.matchAll(/title: (Trip \w+)/g)].map((m) => m[1])).toEqual(['Trip off']);
  });

  const around = (day) => ({
    'an event earlier that day': timed('a', day, 6, 7), 'an event later that day': timed('b', day, 20, 21),
    'the day before off': allDay('c', -1, -1, day), 'the day after off': allDay('d', 1, 1, day),
  });

  it.each(Object.keys(around(ordinary())))('a calendar that was read and has only %s is not named', async (what) => {
    process.env.TZ = zone;
    const day = ordinary();
    load([around(day)[what]]);
    const range = { from_date: `${shifted(day, 0)}T09:00:00`, to_date: `${shifted(day, 0)}T12:00:00` };
    expect((await TOOLS.calendar_read(range)).results).toBe('');
    expect((await TOOLS.calendar_search(range)).results).toBe('');
    expect((await calendarEventRead.run({ start_iso: range.from_date })).results).toBe('No entries matched.');
  });

  // The calendar answers with its saved copy then. What it has near the hours asked for says nothing about them (#466).
  describe.each([
    ['its download failed', { currentStatus: CAL_ERRORS.READ_FAILED }],
    ['Thunderbird switched it off after a refused download', { disabled: 'true', 'auto-enabled': 'true' }],
  ])('a calendar is named as not read when %s', (_why, properties) => {
    it.each(Object.keys(around(ordinary())))('and its saved copy has only %s', async (what) => {
      process.env.TZ = zone;
      const day = ordinary();
      load([around(day)[what]], properties);
      const range = { from_date: `${shifted(day, 0)}T09:00:00`, to_date: `${shifted(day, 0)}T12:00:00` };
      for (const { results } of [await TOOLS.calendar_read(range), await TOOLS.calendar_search(range), await calendarEventRead.run({ start_iso: range.from_date })]) {
        expect(results).toMatch(/^No [\s\S]* in the calendars that could be read\.\n\nThese calendars could not be read[^"]*"Personal"\./);
      }
    });

    it('but not when its saved copy has a day off then', async () => {
      process.env.TZ = zone;
      const day = ordinary();
      load([allDay('off', 0, 0, day)], properties);
      const { results } = await TOOLS.calendar_read({ from_date: `${shifted(day, 0)}T09:00:00`, to_date: `${shifted(day, 0)}T12:00:00` });
      expect(results).toContain('Trip off');
      expect(results).not.toContain('could not be read');
    });
  });
});
