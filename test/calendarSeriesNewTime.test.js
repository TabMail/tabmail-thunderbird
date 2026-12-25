/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// calendarSeriesNewTime.test.js: a new time for every occurrence of a
// repeating event, named at any of them, and a time zone given with a new
// start, through the real tool, card and bridge on Thunderbird's own dates.
// The iPhone app has the same rules (MovedEventKeepsItsZoneTests).

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';

const LA = 'America/Los_Angeles';
const NEW_YORK = 'America/New_York';
const SYDNEY = 'Australia/Sydney';

globalThis.browser = { tmCalendar: {} };
globalThis.requestAnimationFrame = (cb) => { cb(); };
globalThis.window = { tmShowSuggestion: () => {} };

vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn(), saveChatLog: vi.fn(), normalizeUnicode: (s) => String(s || '') }));
const { note } = vi.hoisted(() => ({ note: { textContent: '' } }));
vi.mock('../chat/chat.js', () => ({
  createNewAgentBubble: vi.fn(async () => ({ classList: { add: vi.fn(), remove: vi.fn() } })),
  appendSystemBubble: vi.fn(() => ({ querySelector: () => note })),
}));
vi.mock('../chat/fsm/core.js', () => ({ executeAgentAction: vi.fn(async () => {}) }));
vi.mock('../chat/modules/helpers.js', async (importOriginal) => ({ ...(await importOriginal()), streamText: vi.fn() }));
vi.mock('../chat/modules/converse.js', () => ({ awaitUserInput: vi.fn() }));
vi.mock('../chatlink/modules/fsm.js', () => ({ relayFsmConfirmation: vi.fn(async () => {}) }));

const { at, dateOn, digits } = await import('./helpers/nativeCalendarDates.js');
const { asCard, cardChange, dayPlus, edit, field, iso, occurrencesOf, onCalendar, seriesOf, timeChange } = await import('./helpers/seriesEditFlow.js');
const { recurrenceDate, fakeEvent } = await import('./helpers/calendarBridgeHarness.js');
const { REPEAT_RULE_REFUSED } = await import('../chat/modules/calendarSeries.js');
const { appendSystemBubble } = await import('../chat/chat.js');

let zoneBefore;
beforeAll(() => { zoneBefore = process.env.TZ; process.env.TZ = LA; });
afterAll(() => { process.env.TZ = zoneBefore; });

// 5 October 2099 is a Monday.
const MONDAY = '2099-10-05';
const weekly = (over = {}) => seriesOf({ tzid: LA, day: MONDAY, hour: 9, rule: 'FREQ=WEEKLY;BYDAY=MO;COUNT=10', title: 'Standup', ...over });
const every = (args) => ({ event_id: 'ser', edit_scope: 'all', ...args });
const storedStart = (loaded, id = 'ser') => loaded.calendar.items.find((it) => it.id === id).startDate;
const starts = (loaded, from = '2099-10-01', to = '2100-12-01') => occurrencesOf(loaded.calendar.items[0], from, to).map((o) => o.start);

/** The edit is refused before the card and nothing is written. */
async function refused(items, args) {
  const loaded = onCalendar(items, LA);
  const before = starts(loaded);
  const run = await edit(args);
  expect(run.card).toBeNull();
  expect(run.state).toBe('exec_fail');
  expect(loaded.modifications).toEqual([]);
  expect(starts(loaded)).toEqual(before);
  return run;
}

