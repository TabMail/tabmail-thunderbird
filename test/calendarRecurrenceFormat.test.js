/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// calendarRecurrenceFormat.test.js: the calendar tools read a recurring event's
// rule in the same fields the create and edit tools write, so the model can
// pass back exactly what it read. Pinned here, through the real bridge:
//   - the read side shows those fields, with `until` as the last day the stored
//     bound admits, computed the way Thunderbird expands it (never the UTC date
//     of the UNTIL instant), for an event in the user's zone, in another zone,
//     floating, and all-day;
//   - a new series given what was read admits the same occurrences, and a written
//     last day's occurrence stays in the series;
//   - the rule is read from where Thunderbird stores it, never an in-memory echo;
//   - a series with more than one rule shows the others;
//   - an edit keeps the rule, also with the argument shapes Thunderbird delivers
//     (omitted fields null);
//   - a last day after a daylight saving change keeps its frame;
//   - a rule the create tool cannot write is refused before the confirmation card.

// West of UTC, so a UTC UNTIL instant names the NEXT day in UTC digits.
process.env.TZ = 'America/Vancouver';

import { describe, it, expect, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const bridgeUrl = resolve(__dirname, '../chat/experiments/tmCalendar/tmCalendar.sys.mjs');

vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn() }));
vi.mock('../chat/modules/chatConfig.js', () => ({ CHAT_SETTINGS: {} }));

const {
  loadCalendarBridge, fakeCalDateTime, fakeDate, fakeDateTime, fakeEvent, fakeRecurrenceInfo, recurrenceItem,
  recurrenceDate, seriesOccurrences, fixedZone, FLOATING_ZONE, UTC_ZONE, LOCAL_ZONE, readOnlySeries,
} = await import('./helpers/calendarBridgeHarness.js');
const {
  recurrenceArgError, formatRecurrenceLine, recurrenceMark, recurrenceInWords, OTHER_PARTS_NOTE,
} = await import('../chat/modules/recurrence.js');

// A far-future series start: 2099 is the dated-test exception (never goes stale).
const START_DAY = '2099-10-01';
const LAST_DAY = '2099-10-31';
const pad2 = (n) => String(n).padStart(2, '0');

// The UTC instant of a local wall-clock time, as an RRULE UNTIL value.
function utcUntil(day, hour, minute = 0, second = 0) {
  const [y, m, d] = day.split('-').map(Number);
  const u = new Date(y, m - 1, d, hour, minute, second);
  return `${u.getUTCFullYear()}${pad2(u.getUTCMonth() + 1)}${pad2(u.getUTCDate())}T${pad2(u.getUTCHours())}${pad2(u.getUTCMinutes())}${pad2(u.getUTCSeconds())}Z`;
}

function series(rrule, { allDay = false, extraItems = [], startDate = null, exceptions = [] } = {}) {
  const start = startDate || (allDay ? fakeDate(START_DAY) : fakeDateTime(START_DAY, 17));
  const endDate = start.isDate ? fakeDate('2099-10-02') : fakeCalDateTime({ ...start, hour: start.hour + 1 });
  const ev = fakeEvent({ id: 'ser', title: 'Sync', startDate: start, endDate });
  ev.recurrenceInfo = fakeRecurrenceInfo([recurrenceItem('RRULE', rrule), ...extraItems], { exceptions });
  ev.recurrenceInfo.item = ev;
  return ev;
}

// East of UTC, so a bound's day differs from the user's (Vancouver) zone.
const EAST = fixedZone('Test/East+0900', 9 * 60);
// West of the user's zone, so a DATE's day starts after it does for the user.
const WEST = fixedZone('Test/West-1000', -10 * 60);
const CAL_UTILS = 'resource:///modules/calendar/calUtils.sys.mjs';
const DAY_MS = 86400 * 1000;
const dayString = (ms) => { const u = new Date(ms); return `${u.getUTCFullYear()}-${pad2(u.getUTCMonth() + 1)}-${pad2(u.getUTCDate())}`; };

// The kinds of start a series can have: each is expanded in its own frame.
const START_KINDS = {
  "timed in the user's zone": () => fakeDateTime(START_DAY, 17),
  'timed in another zone, east of UTC': () => fakeDateTime(START_DAY, 17, 0, EAST),
  'floating': () => fakeDateTime(START_DAY, 17, 0, FLOATING_ZONE),
  'all-day': () => fakeDate(START_DAY),
};
// The value type a written UNTIL must have for each kind of start (RFC 5545
// 3.3.10: UNTIL has DTSTART's value type): a DATE for an all-day start, a local
// DATE-TIME for a floating one, and a UTC DATE-TIME for a start in a zone.
const UNTIL_SHAPE = {
  "timed in the user's zone": /^\d{8}T\d{6}Z$/,
  'timed in another zone, east of UTC': /^\d{8}T\d{6}Z$/,
  'floating': /^\d{8}T\d{6}$/,
  'all-day': /^\d{8}$/,
};

// The last day whose occurrence a DAILY series from `start` admits under
// `until`, the way Thunderbird (ical.js) expands it: the series ends at the
// first occurrence that compares after UNTIL (inclusive bound); a `Z` value is
// that instant and a DATE or floating value its digits at offset 0; each
// occurrence is the start's wall-clock time on its day in the start's zone (an
// all-day occurrence is its DATE, at offset 0). Independent of the bridge.
function lastDayAdmitted(start, until) {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?$/.exec(until);
  expect(m).not.toBeNull();
  const bound = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
  let last = null;
  for (let i = 0; i < 400; i++) {
    const day = new Date(Date.UTC(start.year, start.month, start.day) + i * DAY_MS);
    const occurrence = fakeCalDateTime({ ...start, year: day.getUTCFullYear(), month: day.getUTCMonth(), day: day.getUTCDate() });
    if (occurrence.nativeTime / 1000 > bound) break;
    last = day.getTime();
  }
  return last === null ? null : dayString(last);
}

const untilOf = (rule) => (/UNTIL=([0-9TZ]+)/.exec(rule) || [])[1];

async function readFields(api) {
  const details = await api.getCalendarEventDetails('ser', 'cal1');
  expect(details.ok).toBe(true);
  return details.recurrence;
}

// A new series with the rule `fields` name, as the create tool makes it: at 17:00
// or all-day, in the user's zone or in EAST.
async function newSeries(fields, { allDay = false, zone = null } = {}) {
  const loaded = loadCalendarBridge(bridgeUrl, { items: [] });
  const { cal } = loaded.ctx.ChromeUtils.importESModule(CAL_UTILS);
  cal.timezoneService.getTimezone = (tzid) => (tzid === EAST.tzid ? EAST : null);
  const [start_iso, end_iso] = allDay ? [START_DAY, '2099-10-02'] : [`${START_DAY}T17:00:00`, `${START_DAY}T18:00:00`];
  const res = await loaded.api.createCalendarEvent({ calendar_id: 'cal1', title: 'Sync', start_iso, end_iso, all_day: allDay, ...(zone ? { timezone: zone.tzid } : {}), recurrence: fields });
  expect(res, res.error).toMatchObject({ ok: true });
  const [item] = loaded.calendar.items;
  const read = await loaded.api.getCalendarEventDetails(item.id, 'cal1');
  return { item, rule: ruleValues(item)[0], read: read.recurrence };
}

