/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// calendarNamedZoneDates.test.js — with a `timezone` named, a date or time without an offset is on that zone's clock, as
// the tools' descriptions say (#635). It was read on the computer's. Runs the tools on the real bridge.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { fakeDate, fakeDateTime, fakeEvent, loadCalendarBridge, UTC_ZONE } from './helpers/calendarBridgeHarness.js';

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
const { momentsInZone } = await import('../chat/modules/repeatedHour.js');

/** An event of `minutes` that starts at the moment `iso`, stored in UTC. */
const at = (title, iso, minutes = 30) => {
  const stored = (ms) => { const d = new Date(ms); return fakeDateTime(d.toISOString().slice(0, 10), d.getUTCHours(), d.getUTCMinutes(), UTC_ZONE); };
  const start = Date.parse(iso);
  return fakeEvent({ id: title, title, startDate: stored(start), endDate: stored(start + minutes * 60_000) });
};
const dayOff = (title, first, next) => fakeEvent({ id: title, title, startDate: fakeDate(first), endDate: fakeDate(next) });
const load = (items) => {
  browser.tmCalendar = loadCalendarBridge(bridgeUrl, { items }).api;
  calendarSearch.resetPaginationSessions();
};
const TOOLS = {
  calendar_read: (args) => calendarRead.run(args),
  calendar_search: (args) => calendarSearch.run({ query: 'x', ...args }),
};
const listed = ({ results }) => [...results.matchAll(/: (x-[\w-]+)\t/g)].map((m) => m[1]);

// Far from today, so nothing here goes stale: a Friday in January and its neighbours, as moments on Tokyo's clock (UTC+9).
const FRIDAY = '2099-01-02';
const SATURDAY = '2099-01-03';
const week = () => [
  at('x-thu-late', '2099-01-01T14:30:00Z'), // Thursday 23:30
  at('x-fri-first', '2099-01-01T15:00:00Z'), // Friday 00:00
  at('x-fri-nine', '2099-01-02T00:00:00Z'),
  at('x-fri-last', '2099-01-02T14:30:00Z'), // Friday 23:30
  at('x-sat-first', '2099-01-02T15:00:00Z'), // Saturday 00:00
  at('x-sat-eight', '2099-01-02T23:00:00Z'),
  dayOff('x-off-thu', '2099-01-01', FRIDAY), dayOff('x-off-fri', FRIDAY, SATURDAY), dayOff('x-off-sat', SATURDAY, '2099-01-04'),
];
const ON_FRIDAY = ['x-off-fri', 'x-fri-first', 'x-fri-nine', 'x-fri-last'];
const T = { timezone: 'Asia/Tokyo' };
/** The ways to ask in `timezone`: with it named, and on a computer in it without. */
const namings = (computer, timezone) => [{ timezone }, ...(computer === timezone ? [{}] : [])];

const systemZone = process.env.TZ;
beforeEach(() => load(week()));
afterEach(() => {
  vi.useRealTimers();
  if (systemZone === undefined) delete process.env.TZ; else process.env.TZ = systemZone;
});