describe('a new time for every occurrence, named at any of them', () => {
  it('named at a later one: every occurrence gets the time, past ones too, each on its own date', async () => {
    const loaded = onCalendar([weekly()], LA);
    const run = await edit(every({ recurrence_id: iso('2099-10-19', 9), start_iso: iso('2099-10-19', 10) }));
    expect(run.failReason).toBeUndefined();
    expect(loaded.calendar.items).toHaveLength(1);
    expect(starts(loaded)).toEqual(Array.from({ length: 10 }, (_, i) => iso(dayPlus(MONDAY, 7 * i), 10)));
  });

  it('the card shows the one named, with its time now and the new time on its own date', async () => {
    onCalendar([weekly()], LA);
    const run = await edit(every({ recurrence_id: iso('2099-10-19', 9), start_iso: iso('2099-10-19', 10) }), { confirm: false });
    expect(field(run.header, 'Start')).toBe(await asCard(iso('2099-10-19', 9)));
    expect(timeChange(run.changes, 'Start')).toEqual({ from: await asCard(iso('2099-10-19', 9)), to: await asCard(iso('2099-10-19', 10)) });
    expect(timeChange(run.changes, 'End')).toEqual({ from: await asCard(iso('2099-10-19', 10)), to: await asCard(iso('2099-10-19', 11)) });
    expect(run.changes).toContain('**Scope:** Every occurrence, past ones too');
    expect(run.changes).not.toContain('Time zone');
  });

  it('a new title named at a later one: the card shows that one, with the series\' own title and place', async () => {
    const changed = [{ rid: at(LA, '2099-10-19', 9), start: at(LA, '2099-10-19', 9), end: at(LA, '2099-10-19', 10), title: 'Standup with Sam' }];
    onCalendar([weekly({ changed })], LA);
    const run = await edit(every({ recurrence_id: iso('2099-10-19', 9), title: 'Check-in' }), { confirm: false });
    expect(field(run.header, 'Start')).toBe(await asCard(iso('2099-10-19', 9)));
    expect(cardChange(run.changes, 'Title')).toEqual({ from: 'Standup', to: 'Check-in' });
  });

  it('with none named, the card shows the series\' first', async () => {
    const loaded = onCalendar([weekly()], LA);
    const run = await edit(every({ start_iso: iso(MONDAY, 10) }));
    expect(field(run.header, 'Start')).toBe(await asCard(iso(MONDAY, 9)));
    expect(starts(loaded)[9]).toBe(iso(dayPlus(MONDAY, 63), 10));
  });

  it('a new length named at a later one: every occurrence keeps its start and gets the length', async () => {
    const loaded = onCalendar([weekly()], LA);
    await edit(every({ recurrence_id: iso('2099-10-19', 9), end_iso: iso('2099-10-19', 9, 30) }));
    const all = occurrencesOf(loaded.calendar.items[0], '2099-10-01', '2100-01-01');
    expect(all.map((o) => o.start)).toEqual(Array.from({ length: 10 }, (_, i) => iso(dayPlus(MONDAY, 7 * i), 9)));
    expect(all.every((o) => o.end.endsWith('T09:30:00'))).toBe(true);
  });

  it('a series kept in another zone takes the time at the named occurrence\'s own moment and stays in its zone', async () => {
    // 09:00 in New York is 06:00 in Los Angeles; the user wants 07:00 on their clock.
    const loaded = onCalendar([weekly({ tzid: NEW_YORK })], LA);
    const run = await edit(every({ recurrence_id: iso('2099-10-19', 6), start_iso: iso('2099-10-19', 7) }));
    expect(run.failReason).toBeUndefined();
    expect(storedStart(loaded).timezone.tzid).toBe(NEW_YORK);
    expect(digits(storedStart(loaded))).toBe(iso(MONDAY, 10));
  });
});

describe('another day for every occurrence', () => {
  it.each([
    ['timed', () => weekly(), { recurrence_id: iso('2099-10-19', 9), start_iso: iso('2099-10-20', 9) }],
    ['timed, named at the first', () => weekly(), { recurrence_id: iso(MONDAY, 9), start_iso: iso('2099-10-06', 9) }],
    ['daily', () => weekly({ rule: 'FREQ=DAILY;COUNT=10' }), { recurrence_id: iso('2099-10-07', 9), start_iso: iso('2099-10-08', 9) }],
    ['all-day', () => allDay(), { recurrence_id: '2099-10-19', start_iso: '2099-10-20' }],
    ['made all-day on another day', () => weekly(), { recurrence_id: iso('2099-10-19', 9), all_day: true, start_iso: '2099-10-20', end_iso: '2099-10-21' }],
    // Monday 22:00 in Los Angeles is Tuesday 01:00 in New York.
    ['in the series\' own zone only', () => weekly({ tzid: NEW_YORK }), { recurrence_id: iso('2099-10-19', 6), start_iso: iso('2099-10-19', 22) }],
  ])('%s: refused as another repeat, with the app\'s own line in the chat', async (_what, series, args) => {
    note.textContent = '';
    appendSystemBubble.mockClear();
    const run = await refused([series()], every(args));
    expect(run.failReason).toBe(REPEAT_RULE_REFUSED.error);
    expect(appendSystemBubble).toHaveBeenCalledTimes(1);
    expect(note.textContent).toBe('Nothing was changed.');
  });

  it('with none named, the assistant is told to ask which ones, for a start and for an end', async () => {
    for (const args of [{ start_iso: iso('2099-10-19', 10) }, { end_iso: iso('2099-10-19', 11) }]) {
      const run = await refused([weekly()], every(args));
      expect(run.failReason).toContain(`on another date than its first occurrence (${iso(MONDAY, 9)}); ask the user whether they mean just that one`);
    }
  });

  it('a single event and one occurrence still move to another day', async () => {
    const one = onCalendar([weekly()], LA);
    const occurrence = await edit({ event_id: 'ser', edit_scope: 'this_only', recurrence_id: iso('2099-10-19', 9), start_iso: iso('2099-10-20', 9) });
    expect(occurrence.failReason).toBeUndefined();
    expect(starts(one)).toContain(iso('2099-10-20', 9));
    const single = onCalendar([lunch()], LA);
    expect((await edit({ event_id: 'one', start_iso: iso('2099-10-20', 12) })).failReason).toBeUndefined();
    expect(digits(storedStart(single, 'one'))).toBe(iso('2099-10-20', 12));
  });
});