function savedItem(calendar) {
  return calendar.items.find((it) => it.id === 'ser');
}

function ruleValues(item) {
  return (item.recurrenceInfo?.getRecurrenceItems() || [])
    .filter((r) => r.icalProperty.propertyName === 'RRULE')
    .map((r) => r.icalProperty.value);
}

describe('read: the rule in the edit tool\'s own fields', () => {
  it('a UTC UNTIL instant is read as the last day in the event\'s zone, not its UTC date', async () => {
    // 23:00 local on the last day is already the next day in UTC.
    const until = utcUntil(LAST_DAY, 23);
    expect(until.startsWith('20991101')).toBe(true);
    const { api } = loadCalendarBridge(bridgeUrl, { items: [series(`FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=${until}`)] });
    expect(await readFields(api)).toEqual({ freq: 'WEEKLY', until: LAST_DAY, byDay: ['MO', 'WE'] });
  });

  it('every writable field is shown, and the rule in recurrenceInfo is found when the property is empty', async () => {
    const { api } = loadCalendarBridge(bridgeUrl, {
      items: [series('FREQ=YEARLY;INTERVAL=1;WKST=MO;COUNT=5;BYMONTH=3,9;BYMONTHDAY=1,-1')],
    });
    expect(await readFields(api)).toEqual({ freq: 'YEARLY', count: 5, byMonthDay: [1, -1], byMonth: [3, 9] });
  });

  it('a non-default interval and week start are shown', async () => {
    const { api } = loadCalendarBridge(bridgeUrl, { items: [series('FREQ=WEEKLY;INTERVAL=2;WKST=SU;BYDAY=TU')] });
    expect(await readFields(api)).toEqual({ freq: 'WEEKLY', interval: 2, byDay: ['TU'], wkst: 'SU' });
  });

  // Thunderbird 140 to 158 expand BYDAY=TU;BYSETPOS=2 differently from
  // BYDAY=2TU when the series start is not itself an occurrence, so no
  // BYSETPOS is folded into an ordinal byDay: it stays in `other`, and
  // restating it is refused.
  it('BYSETPOS is shown as `other`, never folded into an ordinal byDay', async () => {
    for (const [rule, fields] of [
      ['FREQ=MONTHLY;BYDAY=TU;BYSETPOS=2', { freq: 'MONTHLY', byDay: ['TU'], other: 'BYSETPOS=2' }],
      ['FREQ=MONTHLY;BYDAY=FR;BYSETPOS=-1', { freq: 'MONTHLY', byDay: ['FR'], other: 'BYSETPOS=-1' }],
      ['FREQ=YEARLY;BYMONTH=3;BYDAY=TU;BYSETPOS=2', { freq: 'YEARLY', byDay: ['TU'], byMonth: [3], other: 'BYSETPOS=2' }],
      ['FREQ=YEARLY;BYDAY=MO;BYSETPOS=-20', { freq: 'YEARLY', byDay: ['MO'], other: 'BYSETPOS=-20' }],
      ['FREQ=DAILY;BYDAY=TU;BYSETPOS=1', { freq: 'DAILY', byDay: ['TU'], other: 'BYSETPOS=1' }],
    ]) {
      const { api } = loadCalendarBridge(bridgeUrl, { items: [series(rule)] });
      const read = await readFields(api);
      expect(read, rule).toEqual(fields);
      expect(recurrenceArgError(read), rule).toMatch(/BYSETPOS/);
    }
  });

  it('parts the fields cannot express are shown as `other`', async () => {
    const { api } = loadCalendarBridge(bridgeUrl, { items: [series('FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1')] });
    expect(await readFields(api)).toEqual({ freq: 'MONTHLY', byDay: ['MO', 'TU', 'WE', 'TH', 'FR'], other: 'BYSETPOS=-1' });
    const weekNo = loadCalendarBridge(bridgeUrl, { items: [series('FREQ=YEARLY;BYWEEKNO=20;BYDAY=MO')] });
    expect(await readFields(weekNo.api)).toEqual({ freq: 'YEARLY', byDay: ['MO'], other: 'BYWEEKNO=20' });
  });

  // Bounds every writer has stored: earlier versions (UTC midnight of the named
  // day), a date-time `until` (an instant), this version (end of the day in the
  // start's value type), other apps (DATE, floating), and bounds exactly at an
  // occurrence in each zone.
  const BOUNDS = [
    '20991031T000000Z', '20991031T235959Z', '20991101T065959Z', utcUntil(LAST_DAY, 23), utcUntil(LAST_DAY, 17),
    '20991031T080000Z', '20991031T075959Z', '20991031', '20991031T170000', '20991031T165959', '20991031T235959',
  ];
  for (const [kind, makeStart] of Object.entries(START_KINDS)) {
    it(`${kind}: until is the last day the stored bound admits`, async () => {
      for (const bound of BOUNDS) {
        const start = makeStart();
        const { api } = loadCalendarBridge(bridgeUrl, { items: [series(`FREQ=DAILY;UNTIL=${bound}`, { startDate: start })] });
        expect({ bound, until: (await readFields(api)).until }).toEqual({ bound, until: lastDayAdmitted(start, bound) });
      }
    });
  }

  // 2099-10-01 is a Thursday. A weekly rule's weeks start with the start's own
  // week (Monday 09-28, before the start), so the first Monday is 10-05, or
  // 10-12 every other week.
  it('the rule is read from the recurrence info, not an older in-memory RRULE property', async () => {
    const ev = series('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO');
    ev.setProperty('RRULE', 'FREQ=WEEKLY;BYDAY=MO');
    const { api } = loadCalendarBridge(bridgeUrl, { items: [ev] });
    expect(await readFields(api)).toEqual({ freq: 'WEEKLY', interval: 2, byDay: ['MO'] });
    const rows = await api.queryCalendarItems('2099-10-12T00:00:00', '2099-10-13T00:00:00', ['cal1']);
    expect(rows).toHaveLength(1);
    expect(rows[0].recurrence).toEqual({ freq: 'WEEKLY', interval: 2, byDay: ['MO'] });
  });

  it('the query rows carry the same fields', async () => {
    const until = utcUntil(LAST_DAY, 23);
    const ev = series(`FREQ=WEEKLY;BYDAY=MO;UNTIL=${until}`);
    const { api } = loadCalendarBridge(bridgeUrl, { items: [ev] });
    const rows = await api.queryCalendarItems('2099-10-05T00:00:00', '2099-10-06T00:00:00', ['cal1']);
    expect(rows).toHaveLength(1);
    expect(rows[0].recurrence).toEqual({ freq: 'WEEKLY', until: LAST_DAY, byDay: ['MO'] });
    expect(rows[0].isRecurring).toBe(true);
  });

  it('the tools print the object the edit tool takes, and flag parts it cannot write', () => {
    expect(formatRecurrenceLine({ freq: 'WEEKLY', byDay: ['MO'] })).toBe('recurrence: {"freq":"WEEKLY","byDay":["MO"]}');
    expect(formatRecurrenceLine({ freq: 'YEARLY', other: 'BYWEEKNO=20' })).toBe(`recurrence: {"freq":"YEARLY","other":"BYWEEKNO=20"} (${OTHER_PARTS_NOTE})`);
    expect(formatRecurrenceLine(null)).toBe('');
    expect(recurrenceMark({ freq: 'DAILY', count: 3 })).toBe(' (↻ {"freq":"DAILY","count":3})');
  });
});