describe.each(['America/Los_Angeles', 'UTC', 'Asia/Tokyo', 'Pacific/Kiritimati'])('on a computer in %s', (zone) => {
  beforeEach(() => { process.env.TZ = zone; });

  it.each(Object.keys(TOOLS))('%s lists the whole Friday of the zone named and nothing else', async (tool) => {
    for (const range of [
      { from_date: FRIDAY, to_date: FRIDAY },
      { from_date: FRIDAY },
      { from_date: `${FRIDAY}T00:00:00`, to_date: `${SATURDAY}T00:00:00` },
      { from_date: `${FRIDAY}T00:00`, to_date: `${FRIDAY}T23:59` },
    ]) {
      calendarSearch.resetPaginationSessions();
      const answer = await TOOLS[tool]({ ...range, ...T });
      expect([range, listed(answer)]).toEqual([range, ON_FRIDAY]);
      expect(answer.results).toContain('date: Friday, January 2, 2099\ntimezone: Asia/Tokyo\n');
      expect(answer.results).not.toMatch(/date: (Thursday|Saturday)/);
    }
  });

  it.each(Object.keys(TOOLS))('%s lists the hours asked for on that zone\'s clock', async (tool) => {
    expect(listed(await TOOLS[tool]({ from_date: `${FRIDAY}T08:00:00`, to_date: `${FRIDAY}T10:00:00`, ...T }))).toEqual(['x-off-fri', 'x-fri-nine']);
  });

  it.each(Object.keys(TOOLS))('%s keeps to the moment of a time with its own offset', async (tool) => {
    for (const [from, to] of [['2099-01-02T00:00:00Z', '2099-01-02T01:00:00Z'], ['2099-01-01T16:00:00-08:00', '2099-01-01T17:00:00-0800']]) {
      calendarSearch.resetPaginationSessions();
      expect(listed(await TOOLS[tool]({ from_date: from, to_date: to, ...T }))).toEqual(['x-off-fri', 'x-fri-nine']);
    }
  });

  it.each(Object.keys(TOOLS))('%s answers the same dates for each zone asked for in one turn', async (tool) => {
    const range = { from_date: FRIDAY, to_date: FRIDAY };
    expect(listed(await TOOLS[tool]({ ...range, timezone: 'Asia/Tokyo' }))).toEqual(ON_FRIDAY);
    // Friday in Honolulu, UTC-10, is Friday 19:00 to Saturday 19:00 in Tokyo.
    expect(listed(await TOOLS[tool]({ ...range, timezone: 'Pacific/Honolulu' }))).toEqual(['x-off-fri', 'x-fri-last', 'x-sat-first', 'x-sat-eight']);
    expect(listed(await TOOLS[tool]({ ...range, timezone: 'Asia/Tokyo' }))).toEqual(ON_FRIDAY);
  });

  it('calendar_read with a zone and no dates lists that zone\'s today', async () => {
    vi.useFakeTimers({ now: Date.parse('2099-01-02T00:30:00Z'), toFake: ['Date'] }); // Friday 09:30 in Tokyo
    expect(listed(await calendarRead.run(T))).toEqual(ON_FRIDAY);
    vi.setSystemTime(Date.parse('2099-01-02T14:45:00Z')); // Friday 23:45
    calendarSearch.resetPaginationSessions();
    expect(listed(await calendarRead.run(T))).toEqual(ON_FRIDAY);
  });

  it('calendar_search with a zone and no dates counts its 30 days back and 365 on from today in that zone', async () => {
    vi.useFakeTimers({ now: Date.parse('2099-01-02T00:30:00Z'), toFake: ['Date'] }); // Friday 09:30 in Tokyo
    load([at('x-before', '2098-12-02T14:15:00Z'), at('x-first', '2098-12-02T15:00:00Z'), at('x-last', '2100-01-01T14:15:00Z'), at('x-after', '2100-01-01T15:00:00Z')]);
    expect(listed(await calendarSearch.run({ query: 'x', ...T }))).toEqual(['x-first', 'x-last']);
  });

  it('calendar_event_read opens the event that starts then in the zone named', async () => {
    const opened = async (args) => [...(await calendarEventRead.run(args)).results.matchAll(/title: (x-\S+)/g)].map((m) => m[1]);
    expect(await opened({ start_iso: `${FRIDAY}T09:00:00`, ...T })).toEqual(['x-fri-nine']);
    expect(await opened({ start_iso: `${SATURDAY}T08:00`, ...T })).toEqual(['x-sat-eight']);
    expect(await opened({ start_iso: '2099-01-02T00:00:00Z', ...T })).toEqual(['x-fri-nine']);
    expect((await opened({ start_iso: `${FRIDAY}T00:00:00`, ...T })).sort()).toEqual(['x-fri-first', 'x-off-fri']);
  });
});