describe('a new time for every occurrence, named at one that was moved on its own', () => {
  const moved = (over = {}) => weekly({ changed: [{ rid: at(LA, '2099-10-19', 9), start: at(LA, '2099-10-20', 14), end: at(LA, '2099-10-20', 15) }], ...over });

  it('is refused with the place the series has it at, and what to do instead', async () => {
    const run = await refused([moved()], every({ recurrence_id: iso('2099-10-20', 14), start_iso: iso('2099-10-20', 10) }));
    expect(run.failReason).toBe(`the occurrence named was moved on its own before (the series has it at ${iso('2099-10-19', 9)}), so a new time for every occurrence can't be named from it; name one that is at the series' usual time: its event_id, its start_iso as recurrence_id, and start_iso and end_iso on its own date. If none you can list is, don't try the others: tell the user that every meeting you can see was moved on its own, so the time of the series can't be changed here. For a new length only, leave out start_iso`);
  });

  it('also when the start only restates where it is now, or the series\' own place', async () => {
    for (const start_iso of [iso('2099-10-20', 14), iso('2099-10-19', 9)]) {
      expect((await refused([moved()], every({ recurrence_id: iso('2099-10-20', 14), start_iso }))).failReason).toContain('was moved on its own before');
    }
  });

  it('also when it was made all-day at the same midnight', async () => {
    const changed = [{ rid: at(LA, '2099-10-19', 0), start: dateOn('2099-10-19'), end: dateOn('2099-10-20') }];
    const run = await refused([weekly({ hour: 0, changed })], every({ recurrence_id: '2099-10-19', all_day: false, start_iso: iso('2099-10-19', 10), end_iso: iso('2099-10-19', 11) }));
    expect(run.failReason).toContain('was moved on its own before');
  });

  it('a new length alone is taken: it keeps its start, and every occurrence gets the length', async () => {
    const loaded = onCalendar([moved()], LA);
    const run = await edit(every({ recurrence_id: iso('2099-10-20', 14), end_iso: iso('2099-10-20', 14, 30) }));
    expect(run.failReason).toBeUndefined();
    const all = occurrencesOf(loaded.calendar.items[0], '2099-10-01', '2100-01-01');
    expect(all.find((o) => o.start === iso('2099-10-20', 14)).end).toBe(iso('2099-10-20', 14, 30));
    expect(all.find((o) => o.start === iso('2099-10-26', 9)).end).toBe(iso('2099-10-26', 9, 30));
  });

  it('one whose title alone was changed is at the series\' time and can be named', async () => {
    const changed = [{ rid: at(LA, '2099-10-19', 9), start: at(LA, '2099-10-19', 9), end: at(LA, '2099-10-19', 10), title: 'With Sam' }];
    const loaded = onCalendar([weekly({ changed })], LA);
    const run = await edit(every({ recurrence_id: iso('2099-10-19', 9), start_iso: iso('2099-10-19', 10) }));
    expect(run.failReason).toBeUndefined();
    expect(starts(loaded)).toEqual(Array.from({ length: 10 }, (_, i) => iso(dayPlus(MONDAY, 7 * i), 10)));
  });
});

describe('a new time for every occurrence with none named, the first one moved on its own', () => {
  const firstMoved = () => weekly({ changed: [{ rid: at(LA, MONDAY, 9), start: at(LA, MONDAY, 14), end: at(LA, MONDAY, 15) }] });

  it.each([
    ['its own time now', { start_iso: iso(MONDAY, 14) }, 14, '15:00:00'],
    ['its own time now, with a new end', { start_iso: iso(MONDAY, 14), end_iso: iso(MONDAY, 15, 30) }, 14, '15:30:00'],
    ['another time', { start_iso: iso(MONDAY, 11) }, 11, '12:00:00'],
  ])('%s is given to every one, and the card shows the series\' own time', async (_what, times, hour, end) => {
    const loaded = onCalendar([firstMoved()], LA);
    const run = await edit(every(times));
    expect(run.failReason).toBeUndefined();
    expect(timeChange(run.changes, 'Start')).toEqual({ from: await asCard(iso(MONDAY, 9)), to: await asCard(iso(MONDAY, hour)) });
    const all = occurrencesOf(loaded.calendar.items[0], '2099-10-01', '2100-12-01');
    expect(all.map((o) => o.start)).toEqual(Array.from({ length: 10 }, (_, i) => iso(dayPlus(MONDAY, 7 * i), hour)));
    expect(all.every((o) => o.end.endsWith(`T${end}`))).toBe(true);
  });

  it('a series at midnight whose first one was made all-day: all of them become all-day', async () => {
    const changed = [{ rid: at(LA, MONDAY, 0), start: dateOn(MONDAY), end: dateOn(dayPlus(MONDAY, 1)) }];
    const loaded = onCalendar([weekly({ hour: 0, changed })], LA);
    const run = await edit(every({ all_day: true, start_iso: MONDAY, end_iso: dayPlus(MONDAY, 1) }));
    expect(run.failReason).toBeUndefined();
    expect(run.card).toBeTruthy();
    expect(occurrencesOf(loaded.calendar.items[0], '2099-10-01', '2100-01-01').every((o) => o.isDate)).toBe(true);
  });
});