describe('write: what was read, given to a new series, reads the same', () => {
  const cases = [
    { name: 'weekly with a last day', allDay: false, fields: { freq: 'WEEKLY', byDay: ['MO', 'WE'], until: LAST_DAY } },
    { name: 'monthly on the second Tuesday', allDay: false, fields: { freq: 'MONTHLY', byDay: ['2TU'], count: 6 } },
    { name: 'every other year in March and September', allDay: false, fields: { freq: 'YEARLY', interval: 2, byMonth: [3, 9], byMonthDay: [15], wkst: 'SU' } },
    { name: 'all-day daily with a last day', allDay: true, fields: { freq: 'DAILY', until: LAST_DAY } },
  ];
  for (const c of cases) {
    it(c.name, async () => {
      const { item, read } = await newSeries(c.fields, { allDay: c.allDay });
      expect(ruleValues(item)).toHaveLength(1);
      expect(read).toEqual(c.fields);
    });
  }

  for (const [kind, where] of [["timed in the user's zone", {}], ['timed in another zone, east of UTC', { zone: EAST }], ['all-day', { allDay: true }]]) {
    it(`${kind}: a written last day is the last day admitted, and one read from any stored bound admits the same days`, async () => {
      const fresh = await newSeries({ freq: 'DAILY', until: LAST_DAY }, where);
      const start = fresh.item.startDate;
      expect(untilOf(fresh.rule)).toMatch(UNTIL_SHAPE[kind]);
      expect(lastDayAdmitted(start, untilOf(fresh.rule))).toBe(LAST_DAY);
      expect(fresh.read.until).toBe(LAST_DAY);
      for (const bound of ['20991031T000000Z', '20991101T065959Z', '20991031T075959Z', '20991031', '20991031T165959']) {
        const { api } = loadCalendarBridge(bridgeUrl, { items: [series(`FREQ=DAILY;UNTIL=${bound}`, { startDate: START_KINDS[kind]() })] });
        const { rule } = await newSeries(await readFields(api), where);
        expect({ bound, until: untilOf(rule) }).toEqual({ bound, until: expect.stringMatching(UNTIL_SHAPE[kind]) });
        expect({ bound, admitted: lastDayAdmitted(start, untilOf(rule)) }).toEqual({ bound, admitted: lastDayAdmitted(START_KINDS[kind](), bound) });
      }
    });
  }

  // Thunderbird expands every rule a series holds, and (before comm-central bug
  // 2082832) an imported EXRULE is one more of them, so a second rule adds its
  // own occurrences. The fields name one rule, so the other is shown beside them.
  for (const secondName of ['RRULE', 'EXRULE']) {
    it(`a series with a second rule (stored as ${secondName}) shows it, and a new series can't be given it`, async () => {
      const { api } = loadCalendarBridge(bridgeUrl, { items: [series('FREQ=WEEKLY;BYDAY=MO', { extraItems: [recurrenceItem(secondName, 'FREQ=MONTHLY;BYMONTHDAY=1')] })] });
      const fields = await readFields(api);
      expect(fields).toEqual({ freq: 'WEEKLY', byDay: ['MO'], other: 'RRULE:FREQ=MONTHLY;BYMONTHDAY=1' });
      expect(recurrenceArgError(fields)).toMatch(/RRULE:FREQ=MONTHLY;BYMONTHDAY=1/);
    });
  }

  it('an all-day series gets a bare DATE until', async () => {
    expect((await newSeries({ freq: 'DAILY', until: LAST_DAY }, { allDay: true })).rule).toBe('FREQ=DAILY;UNTIL=20991031');
  });

  it('an edit without recurrence keeps the stored rule', async () => {
    const { api, calendar } = loadCalendarBridge(bridgeUrl, { items: [series('FREQ=WEEKLY;BYDAY=MO')] });
    await api.modifyCalendarEvent({ event_id: 'ser', calendar_id: 'cal1', title: 'Renamed' });
    expect(ruleValues(savedItem(calendar))).toEqual(['FREQ=WEEKLY;BYDAY=MO']);
  });
});

// The days a MONTHLY rule names in each of `months` months from `year`/`month0`,
// as RFC 5545 expands it, independent of the bridge: BYMONTHDAY and a plain
// BYDAY filter the month's days, an ordinal BYDAY (2TU, -1FR) picks that
// weekday's nth day of the whole month, and BYSETPOS then picks positions in the
// sorted set. Only the parts these tests store are understood.
const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
function monthlyDays(rule, year, month0, months) {
  const parts = Object.fromEntries(rule.split(';').map((p) => p.split('=')));
  expect(parts.FREQ).toBe('MONTHLY');
  for (const k of Object.keys(parts)) expect(['FREQ', 'BYDAY', 'BYMONTHDAY', 'BYSETPOS']).toContain(k);
  const list = (v) => (v ? v.split(',') : []);
  const days = [];
  for (let i = 0; i < months; i++) {
    const first = new Date(Date.UTC(year, month0 + i, 1));
    const y = first.getUTCFullYear(); const m = first.getUTCMonth();
    const length = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    const weekday = (d) => WEEKDAYS[new Date(Date.UTC(y, m, d)).getUTCDay()];
    let set = Array.from({ length }, (_, k) => k + 1);
    const monthDays = list(parts.BYMONTHDAY).map(Number).map((n) => (n > 0 ? n : length + 1 + n));
    if (monthDays.length) set = set.filter((d) => monthDays.includes(d));
    const byDay = list(parts.BYDAY);
    if (byDay.length) {
      set = set.filter((d) => byDay.some((code) => {
        const [, n, wd] = /^([+-]?\d*)([A-Z]{2})$/.exec(code);
        if (weekday(d) !== wd) return false;
        if (!n) return true;
        const same = Array.from({ length }, (_, k) => k + 1).filter((x) => weekday(x) === wd);
        return same.at(Number(n) > 0 ? Number(n) - 1 : Number(n)) === d;
      }));
    }
    const setPos = list(parts.BYSETPOS).map(Number);
    if (setPos.length) set = setPos.map((n) => set.at(n > 0 ? n - 1 : n)).filter((d) => d !== undefined);
    for (const d of [...new Set(set)].sort((a, b) => a - b)) days.push(`${y}-${pad2(m + 1)}-${pad2(d)}`);
  }
  return days;
}