// New York's days of 25 and 23 hours: the clocks went back on Sunday, November 3, 2019, and forward on Sunday, March 10, 2019.
// The zone is named, or is the computer's (#643).
describe.each([
  ['of the zone named', 'UTC', 'America/New_York'],
  ['of the computer', 'America/New_York', undefined],
])('with the clocks %s', (_whose, computer, timezone) => describe.each([
  ['go back', '2019-11-03', '2019-11-04', { midnight: '2019-11-03T04:00:00Z', next: '2019-11-04T05:00:00Z' }],
  ['go forward', '2019-03-10', '2019-03-11', { midnight: '2019-03-10T05:00:00Z', next: '2019-03-11T04:00:00Z' }],
])('a day on which they %s', (_change, day, nextDay, { midnight, next }) => {
  const minutesFrom = (iso, minutes) => new Date(Date.parse(iso) + minutes * 60_000).toISOString();
  const WHOLE_DAY = ['x-off-day', 'x-first', 'x-last'];
  beforeEach(() => {
    process.env.TZ = computer;
    load([
      at('x-before', minutesFrom(midnight, -45)), at('x-first', midnight), at('x-last', minutesFrom(next, -45)), at('x-after', next),
      dayOff('x-off-day', day, nextDay), dayOff('x-off-after', nextDay, nextDay.replace(/\d\d$/, (d) => String(Number(d) + 1).padStart(2, '0'))),
    ]);
  });

  it.each(Object.keys(TOOLS))('%s lists the whole day and nothing of the next, however it is asked for', async (tool) => {
    for (const range of [{ from_date: day }, { from_date: `${day}T00:00:00` }, { from_date: midnight }, { from_date: day, to_date: day }]) {
      calendarSearch.resetPaginationSessions();
      expect([range, listed(await TOOLS[tool]({ ...range, timezone }))]).toEqual([range, WHOLE_DAY]);
    }
  });

  it('calendar_read with no dates lists the whole of that today', async () => {
    vi.useFakeTimers({ now: Date.parse(minutesFrom(midnight, 600)), toFake: ['Date'] });
    expect(listed(await calendarRead.run({ timezone }))).toEqual(WHOLE_DAY);
  });

  it('from a time of day the range is 24 hours', async () => {
    // 24 hours from 01:00 end at midnight, or at 02:00 the next day.
    const answer = listed(await calendarRead.run({ from_date: `${day}T01:00:00`, timezone }));
    expect(answer).toEqual(day === '2019-11-03' ? ['x-off-day', 'x-last'] : ['x-off-day', 'x-last', 'x-off-after', 'x-after']);
  });
}));

// Santiago skips a midnight: Saturday, September 7, 2019 ended at 23:59:59 and Sunday began at 01:00.
describe.each(['America/New_York', 'UTC', 'America/Santiago', 'Asia/Tokyo'])('next to a midnight the clocks skip, on a computer in %s', (zone) => {
  const timezone = 'America/Santiago';
  const SATURDAY_THERE = ['x-off-sat', 'x-sat-first', 'x-sat-last'];
  const SUNDAY_THERE = ['x-off-sun', 'x-sun-first', 'x-sun-last'];
  beforeEach(() => {
    process.env.TZ = zone;
    load([
      at('x-fri-last', '2019-09-07T03:15:00Z'), at('x-sat-first', '2019-09-07T04:00:00Z'), at('x-sat-last', '2019-09-08T03:15:00Z'),
      at('x-sun-first', '2019-09-08T04:00:00Z'), at('x-sun-last', '2019-09-09T02:15:00Z'), at('x-mon-first', '2019-09-09T03:00:00Z'),
      dayOff('x-off-sat', '2019-09-07', '2019-09-08'), dayOff('x-off-sun', '2019-09-08', '2019-09-09'), dayOff('x-off-mon', '2019-09-09', '2019-09-10'),
    ]);
  });

  it.each(Object.keys(TOOLS))('%s lists the day before it, and the day it begins, alone', async (tool) => {
    for (const [range, events, other] of [
      [{ from_date: '2019-09-07', to_date: '2019-09-07' }, SATURDAY_THERE, 'date: Sunday'],
      [{ from_date: '2019-09-07' }, SATURDAY_THERE, 'date: Sunday'],
      [{ from_date: '2019-09-07T00:00:00', to_date: '2019-09-08T00:00:00' }, SATURDAY_THERE, 'date: Sunday'],
      [{ from_date: '2019-09-08', to_date: '2019-09-08' }, SUNDAY_THERE, 'date: Monday'],
      [{ from_date: '2019-09-08' }, SUNDAY_THERE, 'date: Monday'],
    ]) {
      for (const named of namings(zone, timezone)) {
        calendarSearch.resetPaginationSessions();
        const answer = await TOOLS[tool]({ ...range, ...named });
        expect([range, named, listed(answer), answer.results.includes(other)]).toEqual([range, named, events, false]);
      }
    }
  });

  it('calendar_read with no dates lists that today alone', async () => {
    vi.useFakeTimers({ now: Date.parse('2019-09-07T16:00:00Z'), toFake: ['Date'] });
    expect(listed(await calendarRead.run({ timezone }))).toEqual(SATURDAY_THERE);
  });

  it('calendar_read counts the day before it as one day', async () => {
    expect(await calendarRead.run({ from_date: '2019-09-07', to_date: '2019-09-07', timezone })).toMatchObject({ totalItems: 1, totalPages: 1 });
  });
});