describe('an occurrence the series has at another time of day', () => {
  const ADDED = '2099-10-21';
  const withAdded = (date, over = {}) => {
    const series = weekly(over);
    series.recurrenceInfo.appendRecurrenceItem(recurrenceDate('RDATE', date));
    return series;
  };
  const OWN_TIME = /^the occurrence named is at another time of day than the series, so .* name one that is at the series' usual time/;

  it.each([['later', 16], ['much earlier', 5]])('an added date with its own time is refused, the new time %s', async (_what, hour) => {
    const run = await refused([withAdded(at(LA, ADDED, 15))], every({ recurrence_id: iso(ADDED, 15), start_iso: iso(ADDED, hour) }));
    expect(run.failReason).toMatch(OWN_TIME);
  });

  it('also when it comes first and none is named', async () => {
    const run = await refused([withAdded(at(LA, '2099-10-07', 15), { exdates: [at(LA, MONDAY, 9)] })], every({ start_iso: iso('2099-10-07', 16) }));
    expect(run.failReason).toMatch(OWN_TIME);
  });

  it('an added date at the series\' time stands for every one, also across a clock change', async () => {
    const loaded = onCalendar([withAdded(at(LA, '2099-12-02', 9))], LA);
    expect((await edit(every({ recurrence_id: iso('2099-12-02', 9), start_iso: iso('2099-12-02', 10) }))).failReason).toBeUndefined();
    const days = [...Array.from({ length: 10 }, (_, i) => dayPlus(MONDAY, 7 * i)), '2099-12-02'].sort();
    expect(starts(loaded).sort()).toEqual(days.map((day) => iso(day, 10)));
  });

  it('a new length alone is taken there', async () => {
    onCalendar([withAdded(at(LA, ADDED, 15))], LA);
    expect((await edit(every({ recurrence_id: iso(ADDED, 15), end_iso: iso(ADDED, 15, 30) }))).failReason).toBeUndefined();
  });
});