describe('a monthly rule read and given to a new series names the same days, or is refused', () => {
  const STORED = [
    'FREQ=MONTHLY;BYDAY=TU;BYSETPOS=2',
    'FREQ=MONTHLY;BYDAY=FR;BYSETPOS=-1',
    'FREQ=MONTHLY;BYDAY=MO;BYSETPOS=1',
    'FREQ=MONTHLY;BYDAY=WE;BYSETPOS=5',
    'FREQ=MONTHLY;BYDAY=SU;BYSETPOS=-2',
    'FREQ=MONTHLY;BYDAY=FR;BYMONTHDAY=1,2,3,4,5,6,7,8,9,10,11,12,13,14;BYSETPOS=-1',
    'FREQ=MONTHLY;BYDAY=TU;BYMONTHDAY=8,9,10,11,12,13,14;BYSETPOS=1',
    'FREQ=MONTHLY;BYDAY=MO,TU;BYSETPOS=1',
    'FREQ=MONTHLY;BYDAY=TU;BYSETPOS=1,3',
  ];
  for (const stored of STORED) {
    it(stored, async () => {
      const { api } = loadCalendarBridge(bridgeUrl, { items: [series(stored)] });
      const read = await readFields(api);
      if (read.other) {
        expect(recurrenceArgError(read)).not.toBeNull();
        return;
      }
      const { rule: written } = await newSeries(read);
      expect({ written, days: monthlyDays(written, 2099, 9, 24) }).toEqual({ written, days: monthlyDays(stored, 2099, 9, 24) });
    });
  }

  it('the enumerator tells a folded rule from one that names other days', () => {
    expect(monthlyDays('FREQ=MONTHLY;BYDAY=FR;BYSETPOS=-1', 2099, 9, 1)).toEqual(['2099-10-30']);
    expect(monthlyDays('FREQ=MONTHLY;BYDAY=FR;BYMONTHDAY=1,2,3,4,5,6,7,8,9,10,11,12,13,14;BYSETPOS=-1', 2099, 9, 1)).toEqual(['2099-10-09']);
    expect(monthlyDays('FREQ=MONTHLY;BYDAY=-1FR;BYMONTHDAY=1,2,3,4,5,6,7,8,9,10,11,12,13,14', 2099, 9, 1)).toEqual([]);
  });
});

// None of the refusals points the model at a value that would make an event that
// does not repeat: not `{}`, not leaving recurrence out to "keep" a rule. Leaving
// it out is named only as the way to make a one-off event.
describe('a rule the create tool cannot write is refused, naming the field and value', () => {
  const refused = [
    [{ freq: 'HOURLY' }, 'recurrence.freq has an invalid value "HOURLY": one of DAILY, WEEKLY, MONTHLY, YEARLY'],
    [{ interval: 2 }, 'recurrence.freq has an invalid value "": one of DAILY, WEEKLY, MONTHLY, YEARLY'],
    [{ freq: 'DAILY', interval: 0 }, 'recurrence.interval has an invalid value "0": a positive integer'],
    [{ freq: 'DAILY', interval: 1.5 }, 'recurrence.interval has an invalid value "1.5": a positive integer'],
    [{ freq: 'DAILY', count: '3' }, 'recurrence.count has an invalid value "3": a positive integer'],
    [{ freq: 'DAILY', until: '2099-02-30' }, 'recurrence.until has an invalid value "2099-02-30": a date YYYY-MM-DD (the last day of the series)'],
    [{ freq: 'DAILY', until: 'next friday' }, 'recurrence.until has an invalid value "next friday": a date YYYY-MM-DD (the last day of the series)'],
    [{ freq: 'DAILY', until: '2099-10-31T17:00:00' }, 'recurrence.until has an invalid value "2099-10-31T17:00:00": a date YYYY-MM-DD (the last day of the series)'],
    [{ freq: 'MONTHLY', byDay: ['TU'], bySetPos: [2] }, 'recurrence.bySetPos is not a recurrence field: use freq, interval, count, until, byDay, byMonthDay, byMonth, wkst'],
    [{ freq: 'DAILY', byHour: [9] }, 'recurrence.byHour is not a recurrence field: use freq, interval, count, until, byDay, byMonthDay, byMonth, wkst'],
    ['FREQ=WEEKLY;BYDAY=MO', 'recurrence has an invalid value "FREQ=WEEKLY;BYDAY=MO": an object of recurrence fields'],
    [{ freq: 'WEEKLY', byDay: ['MO', 'MONDAY'] }, 'recurrence.byDay has an invalid value "MONDAY": day codes MO..SU, optionally with a position such as 2TU or -1FR'],
    [{ freq: 'WEEKLY', byDay: ['MO;BYHOUR=9'] }, 'recurrence.byDay has an invalid value "MO;BYHOUR=9": day codes MO..SU, optionally with a position such as 2TU or -1FR'],
    [{ freq: 'MONTHLY', byDay: ['54MO'] }, 'recurrence.byDay has an invalid value "54MO": day codes MO..SU, optionally with a position such as 2TU or -1FR'],
    [{ freq: 'MONTHLY', byDay: ['0MO'] }, 'recurrence.byDay has an invalid value "0MO": day codes MO..SU, optionally with a position such as 2TU or -1FR'],
    [{ freq: 'MONTHLY', byDay: ['+0MO'] }, 'recurrence.byDay has an invalid value "+0MO": day codes MO..SU, optionally with a position such as 2TU or -1FR'],
    [{ freq: 'MONTHLY', byDay: ['+MO'] }, 'recurrence.byDay has an invalid value "+MO": day codes MO..SU, optionally with a position such as 2TU or -1FR'],
    [{ freq: 'MONTHLY', byDay: ['-TU'] }, 'recurrence.byDay has an invalid value "-TU": day codes MO..SU, optionally with a position such as 2TU or -1FR'],
    [{ freq: 'WEEKLY', byDay: 'MO' }, 'recurrence.byDay has an invalid value "MO": a list of day codes MO..SU, optionally with a position such as 2TU or -1FR'],
    [{ freq: 'MONTHLY', byMonthDay: [0] }, 'recurrence.byMonthDay has an invalid value "0": integers from 1 to 31 or -31 to -1'],
    [{ freq: 'MONTHLY', byMonthDay: [32] }, 'recurrence.byMonthDay has an invalid value "32": integers from 1 to 31 or -31 to -1'],
    [{ freq: 'MONTHLY', byMonthDay: [-32] }, 'recurrence.byMonthDay has an invalid value "-32": integers from 1 to 31 or -31 to -1'],
    [{ freq: 'YEARLY', byMonth: [13] }, 'recurrence.byMonth has an invalid value "13": integers from 1 to 12'],
    [{ freq: 'YEARLY', byMonth: [0] }, 'recurrence.byMonth has an invalid value "0": integers from 1 to 12'],
    [{ freq: 'WEEKLY', wkst: 'monday' }, 'recurrence.wkst has an invalid value "monday": one of MO, TU, WE, TH, FR, SA, SU'],
    [{ freq: 'YEARLY', other: 'BYWEEKNO=20' }, 'recurrence.other has an invalid value "BYWEEKNO=20": the create tool cannot write these; tell the user to create this series in the calendar app'],
    [{}, 'recurrence {} sets no rule: give freq, such as {"freq":"WEEKLY"}, or omit recurrence for an event that does not repeat'],
    [[], 'recurrence has an invalid value "[]": an object of recurrence fields'],
  ];
  for (const [arg, message] of refused) {
    it(JSON.stringify(arg), () => {
      const error = recurrenceArgError(arg);
      expect(error).toBe(message);
      expect(error).not.toMatch(/keep/i);
    });
  }

  const accepted = [
    { freq: 'WEEKLY', byDay: ['MO', 'WE'], until: LAST_DAY },
    { freq: 'MONTHLY', byDay: ['2TU', '-1FR', '+3WE'], interval: 3, wkst: 'SU' },
    { freq: 'YEARLY', byMonth: [1, 12], byMonthDay: [31, -31], count: 10 },
    { freq: 'MONTHLY', byDay: ['5FR', '-5MO'] },
    { freq: 'YEARLY', byDay: ['20MO'] },
  ];
  for (const arg of accepted) {
    it(`accepts ${JSON.stringify(arg)}`, () => {
      expect(recurrenceArgError(arg)).toBeNull();
    });
  }
});