// Havana has a midnight twice: Sunday, November 3, 2019 began at 04:00Z and read 00:00 again at 05:00Z, a day of 25 hours.
describe.each(['UTC', 'America/New_York', 'America/Havana'])('next to a midnight that comes twice, on a computer in %s', (zone) => {
  const timezone = 'America/Havana';
  const SATURDAY_THERE = ['x-off-sat', 'x-sat-first', 'x-sat-last'];
  const SUNDAY_THERE = ['x-off-sun', 'x-sun-first', 'x-sun-second', 'x-sun-last'];
  beforeEach(() => {
    process.env.TZ = zone;
    load([
      at('x-sat-first', '2019-11-02T04:00:00Z'), at('x-sat-last', '2019-11-03T03:15:00Z'), at('x-sun-first', '2019-11-03T04:00:00Z'),
      at('x-sun-second', '2019-11-03T05:00:00Z'), at('x-sun-last', '2019-11-04T04:15:00Z'), at('x-mon-first', '2019-11-04T05:00:00Z'),
      dayOff('x-off-sat', '2019-11-02', '2019-11-03'), dayOff('x-off-sun', '2019-11-03', '2019-11-04'), dayOff('x-off-mon', '2019-11-04', '2019-11-05'),
    ]);
  });

  it.each(Object.keys(TOOLS))('%s begins the day at the first of the two and ends the day before there', async (tool) => {
    for (const [range, events] of [
      [{ from_date: '2019-11-02', to_date: '2019-11-02' }, SATURDAY_THERE],
      [{ from_date: '2019-11-02' }, SATURDAY_THERE],
      [{ from_date: '2019-11-03', to_date: '2019-11-03' }, SUNDAY_THERE],
      [{ from_date: '2019-11-03' }, SUNDAY_THERE],
    ]) {
      for (const named of namings(zone, timezone)) {
        calendarSearch.resetPaginationSessions();
        expect([range, named, listed(await TOOLS[tool]({ ...range, ...named }))]).toEqual([range, named, events]);
      }
    }
  });

  it('calendar_read with no dates lists the whole of that today', async () => {
    vi.useFakeTimers({ now: Date.parse('2019-11-03T17:00:00Z'), toFake: ['Date'] });
    expect(listed(await calendarRead.run({ timezone }))).toEqual(SUNDAY_THERE);
  });

  it('a range that ends at that time ends at the second, in the day it is then', async () => {
    const answer = await calendarRead.run({ from_date: '2019-11-02T00:00:00', to_date: '2019-11-03T00:00:00', timezone });
    expect(listed(answer)).toEqual([...SATURDAY_THERE, 'x-off-sun', 'x-sun-first']);
  });
});

it('calendar_event_read opens the events of both passes of a time the clocks repeat', async () => {
  process.env.TZ = 'UTC';
  load([at('x-first', '2019-11-03T05:30:00Z', 10), at('x-second', '2019-11-03T06:30:00Z', 10), at('x-after', '2019-11-03T07:30:00Z', 10)]);
  const { results } = await calendarEventRead.run({ start_iso: '2019-11-03T01:30:00', timezone: 'America/New_York' });
  expect([...results.matchAll(/title: (x-\S+)/g)].map((m) => m[1])).toEqual(['x-first', 'x-second']);
});

describe('a zone that is no zone', () => {
  it('calendar_event_read names it, for any start, and blames no calendar', async () => {
    process.env.TZ = 'UTC';
    for (const start_iso of ['2099-01-02T00:00:00', '2099-01-02T00:00:00Z', '2099-01-02T00:00:00 (UTC+0)']) {
      expect(await calendarEventRead.run({ start_iso, timezone: 'NZDT' })).toEqual({ ok: false, error: 'Unknown time zone "NZDT". Use an IANA zone such as "Pacific/Auckland".' });
    }
  });

  it.each(Object.keys(TOOLS))('%s goes by the computer\'s clock when it is not text', async (tool) => {
    process.env.TZ = 'Asia/Tokyo';
    expect(listed(await TOOLS[tool]({ from_date: FRIDAY, to_date: FRIDAY, timezone: 5 }))).toEqual(ON_FRIDAY);
  });
});

describe('without a zone named', () => {
  it.each(Object.keys(TOOLS))('%s goes by the computer\'s clock', async (tool) => {
    process.env.TZ = 'Asia/Tokyo';
    expect(listed(await TOOLS[tool]({ from_date: FRIDAY, to_date: FRIDAY }))).toEqual(ON_FRIDAY);
    process.env.TZ = 'Pacific/Honolulu';
    calendarSearch.resetPaginationSessions();
    expect(listed(await TOOLS[tool]({ from_date: FRIDAY, to_date: FRIDAY }))).toEqual(['x-off-fri', 'x-fri-last', 'x-sat-first', 'x-sat-eight']);
  });

  it('calendar_event_read goes by the computer\'s clock', async () => {
    process.env.TZ = 'Asia/Tokyo';
    expect((await calendarEventRead.run({ start_iso: `${FRIDAY}T09:00:00` })).results).toContain('title: x-fri-nine');
    process.env.TZ = 'UTC';
    expect((await calendarEventRead.run({ start_iso: `${FRIDAY}T09:00:00` })).results).toBe('No entries matched.');
  });
});