describe('a time zone given with a new start is stored', () => {
  it('for every occurrence: the series goes on by that zone\'s clock, and the card names both zones', async () => {
    const loaded = onCalendar([weekly()], LA);
    const run = await edit(every({ recurrence_id: iso('2099-10-19', 9), start_iso: iso('2099-10-19', 10), timezone: NEW_YORK }));
    expect(cardChange(run.changes, 'Time zone')).toEqual({ from: LA, to: NEW_YORK });
    expect(timeChange(run.changes, 'Start').to).toBe(await asCard(iso('2099-10-19', 7)));
    expect(storedStart(loaded).timezone.tzid).toBe(NEW_YORK);
    expect(occurrencesOf(loaded.calendar.items[0], '2099-10-01', '2100-01-01').every((o) => o.start.endsWith('T10:00:00') && o.end.endsWith('T11:00:00'))).toBe(true);
  });

  it('for one event and for one occurrence', async () => {
    const single = onCalendar([lunch()], LA);
    const run = await edit({ event_id: 'one', start_iso: iso('2099-10-19', 12), timezone: NEW_YORK });
    expect(cardChange(run.changes, 'Time zone')).toEqual({ from: LA, to: NEW_YORK });
    const [event] = single.calendar.items;
    expect([event.startDate.timezone.tzid, digits(event.startDate), event.endDate.timezone.tzid, digits(event.endDate)])
      .toEqual([NEW_YORK, iso('2099-10-19', 12), NEW_YORK, iso('2099-10-19', 13)]);

    const series = onCalendar([weekly()], LA);
    await edit({ event_id: 'ser', edit_scope: 'this_only', recurrence_id: iso('2099-10-19', 9), start_iso: iso('2099-10-19', 14), end_iso: iso('2099-10-19', 16), timezone: NEW_YORK });
    const one = occurrencesOf(series.calendar.items[0], '2099-10-19', '2099-10-20')[0];
    expect([one.tzid, one.start, one.end]).toEqual([NEW_YORK, iso('2099-10-19', 14), iso('2099-10-19', 16)]);
    expect(storedStart(series).timezone.tzid).toBe(LA);
  });

  it('also when the start is the same moment there', async () => {
    const loaded = onCalendar([weekly()], LA);
    const run = await edit(every({ recurrence_id: iso('2099-10-19', 9), start_iso: iso('2099-10-19', 12), timezone: NEW_YORK }));
    expect(cardChange(run.changes, 'Time zone')).toEqual({ from: LA, to: NEW_YORK });
    expect(timeChange(run.changes, 'Start')).toBeNull();
    expect([storedStart(loaded).timezone.tzid, digits(storedStart(loaded))]).toEqual([NEW_YORK, iso(MONDAY, 12)]);
  });

  it('also for one event, when the start is the same moment there', async () => {
    const loaded = onCalendar([lunch()], LA);
    const held = loaded.calendar.items[0].startDate.nativeTime;
    const run = await edit({ event_id: 'one', start_iso: iso('2099-10-19', loaded.calendar.items[0].startDate.hour + 3), timezone: NEW_YORK });
    expect(cardChange(run.changes, 'Time zone')).toEqual({ from: LA, to: NEW_YORK });
    const { startDate } = loaded.calendar.items[0];
    expect([startDate.timezone.tzid, startDate.nativeTime]).toEqual([NEW_YORK, held]);
  });

  it('for every one, with a new end on that zone\'s clock', async () => {
    const loaded = onCalendar([weekly()], LA);
    const run = await edit(every({ recurrence_id: iso('2099-10-19', 9), start_iso: iso('2099-10-19', 14), end_iso: iso('2099-10-19', 16), timezone: NEW_YORK }));
    expect(run.failReason).toBeUndefined();
    expect(timeChange(run.changes, 'End')).toEqual({ from: await asCard(iso('2099-10-19', 10)), to: await asCard(iso('2099-10-19', 13)) });
    const all = occurrencesOf(loaded.calendar.items[0], '2099-10-01', '2100-01-01');
    expect(all.length).toBeGreaterThan(5);
    expect(all.every((o) => o.tzid === NEW_YORK && o.start.endsWith('T14:00:00') && o.end.endsWith('T16:00:00'))).toBe(true);
  });

  // One occurrence put in New York on its own is still at the series' moment.
  const inNewYork = (over = {}) => ({ rid: at(LA, '2099-10-19', 9), start: at(NEW_YORK, '2099-10-19', 12), end: at(NEW_YORK, '2099-10-19', 13), ...over });

  it('for one occurrence, and then for every one named at it with the same times', async () => {
    const loaded = onCalendar([weekly()], LA);
    const times = { event_id: 'ser', recurrence_id: iso('2099-10-19', 9), start_iso: iso('2099-10-19', 12), timezone: NEW_YORK };
    expect((await edit({ ...times, edit_scope: 'this_only' })).failReason).toBeUndefined();
    expect(occurrencesOf(loaded.calendar.items[0], '2099-10-19', '2099-10-20').map((o) => [o.tzid, o.start])).toEqual([[NEW_YORK, iso('2099-10-19', 12)]]);
    expect(storedStart(loaded).timezone.tzid).toBe(LA);
    const run = await edit({ ...times, edit_scope: 'all' });
    expect(run.failReason).toBeUndefined();
    expect(cardChange(run.changes, 'Time zone')).toEqual({ from: LA, to: NEW_YORK });
    expect([storedStart(loaded).timezone.tzid, digits(storedStart(loaded))]).toEqual([NEW_YORK, iso(MONDAY, 12)]);
  });

  it('not when the series\' own start and zone are repeated at an occurrence in another zone: it stays as it was changed', async () => {
    const loaded = onCalendar([weekly({ changed: [inNewYork()] })], LA);
    const run = await edit(every({ recurrence_id: iso('2099-10-19', 9), start_iso: iso('2099-10-19', 9), timezone: LA, title: 'Check-in' }));
    expect(run.failReason).toBeUndefined();
    expect(loaded.calendar.items[0].title).toBe('Check-in');
    expect(occurrencesOf(loaded.calendar.items[0], '2099-10-19', '2099-10-20').map((o) => o.tzid)).toEqual([NEW_YORK]);
    expect(storedStart(loaded).timezone.tzid).toBe(LA);
  });

  describe('named at an occurrence in another zone that has its own length', () => {
    const longer = () => weekly({ changed: [inNewYork({ end: at(NEW_YORK, '2099-10-19', 14) })] });
    const named = (args) => every({ recurrence_id: iso('2099-10-19', 9), ...args });
    const all = (loaded) => occurrencesOf(loaded.calendar.items[0], '2099-10-01', '2100-01-01');

    it.each([['no zone', {}], ['the series\' zone', { timezone: LA }]])('its times repeated with a new title and %s: every length stays', async (_what, zone) => {
      const loaded = onCalendar([longer()], LA);
      const run = await edit(named({ title: 'Check-in', start_iso: iso('2099-10-19', 9), end_iso: iso('2099-10-19', 11), ...zone }));
      expect(run.failReason).toBeUndefined();
      expect(run.changes).not.toMatch(/Start time|End time|Time zone/);
      expect(loaded.calendar.items[0].title).toBe('Check-in');
      expect(all(loaded).filter((o) => o.tzid === LA).every((o) => o.end.endsWith('T10:00:00'))).toBe(true);
      expect(all(loaded).filter((o) => o.tzid === NEW_YORK).map((o) => o.end)).toEqual([iso('2099-10-19', 14)]);
    });

    it.each([['no zone', {}], ['the series\' zone', { timezone: LA }]])('its start repeated with the series\' end and %s: it gets that end too', async (_what, zone) => {
      const loaded = onCalendar([longer()], LA);
      const run = await edit(named({ start_iso: iso('2099-10-19', 9), end_iso: iso('2099-10-19', 10), ...zone }));
      expect(timeChange(run.changes, 'End')).toEqual({ from: await asCard(iso('2099-10-19', 11)), to: await asCard(iso('2099-10-19', 10)) });
      expect(all(loaded).filter((o) => o.tzid === NEW_YORK).map((o) => o.end)).toEqual([iso('2099-10-19', 13)]);
    });

    it('a new start: the card shows its own end as the old one', async () => {
      const loaded = onCalendar([longer()], LA);
      const run = await edit(named({ start_iso: iso('2099-10-19', 11) }));
      expect(field(run.header, 'End')).toBe(await asCard(iso('2099-10-19', 11)));
      expect(timeChange(run.changes, 'End')).toEqual({ from: await asCard(iso('2099-10-19', 11)), to: await asCard(iso('2099-10-19', 12)) });
      expect(all(loaded).every((o) => o.start.endsWith('T11:00:00') && o.end.endsWith('T12:00:00') && o.tzid === LA)).toBe(true);
    });

    it('its start and zone given for every one: the card names both zones and its own end as the old one', async () => {
      const loaded = onCalendar([longer()], LA);
      const run = await edit(named({ start_iso: iso('2099-10-19', 12), timezone: NEW_YORK }));
      expect(cardChange(run.changes, 'Time zone')).toEqual({ from: LA, to: NEW_YORK });
      expect(timeChange(run.changes, 'End')).toEqual({ from: await asCard(iso('2099-10-19', 11)), to: await asCard(iso('2099-10-19', 10)) });
      expect(all(loaded).every((o) => o.start.endsWith('T12:00:00') && o.end.endsWith('T13:00:00') && o.tzid === NEW_YORK)).toBe(true);
    });
  });

  it('a start as the read tool prints it in the night the clocks go back keeps its moment', async () => {
    // 1 November 2099, 01:30 the second time in Los Angeles (UTC-8) is 04:30 in New York; by the first it is 03:30.
    for (const [offset, hour] of [['UTC-7', 3], ['UTC-8', 4]]) {
      const loaded = onCalendar([fakeEvent({ id: 'one', title: 'Lunch', startDate: at(LA, '2099-11-01', 20), endDate: at(LA, '2099-11-01', 21) })], LA);
      const run = await edit({ event_id: 'one', start_iso: `${iso('2099-11-01', 1, 30)} (${offset})`, timezone: NEW_YORK });
      expect(run.failReason).toBeUndefined();
      const start = storedStart(loaded, 'one');
      expect([start.timezone.tzid, digits(start)]).toEqual([NEW_YORK, iso('2099-11-01', hour, 30)]);
    }
  });

  it('that printed start repeated with the series\' own zone is no new start: only the title changes', async () => {
    const changed = [{ rid: at(LA, '2099-11-08', 1, 30), start: at(LA, '2099-11-08', 5), end: at(LA, '2099-11-08', 6) }];
    const loaded = onCalendar([weekly({ day: '2099-11-01', hour: 1, minute: 30, rule: 'FREQ=WEEKLY;COUNT=4', changed })], LA);
    const run = await edit(every({ start_iso: `${iso('2099-11-01', 1, 30)} (UTC-8)`, timezone: LA, title: 'Check-in' }));
    expect(run.failReason).toBeUndefined();
    expect(loaded.calendar.items[0].title).toBe('Check-in');
    expect(starts(loaded, '2099-11-08', '2099-11-09')).toEqual([iso('2099-11-08', 5)]);
  });

  it('not for a series that repeats at set hours, also at the same moment', async () => {
    const run = await refused([weekly({ rule: 'FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;COUNT=10' })], every({ start_iso: iso(MONDAY, 12), timezone: NEW_YORK }));
    expect(run.failReason).toContain('repeats at set hours');
  });

  it('an all-day event given a time in a zone: the card names the user\'s and that one', async () => {
    const loaded = onCalendar([fakeEvent({ id: 'one', title: 'Trip', startDate: dateOn('2099-10-19'), endDate: dateOn('2099-10-20') })], LA);
    const times = { event_id: 'one', all_day: false, start_iso: iso('2099-10-19', 12), end_iso: iso('2099-10-19', 13) };
    expect((await edit(times, { confirm: false })).changes).not.toContain('Time zone');
    expect(cardChange((await edit({ ...times, timezone: NEW_YORK })).changes, 'Time zone')).toEqual({ from: LA, to: NEW_YORK });
    expect(storedStart(loaded, 'one').timezone.tzid).toBe(NEW_YORK);
  });

  it('without a zone, or with the event\'s own, the event stays in its zone and the card names none', async () => {
    for (const timezone of [undefined, NEW_YORK]) {
      const loaded = onCalendar([weekly({ tzid: NEW_YORK, hour: 12 })], LA);
      const start_iso = iso('2099-10-19', timezone ? 13 : 10);
      const run = await edit(every({ recurrence_id: iso('2099-10-19', 9), start_iso, ...(timezone ? { timezone } : {}) }));
      expect(run.changes).not.toContain('Time zone');
      expect([storedStart(loaded).timezone.tzid, digits(storedStart(loaded))]).toEqual([NEW_YORK, iso(MONDAY, 13)]);
    }
  });

  it('an event with no zone stays without one when the user\'s own is named, and takes another', async () => {
    const own = onCalendar([lunch('floating')], LA);
    const run = await edit({ event_id: 'one', start_iso: iso('2099-10-19', 13), timezone: LA });
    expect(run.changes).not.toContain('Time zone');
    expect([storedStart(own, 'one').timezone.tzid, digits(storedStart(own, 'one'))]).toEqual(['floating', iso('2099-10-19', 13)]);
    const other = onCalendar([lunch('floating')], LA);
    expect(cardChange((await edit({ event_id: 'one', start_iso: iso('2099-10-19', 13), timezone: NEW_YORK })).changes, 'Time zone')).toEqual({ from: LA, to: NEW_YORK });
    expect(storedStart(other, 'one').timezone.tzid).toBe(NEW_YORK);
  });

  it('an all-day event has no zone to store', async () => {
    const loaded = onCalendar([allDay()], LA);
    const run = await edit({ event_id: 'ser', edit_scope: 'this_only', recurrence_id: '2099-10-19', start_iso: '2099-10-20', timezone: NEW_YORK });
    expect(run.failReason).toBeUndefined();
    expect(run.changes).not.toContain('Time zone');
    expect(occurrencesOf(loaded.calendar.items[0], '2099-10-20', '2099-10-21')[0].isDate).toBe(true);
  });

  it('an all-day series given its own dates, a zone and a new title gets the title, and its excluded date stays', async () => {
    const series = allDay();
    series.recurrenceInfo.appendRecurrenceItem(recurrenceDate('EXDATE', dateOn('2099-10-26')));
    const loaded = onCalendar([series], LA);
    const run = await edit(every({ recurrence_id: '2099-10-19', start_iso: '2099-10-19', end_iso: '2099-10-20', timezone: NEW_YORK, title: 'Retreat' }));
    expect(run.failReason).toBeUndefined();
    expect(run.changes).not.toContain('will be reset');
    expect(loaded.calendar.items[0].title).toBe('Retreat');
    expect(occurrencesOf(loaded.calendar.items[0], '2099-10-26', '2099-10-27')).toEqual([]);
  });

  it('its own zone with its own start is no change, and no zone is asked for', async () => {
    onCalendar([weekly()], LA);
    const run = await edit(every({ recurrence_id: iso('2099-10-19', 9), start_iso: iso('2099-10-19', 9), timezone: LA }));
    expect(run.card).toBeNull();
    expect(run.result.result).toMatch(/^Nothing changed: the event already has every time/);
  });

  it('a zone alone changes nothing, and the assistant is told what is missing', async () => {
    const loaded = onCalendar([weekly()], LA);
    const run = await edit(every({ recurrence_id: iso('2099-10-19', 9), timezone: NEW_YORK }));
    expect(run.card).toBeNull();
    expect(run.result).toEqual({ ok: true, result: expect.stringMatching(/^Nothing changed: a time zone changes an event only together with a new start.*timezone and start_iso/) });
    expect(loaded.modifications).toEqual([]);
  });

  it('a new end alone is read in the zone named, and the event stays in its own', async () => {
    const loaded = onCalendar([weekly()], LA);
    const run = await edit(every({ recurrence_id: iso('2099-10-19', 9), end_iso: iso('2099-10-19', 14), timezone: NEW_YORK }));
    expect(run.changes).not.toContain('Time zone');
    expect(timeChange(run.changes, 'End').to).toBe(await asCard(iso('2099-10-19', 11)));
    expect(storedStart(loaded).timezone.tzid).toBe(LA);
  });

  it('a series is never put in a zone where it is on another date', async () => {
    // Monday 16:00 in Los Angeles; 10:00 on Tuesday in Sydney is Monday 16:00 there.
    const run = await refused([weekly({ hour: 14 })], every({ recurrence_id: iso('2099-10-19', 14), start_iso: iso('2099-10-20', 10), timezone: SYDNEY }));
    expect(run.failReason).toBe(`put in the time zone ${SYDNEY}, this repeating event would be on other dates; to give it this time in its own time zone, leave out timezone and pass start_iso and end_iso in the user's own time zone, and tell the user that the series stays in ${LA} time, so its time in ${SYDNEY} shifts whenever the clocks change in only one of the two`);
    // Without the zone, the same moment is taken.
    const loaded = onCalendar([weekly({ hour: 14 })], LA);
    expect((await edit(every({ recurrence_id: iso('2099-10-19', 14), start_iso: iso('2099-10-19', 16) }))).failReason).toBeUndefined();
    expect(digits(storedStart(loaded))).toBe(iso(MONDAY, 16));
  });

  it('one occurrence and a single event take a zone where they are on another date', async () => {
    const loaded = onCalendar([lunch()], LA);
    expect((await edit({ event_id: 'one', start_iso: iso('2099-10-20', 10), timezone: SYDNEY })).failReason).toBeUndefined();
    expect([storedStart(loaded, 'one').timezone.tzid, digits(storedStart(loaded, 'one'))]).toEqual([SYDNEY, iso('2099-10-20', 10)]);
  });
});