// An occurrence key an hour later. The changed occurrences of these series
// were given their own times, which a move of the series keeps, as calendar
// apps keep the user's edits (#287).
const anHourLater = (k) => (k.startsWith('changed ') ? k : new Date(Date.parse(k) + 3600 * 1000).toISOString());

describe('a new time for the whole series keeps its frame and dates', () => {
  // Wide enough for every occurrence these series make. Thunderbird's rule
  // expansion compares an occurrence with the range by instant (an all-day one
  // at midnight in its own zone), so the range ends at 12:00 UTC, where no
  // all-day day of these zones (UTC-10 to UTC+9) starts: an unbounded series
  // then has the same last day whatever its zone.
  const RANGE = [fakeDate('2099-09-01'), fakeDateTime('2101-01-01', 12, 0, UTC_ZONE)];
  const instantKey = (dt) => (dt.isDate ? dt.toString() : new Date(dt.nativeTime / 1000).toISOString());
  const occurrenceKeys = (item) => seriesOccurrences(item, ...RANGE)
    .map(({ start, item: occ }) => (occ.recurrenceId ? `changed ${instantKey(start)} ${occ.title}` : instantKey(start)))
    .sort();
  // A value `days` days and `hours` hours after `start`, in its frame.
  const after = (start, days, hours = 0) => {
    const dt = fakeCalDateTime({ ...start });
    dt.addDuration({ inSeconds: days * 86400 + hours * 3600, isNegative: false });
    return dt;
  };
  // An UNTIL value in the start's value type (RFC 5545 3.3.10).
  const untilAfter = (start, days) => {
    const dt = after(start, days);
    return dt.isDate || dt.timezone === FLOATING_ZONE ? dt.toString() : dt.getInTimezone(UTC_ZONE).toString();
  };
  // An occurrence's start as the read tools show it, in the user's zone (floating
  // time by its digits).
  const startIsoOf = (dt) => {
    const d = dt.timezone === FLOATING_ZONE ? dt : dt.getInTimezone(LOCAL_ZONE);
    return `${d.year}-${pad2(d.month + 1)}-${pad2(d.day)}T${pad2(d.hour)}:${pad2(d.minute)}:${pad2(d.second)}`;
  };
  const changedAt = (start, days, title = 'Moved') => {
    const rid = after(start, days);
    const moved = start.isDate ? after(start, days + 1) : after(start, days, 2);
    return fakeEvent({ id: 'ser', title, startDate: moved, endDate: start.isDate ? after(start, days + 2) : after(start, days, 3), recurrenceId: rid });
  };
  function seriesFrom(start, rules, { extraItems = [], exceptions = [] } = {}) {
    const endDate = after(start, start.isDate ? 1 : 0, start.isDate ? 0 : 1);
    const ev = fakeEvent({ id: 'ser', title: 'Sync', startDate: start, endDate });
    ev.recurrenceInfo = fakeRecurrenceInfo([...rules.map((r) => recurrenceItem('RRULE', r)), ...extraItems], { exceptions });
    ev.recurrenceInfo.item = ev;
    return ev;
  }
  // A new time is read in the user's zone and written in the series' frame (its
  // own zone at the same instant; floating at the user's clock digits), so the
  // series keeps its weekdays, and its excluded and added
  // dates and changed occurrences move with it and still meet its occurrences.
  // At 09:00, a start east of UTC is the day before in the user's zone.
  const TIMED_KINDS = {
    "timed in the user's zone": () => fakeDateTime(START_DAY, 9),
    'timed in another zone, east of UTC': () => fakeDateTime(START_DAY, 9, 0, EAST),
    'timed in UTC': () => fakeDateTime(START_DAY, 9, 0, UTC_ZONE),
    'floating': () => fakeDateTime(START_DAY, 9, 0, FLOATING_ZONE),
  };
  // `reset`: the series as a new start leaves it before it moves (no changed
  // occurrence, no excluded date; the rule and added dates stay).
  function timedSeries(makeStart, reset = false) {
    const start = makeStart();
    return seriesFrom(start, [`FREQ=WEEKLY;BYDAY=MO,WE,FR;UNTIL=${untilAfter(start, 60)}`], {
      extraItems: [
        ...(reset ? [] : [recurrenceDate('EXDATE', after(start, 4)), recurrenceDate('EXDATE', after(start, 20))]),
        recurrenceDate('RDATE', after(start, 5, 2)), recurrenceDate('RDATE', after(start, 22, 2)),
      ],
      exceptions: reset ? [] : [changedAt(start, 6), changedAt(start, 18)],
    });
  }
  for (const [kind, makeStart] of Object.entries(TIMED_KINDS)) {
    // A new start alone keeps the event's length, so the occurrences move with
    // it, and resets the changed and excluded ones. A new end lengthens the
    // event: its start and occurrences stay.
    for (const [change, newTime, field, newValue, moved, resets] of [
      ['a new start', (at) => ({ start_iso: startIsoOf(after(at, 0, 1)) }), 'startDate', (at) => after(at, 0, 1), anHourLater, true],
      ['a new end', (at) => ({ end_iso: startIsoOf(after(at, 0, 2)) }), 'endDate', (at) => after(at, 0, 2), (k) => k, false],
    ]) {
      it(`a series ${kind}: ${change} an hour later for the whole series keeps the series' frame and dates`, async () => {
        const start = makeStart();
        const master = timedSeries(makeStart);
        expect(occurrenceKeys(master).filter((k) => k.startsWith('changed '))).toHaveLength(2);
        const before = occurrenceKeys(timedSeries(makeStart, resets));
        // The edit gives the series' first occurrence's new times, as the read
        // tools show the series at it (#386, #404): the series' start is no
        // occurrence (the rule names other weekdays), so it is the rule's
        // first date, and the series moves by the same hour from its start.
        const [first] = master.recurrenceInfo.getRecurrenceItems()[0].getOccurrences(start, start, RANGE[1], 0);
        const { api, calendar } = loadCalendarBridge(bridgeUrl, { items: [master] });
        const res = await api.modifyCalendarEvent({ event_id: 'ser', calendar_id: 'cal1', ...newTime(first) });
        expect(res, res.error).toMatchObject({ ok: true });
        const saved = calendar.items[0];
        expect(saved[field].timezone).toBe(start.timezone);
        expect(saved[field].toString()).toBe(newValue(start).toString());
        expect(occurrenceKeys(saved)).toEqual(before.map(moved).sort());
      });
    }
  }

  // A change to all-day uses the given date as read: put in the series' zone,
  // west of the user's, its midnight would fall on the day before.
  it('a timed series in a zone west of the user\'s, changed to all-day, starts on the given day', async () => {
    const start = fakeDateTime(START_DAY, 9, 0, WEST);
    const whole = loadCalendarBridge(bridgeUrl, { items: [seriesFrom(start, ['FREQ=DAILY'])] });
    const res = await whole.api.modifyCalendarEvent({ event_id: 'ser', calendar_id: 'cal1', start_iso: `${START_DAY}T00:00:00`, end_iso: '2099-10-02T00:00:00', all_day: true });
    expect(res, res.error).toMatchObject({ ok: true });
    expect(whole.calendar.items[0].startDate.isDate).toBe(true);
    expect(whole.calendar.items[0].startDate.toString()).toBe('20991001');
  });
});