describe('momentsInZone', () => {
  const iso = (list) => list?.map((ms) => new Date(ms).toISOString().slice(0, 16)) ?? null;

  it('reads a date as its midnight and a time as given, on that zone\'s clock', () => {
    expect(iso(momentsInZone('2019-07-01', 'America/New_York'))).toEqual(['2019-07-01T04:00']);
    for (const written of ['2019-01-01T09:15', '2019-01-01 09:15', ' 2019-01-01T09:15:00 ', '2019-01-01T09:15:00.000']) {
      expect([written, iso(momentsInZone(written, 'Asia/Kolkata'))]).toEqual([written, ['2019-01-01T03:45']]);
    }
    expect(momentsInZone('2019-01-01T23:59:59', 'Asia/Kolkata')).toEqual([Date.parse('2019-01-01T18:29:59Z')]);
  });

  it('gives both moments of a time the clocks repeat', () => {
    expect(iso(momentsInZone('2019-11-03T01:30:00', 'America/New_York'))).toEqual(['2019-11-03T05:30', '2019-11-03T06:30']);
  });

  it('reads a midnight the clocks skip as the first moment of that day', () => {
    // Beirut went from 23:59:59 to 01:00 on March 31, 2019.
    expect(iso(momentsInZone('2019-03-31', 'Asia/Beirut'))).toEqual(['2019-03-30T22:00']);
    expect(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Beirut', dateStyle: 'short', timeStyle: 'short' }).format(Date.parse('2019-03-30T22:00:00Z'))).toBe('31/03/2019, 01:00');
  });

  it('leaves everything else to the caller', () => {
    for (const [input, timezone] of [['2019-01-01', ''], ['2019-01-01', undefined], ['2019-01-01T09:00:00Z', 'Asia/Tokyo'], ['2019-01-01T09:00:00+02:00', 'Asia/Tokyo'],
      ['2019-01-01T09:00:00-0500', 'Asia/Tokyo'], ['2019-13-01', 'Asia/Tokyo'], ['Friday', 'Asia/Tokyo'], ['', 'Asia/Tokyo'], [undefined, 'Asia/Tokyo'], [Date.parse('2019-01-01T00:00:00Z'), 'Asia/Tokyo']]) {
      expect([input, timezone, momentsInZone(input, timezone)]).toEqual([input, timezone, null]);
    }
  });

  it('a day\'s end takes in the second pass of its last hour', async () => {
    // Beirut went back at the end of October 26, 2019, from 24:00 to 23:00: 23:30 comes twice, at 20:30Z and 21:30Z.
    expect(iso(momentsInZone('2019-10-26T23:30', 'Asia/Beirut'))).toEqual(['2019-10-26T20:30', '2019-10-26T21:30']);
    process.env.TZ = 'UTC';
    load([at('x-first', '2019-10-26T20:30:00Z', 10), at('x-second', '2019-10-26T21:30:00Z', 10), at('x-next', '2019-10-26T22:00:00Z', 10)]);
    expect(listed(await calendarRead.run({ from_date: '2019-10-26', to_date: '2019-10-26', timezone: 'Asia/Beirut' }))).toEqual(['x-first', 'x-second']);
  });

  it('hours asked for at a time the clocks repeat go from its first pass to its last', async () => {
    process.env.TZ = 'UTC';
    load([at('x-before', '2019-11-03T05:00:00Z', 10), at('x-first', '2019-11-03T05:40:00Z', 10), at('x-second', '2019-11-03T06:40:00Z', 10)]);
    expect(listed(await calendarRead.run({ from_date: '2019-11-03T01:30:00', to_date: '2019-11-03T02:00:00', timezone: 'America/New_York' }))).toEqual(['x-first', 'x-second']);
    // An end that comes twice is its second pass.
    calendarSearch.resetPaginationSessions();
    expect(listed(await calendarRead.run({ from_date: '2019-11-03T01:30:00', to_date: '2019-11-03T01:50:00', timezone: 'America/New_York' }))).toEqual(['x-first', 'x-second']);
  });
});