describe('a series put in another zone keeps its last, excluded and added dates by the clock', () => {
  // The two are 18 hours apart until Los Angeles changes its clocks on 1
  // November 2099, and 19 after it.
  const untilLast = (tzid, day, hour) => {
    const last = at(tzid, day, hour);
    const d = new Date(last.nativeTime / 1000).toISOString();
    return d.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  };

  it.each([
    [SYDNEY, LA, 20, 4],
    [LA, SYDNEY, 4, 20],
  ])('from %s to %s: the last occurrence stays, an excluded date stays out, an added one stays in', async (from, to, hour, newHour) => {
    const lastDay = dayPlus(MONDAY, 77);
    const series = weekly({ tzid: from, hour, rule: `FREQ=WEEKLY;BYDAY=MO;UNTIL=${untilLast(from, lastDay, hour)}` });
    series.recurrenceInfo.appendRecurrenceItem(recurrenceDate('RDATE', at(from, '2099-12-02', hour)));
    const loaded = onCalendar([series], LA);
    const firstOnClock = new Date(at(from, MONDAY, hour).nativeTime / 1000);
    const p = (n) => String(n).padStart(2, '0');
    const rid = `${firstOnClock.getFullYear()}-${p(firstOnClock.getMonth() + 1)}-${p(firstOnClock.getDate())}T${p(firstOnClock.getHours())}:00:00`;
    const excluded = new Date(at(from, dayPlus(MONDAY, 42), hour).nativeTime / 1000);
    const exdate = `${excluded.getFullYear()}-${p(excluded.getMonth() + 1)}-${p(excluded.getDate())}T${p(excluded.getHours())}:00:00`;
    const res = await loaded.api.modifyCalendarEvent({ event_id: 'ser', calendar_id: 'cal1', edit_scope: 'all', recurrence_id: rid, start_iso: iso(MONDAY, newHour), timezone: to, exdates_add: [exdate] });
    expect(res, res.error).toMatchObject({ ok: true });
    const expected = [...Array.from({ length: 12 }, (_, i) => dayPlus(MONDAY, 7 * i)).filter((_, i) => i !== 6), '2099-12-02'].sort();
    expect(starts(loaded).sort()).toEqual(expected.map((day) => iso(day, newHour)));
    expect(storedStart(loaded).timezone.tzid).toBe(to);
  });
});