describe('an edit of one occurrence names it by its start, and refuses a time that is not one', () => {
  for (const withCalendarHint of [true, false]) {
    const hint = withCalendarHint ? { calendar_id: 'cal1' } : {};
    const label = withCalendarHint ? 'with the calendar' : 'searching every calendar';
    it(`a time no occurrence starts at is refused and writes nothing (${label})`, async () => {
      const master = series('FREQ=DAILY');
      const { api, modifications } = loadCalendarBridge(bridgeUrl, { items: [master] });
      const res = await api.modifyCalendarEvent({ event_id: 'ser', ...hint, edit_scope: 'this_only', recurrence_id: '2099-10-15T18:00:00', title: 'Renamed' });
      expect(res).toMatchObject({ ok: false });
      expect(res.error).toMatch(/not the start of an occurrence of this series/);
      expect(modifications).toEqual([]);
      expect(master.recurrenceInfo.getExceptionIds()).toEqual([]);
    });

    // 17:00 in a zone nine hours east of UTC is 01:00 the same day in Vancouver
    // (UTC-7 in October).
    it(`an occurrence's start in the user's zone edits that occurrence alone (${label})`, async () => {
      const master = series('FREQ=DAILY', { startDate: fakeDateTime(START_DAY, 17, 0, EAST) });
      const { api, calendar, modifications } = loadCalendarBridge(bridgeUrl, { items: [master] });
      const res = await api.modifyCalendarEvent({ event_id: 'ser', ...hint, edit_scope: 'this_only', recurrence_id: '2099-10-15T01:00:00', title: 'Renamed' });
      expect(res, res.error).toMatchObject({ ok: true });
      expect(modifications).toHaveLength(1);
      const saved = calendar.items[0];
      expect(saved.title).toBe('Sync');
      expect(saved.recurrenceInfo.getExceptionIds().map(String)).toEqual(['20991015T170000']);
      const [rid] = saved.recurrenceInfo.getExceptionIds();
      expect(saved.recurrenceInfo.getExceptionFor(rid).title).toBe('Renamed');
    });

    it(`an all-day occurrence of a series made in a zone west of the user's is named by its date (${label})`, async () => {
      const master = series('FREQ=DAILY', { startDate: fakeDate(START_DAY, WEST) });
      const { api, calendar, modifications } = loadCalendarBridge(bridgeUrl, { items: [master] });
      const res = await api.modifyCalendarEvent({ event_id: 'ser', ...hint, edit_scope: 'this_only', recurrence_id: '2099-10-15T00:00:00', title: 'Renamed' });
      expect(res, res.error).toMatchObject({ ok: true });
      expect(modifications).toHaveLength(1);
      const saved = calendar.items[0];
      expect(saved.recurrenceInfo.getExceptionIds().map(String)).toEqual(['20991015']);
      const [rid] = saved.recurrenceInfo.getExceptionIds();
      expect(saved.recurrenceInfo.getExceptionFor(rid).title).toBe('Renamed');
    });

    // Two calendars hold the id. The first that holds it decides: a time its
    // series refuses is not looked for in the other calendar's copy.
    it(`a time the first calendar's series refuses is not edited in another calendar's copy (${label})`, async () => {
      const first = loadCalendarBridge(bridgeUrl, { items: [series('FREQ=DAILY')] });
      const other = loadCalendarBridge(bridgeUrl, { items: [series('FREQ=DAILY', { startDate: fakeDateTime(START_DAY, 18) })], calendarId: 'cal2' });
      const { cal } = first.ctx.ChromeUtils.importESModule(CAL_UTILS);
      cal.manager.getCalendars = () => [first.calendar, other.calendar];
      const res = await first.api.modifyCalendarEvent({ event_id: 'ser', ...hint, edit_scope: 'this_only', recurrence_id: '2099-10-15T18:00:00', title: 'Renamed' });
      expect(res).toMatchObject({ ok: false });
      expect(res.error).toMatch(/not the start of an occurrence of this series/);
      expect(first.modifications).toEqual([]);
      expect(other.modifications).toEqual([]);
    });
  }

  // The edit's `timezone` is for its new times. recurrence_id is the start the
  // read tools printed, in the user's zone.
  function inEastZone(master) {
    const loaded = loadCalendarBridge(bridgeUrl, { items: [master] });
    const { cal } = loaded.ctx.ChromeUtils.importESModule(CAL_UTILS);
    cal.timezoneService.getTimezone = (tzid) => (tzid === EAST.tzid ? EAST : null);
    return loaded;
  }

  it('an edit of one occurrence given another zone still names it by its start in the user\'s zone', async () => {
    const { api, calendar } = inEastZone(series('FREQ=DAILY'));
    const res = await api.modifyCalendarEvent({ event_id: 'ser', calendar_id: 'cal1', edit_scope: 'this_only', recurrence_id: '2099-10-15T17:00:00', timezone: EAST.tzid, title: 'Renamed' });
    expect(res, res.error).toMatchObject({ ok: true });
    expect(calendar.items[0].recurrenceInfo.getExceptionIds().map(String)).toEqual(['20991015T170000']);
  });
});

// exdates_add names each occurrence by its start, as the read tools show it,
// in the series as it is before the edit. Thunderbird removes an occurrence by
// its RECURRENCE-ID, which for a changed occurrence is its slot, not its start.
describe('excluded dates name occurrences by their start, as the read tools show them', () => {
  const RANGE = [fakeDate('2099-09-01'), fakeDate('2100-01-01')];
  const starts = (item) => seriesOccurrences(item, ...RANGE).map(({ start }) => start.toString());
  const exdates = (item) => item.recurrenceInfo.getRecurrenceItems().filter((r) => r.icalProperty.propertyName === 'EXDATE').map((r) => r.icalProperty.value);
  // The day's 17:00 occurrence, moved to 19:00.
  const movedOn = (day) => fakeEvent({ id: 'ser', title: 'Moved', startDate: fakeDateTime(day, 19), endDate: fakeDateTime(day, 20), recurrenceId: fakeDateTime(day, 17) });

  it('an edit of the whole series that excludes a changed occurrence by its start removes it', async () => {
    const master = series('FREQ=DAILY', { exceptions: [movedOn('2099-10-07')] });
    expect(starts(master)).toContain('20991007T190000');
    const { api, calendar } = loadCalendarBridge(bridgeUrl, { items: [master] });
    const res = await api.modifyCalendarEvent({ event_id: 'ser', calendar_id: 'cal1', exdates_add: ['2099-10-07T19:00:00'] });
    expect(res, res.error).toMatchObject({ ok: true });
    const saved = calendar.items[0];
    expect(exdates(saved)).toEqual(['20991007T170000']);
    expect(starts(saved)).not.toContain('20991007T190000');
    expect(starts(saved)).not.toContain('20991007T170000');
    expect(starts(saved)).toContain('20991008T170000');
  });

  // Thunderbird applies an EXDATE only to a query whose range holds its date
  // (CalRecurrenceInfo.calculateDates), so a changed occurrence moved to
  // another day is excluded only once its changed copy is removed too: a query
  // over the day it moved to must not show it.
  const movedAway = (slotDay, toDay) => fakeEvent({ id: 'ser', title: 'Moved', startDate: fakeDateTime(toDay, 19), endDate: fakeDateTime(toDay, 20), recurrenceId: fakeDateTime(slotDay, 17) });
  const startsOn = (item, day, nextDay) => seriesOccurrences(item, fakeDateTime(day, 0), fakeDateTime(nextDay, 0)).map(({ start }) => start.toString()).sort();

  it('an edit of the whole series that excludes a changed occurrence moved to another day removes it from that day too', async () => {
    const master = series('FREQ=DAILY', { exceptions: [movedAway('2099-10-07', '2099-10-10')] });
    expect(startsOn(master, '2099-10-10', '2099-10-11')).toEqual(['20991010T170000', '20991010T190000']);
    const { api, calendar } = loadCalendarBridge(bridgeUrl, { items: [master] });
    const res = await api.modifyCalendarEvent({ event_id: 'ser', calendar_id: 'cal1', exdates_add: ['2099-10-10T19:00:00'] });
    expect(res, res.error).toMatchObject({ ok: true });
    const saved = calendar.items[0];
    expect(exdates(saved)).toEqual(['20991007T170000']);
    expect(saved.recurrenceInfo.getExceptionFor(fakeDateTime('2099-10-07', 17))).toBeNull();
    expect(startsOn(saved, '2099-10-10', '2099-10-11')).toEqual(['20991010T170000']);
    expect(starts(saved)).not.toContain('20991007T170000');
  });

  it('an edit of the whole series that moves its start excludes the occurrence it named before the move', async () => {
    const { api, calendar } = loadCalendarBridge(bridgeUrl, { items: [series('FREQ=DAILY')] });
    const res = await api.modifyCalendarEvent({ event_id: 'ser', calendar_id: 'cal1', start_iso: '2099-10-01T18:00:00', exdates_add: ['2099-10-20T17:00:00'] });
    expect(res, res.error).toMatchObject({ ok: true });
    const saved = calendar.items[0];
    expect(exdates(saved)).toEqual(['20991020T180000']);
    expect(starts(saved)).not.toContain('20991020T180000');
    expect(starts(saved)).toContain('20991021T180000');
  });

  {
    it('an excluded date no occurrence starts at is refused and writes nothing', async () => {
      const master = series('FREQ=DAILY');
      const rules = ruleValues(master);
      const { api, calendar, modifications } = loadCalendarBridge(bridgeUrl, { items: [master] });
      const res = await api.modifyCalendarEvent({ event_id: 'ser', calendar_id: 'cal1', title: 'Renamed', exdates_add: ['2099-10-20T17:00:00', '2099-10-20T18:00:00'] });
      expect(res).toMatchObject({ ok: false });
      expect(res.error).toMatch(/exdates_add 2099-10-20T18:00:00 is not the start of an occurrence of this series/);
      expect(modifications).toEqual([]);
      expect(calendar.items).toEqual([master]);
      expect(master.title).toBe('Sync');
      expect(ruleValues(master)).toEqual(rules);
      expect(exdates(master)).toEqual([]);
      expect(master.recurrenceInfo.getExceptionIds()).toEqual([]);
    });
  }
  // An edit of one occurrence never removes other occurrences (#298): the
  // confirmed write refuses it as the check does, and never reports success
  // for dates it did not remove. The stored series is immutable, as Thunderbird
  // hands it out.
  for (const [name, fields] of [
    ['with a new title', { title: 'Renamed' }],
    ['with nothing else', {}],
  ]) {
    it(`an edit of one occurrence that also excludes others is refused and writes nothing (${name})`, async () => {
      const master = readOnlySeries(series('FREQ=DAILY'));
      const before = starts(master);
      const { api, calendar, modifications } = loadCalendarBridge(bridgeUrl, { items: [master] });
      for (const check_only of [true, false]) {
        const res = await api.modifyCalendarEvent({
          event_id: 'ser', calendar_id: 'cal1', edit_scope: 'this_only', recurrence_id: '2099-10-15T17:00:00',
          ...fields, exdates_add: ['2099-10-20T17:00:00', '2099-10-21T17:00:00'], check_only,
        });
        expect(res).toMatchObject({ ok: false });
        expect(res.error).toMatch(/^an edit of one occurrence cannot also remove other occurrences: retry this edit without exdates_add, then remove the others in an edit of their own that gives only exdates_add/);
      }
      expect(modifications).toEqual([]);
      expect(calendar.items).toEqual([master]);
      expect(starts(calendar.items[0])).toEqual(before);
      expect(starts(calendar.items[0])).toContain('20991020T170000');
      expect(master.recurrenceInfo.getExceptionIds()).toEqual([]);
    });
  }

  // An empty exdates_add (the tool drops blank entries, so [''] arrives as [])
  // removes nothing and is no reason to refuse: the edit of the occurrence is made.
  it('an edit of one occurrence with an empty exdates_add is made', async () => {
    const master = series('FREQ=DAILY');
    const before = starts(master);
    const { api, calendar } = loadCalendarBridge(bridgeUrl, { items: [master] });
    const res = await api.modifyCalendarEvent({
      event_id: 'ser', calendar_id: 'cal1', edit_scope: 'this_only', recurrence_id: '2099-10-15T17:00:00', title: 'Renamed', exdates_add: [],
    });
    expect(res, res.error).toMatchObject({ ok: true });
    const saved = calendar.items[0];
    expect(saved.recurrenceInfo.getExceptionFor(fakeDateTime('2099-10-15', 17))?.title).toBe('Renamed');
    expect(exdates(saved)).toEqual([]);
    expect(starts(saved).sort()).toEqual(before.sort());
  });
});