describe('a series with no zone put in one', () => {
  it('keeps its last and added dates by the clock, and its end is stored in UTC', async () => {
    const lastDay = dayPlus(MONDAY, 77);
    const series = weekly({ tzid: 'floating', rule: `FREQ=WEEKLY;BYDAY=MO;UNTIL=${lastDay.replace(/-/g, '')}T090000` });
    series.recurrenceInfo.appendRecurrenceItem(recurrenceDate('RDATE', at('floating', '2099-12-02', 9)));
    const loaded = onCalendar([series], LA);
    const run = await edit(every({ start_iso: iso(MONDAY, 12), timezone: NEW_YORK }));
    expect(run.failReason).toBeUndefined();
    const expected = [...Array.from({ length: 12 }, (_, i) => dayPlus(MONDAY, 7 * i)), '2099-12-02'].sort();
    expect(starts(loaded).sort()).toEqual(expected.map((day) => iso(day, 12)));
    expect(storedStart(loaded).timezone.tzid).toBe(NEW_YORK);
    const rule = loaded.calendar.items[0].recurrenceInfo.getRecurrenceItems().find((r) => /FREQ/.test(r.icalProperty?.value));
    expect(rule.icalProperty.value).toMatch(/UNTIL=\d{8}T170000Z/);
  });
});

function allDay() {
  const series = seriesOf({ tzid: LA, day: MONDAY, title: 'Offsite', rule: 'FREQ=WEEKLY;BYDAY=MO;COUNT=10' });
  const ev = fakeEvent({ id: 'ser', title: 'Offsite', startDate: dateOn(MONDAY), endDate: dateOn(dayPlus(MONDAY, 1)) });
  ev.recurrenceInfo = series.recurrenceInfo.clone(ev);
  return ev;
}

function lunch(tzid = LA) {
  return fakeEvent({ id: 'one', title: 'Lunch', startDate: at(tzid, '2099-10-19', 12), endDate: at(tzid, '2099-10-19', 13) });
}