// Thunderbird's schema layer hands an experiment every optional property the
// schema declares and the caller omitted as null, recursively (Schemas.sys.mjs).
// The bridge tests above pass plain objects; these pass the shapes Thunderbird
// delivers.
describe('Thunderbird\'s argument shapes: an edit that does not mention the rule keeps it', () => {
  const NULL_RECURRENCE_FIELDS = { freq: null, interval: null, count: null, until: null, byDay: null, byMonthDay: null, byMonth: null, wkst: null };

  it('a series edit keeps the rule', async () => {
    const { api, calendar } = loadCalendarBridge(bridgeUrl, { items: [series('FREQ=WEEKLY;BYDAY=MO')] });
    const res = await api.modifyCalendarEvent({ event_id: 'ser', calendar_id: 'cal1', title: 'Renamed', patch: null, exdates_add: null, edit_scope: null, recurrence_id: null });
    expect(res).toMatchObject({ ok: true });
    expect(ruleValues(savedItem(calendar))).toEqual(['FREQ=WEEKLY;BYDAY=MO']);
  });

  it('a rule whose omitted fields are null is written without them', async () => {
    expect((await newSeries({ ...NULL_RECURRENCE_FIELDS, freq: 'WEEKLY', byDay: ['MO'] })).rule).toBe('FREQ=WEEKLY;BYDAY=MO');
  });
});

// Daylight saving time ends in the user's zone (America/Vancouver) on
// 2099-11-01, so a bound in November has a different UTC offset from a start in
// October. The last day is computed with the offset of that day, never the
// start's.
describe('a last day after daylight saving time ends keeps its frame', () => {
  it('a last day after the change keeps that day\'s late-evening occurrence', async () => {
    const start = fakeDateTime(START_DAY, 23, 30);
    const { api, calendar } = loadCalendarBridge(bridgeUrl, { items: [] });
    await api.createCalendarEvent({ calendar_id: 'cal1', title: 'Sync', start_iso: `${START_DAY}T23:30:00`, end_iso: `${START_DAY}T23:50:00`, recurrence: { freq: 'DAILY', until: '2099-11-30' } });
    const [rule] = ruleValues(calendar.items[0]);
    const m = /UNTIL=(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/.exec(rule);
    expect(m).not.toBeNull();
    expect(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])).toBeGreaterThanOrEqual(new Date(2099, 10, 30, 23, 30).getTime());
    expect(lastDayAdmitted(start, untilOf(rule))).toBe('2099-11-30');
  });
});

// The delete card names a stored rule in words (iOS wording), or says nothing
// about the rule when its fields cannot fully state it.
describe('recurrenceInWords: a stored rule in the card\'s words', () => {
  const someDay = (() => {
    const d = new Date();
    d.setDate(d.getDate() + 45);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  })();
  const CASES = [
    [{ freq: 'DAILY' }, 'daily'],
    [{ freq: 'DAILY', interval: 3 }, 'every 3 days'],
    [{ freq: 'WEEKLY' }, 'weekly'],
    [{ freq: 'WEEKLY', interval: 1 }, 'weekly'],
    [{ freq: 'WEEKLY', interval: 3 }, 'every 3 weeks'],
    [{ freq: 'MONTHLY' }, 'monthly'],
    [{ freq: 'MONTHLY', interval: 3 }, 'every 3 months'],
    [{ freq: 'YEARLY' }, 'yearly'],
    [{ freq: 'YEARLY', interval: 3 }, 'every 3 years'],
    [{ freq: 'WEEKLY', byDay: ['MO', 'WE'] }, 'weekly on Monday, Wednesday'],
    [{ freq: 'MONTHLY', byDay: ['2TU'] }, 'monthly on the second Tuesday'],
    [{ freq: 'MONTHLY', byDay: ['+2TU'] }, 'monthly on the second Tuesday'],
    [{ freq: 'MONTHLY', byDay: ['-1FR'] }, 'monthly on the last Friday'],
    [{ freq: 'MONTHLY', byDay: ['-2MO'] }, 'monthly on the second to last Monday'],
    [{ freq: 'MONTHLY', byDay: ['1MO', '3WE', '4TH', '5FR'] }, 'monthly on the first Monday, the third Wednesday, the fourth Thursday, the fifth Friday'],
    [{ freq: 'YEARLY', byDay: ['11MO', '12TU', '23WE', '-3FR'] }, 'yearly on the 11th Monday, the 12th Tuesday, the 23rd Wednesday, the third to last Friday'],
    [{ freq: 'YEARLY', byDay: ['-4MO', '-5TU'] }, 'yearly on the fourth to last Monday, the fifth to last Tuesday'],
    [
      { freq: 'YEARLY', byMonth: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] },
      'yearly in January, February, March, April, May, June, July, August, September, October, November, December',
    ],
    [{ freq: 'YEARLY', byDay: ['21MO', '6TH', '22SA', '13SU'] },'yearly on the 21st Monday, the 6th Thursday, the 22nd Saturday, the 13th Sunday'],
    [{ freq: 'MONTHLY', byMonthDay: [15] }, 'monthly on day 15'],
    [{ freq: 'MONTHLY', byMonthDay: [-1] }, 'monthly on the last day'],
    [{ freq: 'MONTHLY', byMonthDay: [1, -2] }, 'monthly on day 1, the second to last day'],
    [{ freq: 'YEARLY', byMonth: [3, 9], byMonthDay: [1] }, 'yearly in March, September on day 1'],
    [{ freq: 'WEEKLY', interval: 2, byDay: ['TU'], wkst: 'SU' }, 'every 2 weeks on Tuesday week starts Sunday'],
    [{ freq: 'DAILY', count: 1 }, 'daily (1 time)'],
    [{ freq: 'WEEKLY', interval: 2, byDay: ['MO', 'WE'], count: 10 }, 'every 2 weeks on Monday, Wednesday (10 times)'],
    [{ freq: 'DAILY', until: someDay }, `daily (until ${someDay.replaceAll('-', '/')})`],
    [{ freq: 'DAILY', count: 10, until: someDay }, `daily (10 times, until ${someDay.replaceAll('-', '/')})`],
  ];
  for (const [fields, words] of CASES) {
    it(`${JSON.stringify(fields)} → ${words}`, () => {
      expect(recurrenceInWords(fields)).toBe(words);
    });
  }

  it('a rule with parts the fields cannot state, or no frequency, is not worded', () => {
    expect(recurrenceInWords({ freq: 'MONTHLY', byDay: ['TU'], other: 'BYSETPOS=2' })).toBe('');
    expect(recurrenceInWords({ other: 'FREQ=HOURLY' })).toBe('');
    expect(recurrenceInWords({ count: 5 })).toBe('');
    expect(recurrenceInWords({ freq: 'HOURLY' })).toBe('');
    expect(recurrenceInWords(null)).toBe('');
    expect(recurrenceInWords(undefined)).toBe('');
  });
});
