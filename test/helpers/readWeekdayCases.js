/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// readWeekdayCases.js: calendar_event_read names the weekday of an event's
// start, its end and a series' last day, each the weekday of the date it
// prints beside it, read by the event and by the start, and, for a series with
// an end, the date it would have had next. Shared by the test files west and
// east of UTC, which hold the mocks and the user's zone.

import { describe, it, expect } from 'vitest';
import { onCalendar, seriesOf, iso, dayPlus, field, readSeries, readOccurrence } from './seriesEditFlow.js';
import { at, dateOn } from './nativeCalendarDates.js';
import { fakeEvent, fakeRecurrenceInfo, recurrenceDate, recurrenceItem } from './calendarBridgeHarness.js';

const day = (n) => dayPlus(new Date().toISOString().slice(0, 10), 30 + n);
const compact = (d) => d.replaceAll('-', '');
const weekday = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long' });
const NAMES = ['start_weekday', 'end_weekday', 'until_weekday'];

// The weekdays shown are those of the days given, and of the dates printed.
function shows({ text }, startDay, endDay, lastDay) {
  expect([field(text, 'start_iso').slice(0, 10), field(text, 'end_iso').slice(0, 10)]).toEqual([startDay, endDay]);
  expect(NAMES.map((name) => field(text, name))).toEqual([startDay, endDay, lastDay].map((d) => (d ? weekday(d) : null)));
  if (lastDay) expect(JSON.parse(field(text, 'recurrence')).until).toBe(lastDay);
}

const nextOf = ({ text }) => [field(text, 'next_date_after_series_end'), field(text, 'next_weekday_after_series_end')];

export function readWeekdayCases(tzid) {
  // The user's clock at `hour` on day `n`, as a rule's UTC bound writes it.
  const utc = (n, hour) => new Date(at(tzid, day(n), hour).nativeTime / 1000).toISOString().replace(/[-:]|\.\d+/g, '');

  describe(`calendar_event_read names the date after a series' end, the user in ${tzid}`, () => {
    // 5 October 2099 is a Monday; the clocks change in both zones that autumn.
    const MONDAY = '2099-10-05';
    const instant = (d, hour, zone = tzid) => new Date(at(zone, d, hour).nativeTime / 1000).toISOString().replace(/[-:]|\.\d+/g, '');
    const timed = (rule, over = {}) => seriesOf({ tzid, day: MONDAY, hour: 9, rule, ...over });
    const allDay = (rule) => {
      const series = fakeEvent({ id: 'ser', title: 'Fair', startDate: dateOn(MONDAY), endDate: dateOn(dayPlus(MONDAY, 1)) });
      series.recurrenceInfo = fakeRecurrenceInfo([recurrenceItem('RRULE', rule)]);
      series.recurrenceInfo.item = series;
      return series;
    };

    it.each([
      ['weekly, ended the day before the next', () => timed(`FREQ=WEEKLY;UNTIL=${instant('2099-11-15', 23)}`), '2099-11-16'],
      ['weekly, ended on a meeting\'s day', () => timed(`FREQ=WEEKLY;UNTIL=${instant('2099-11-16', 9)}`), '2099-11-23'],
      ['weekly, ended on a meeting\'s day before its time', () => timed(`FREQ=WEEKLY;UNTIL=${instant('2099-11-16', 8)}`), '2099-11-16'],
      ['every two weeks', () => timed(`FREQ=WEEKLY;INTERVAL=2;UNTIL=${instant('2099-11-01', 23)}`), '2099-11-02'],
      ['every two weeks, ended in the week between', () => timed(`FREQ=WEEKLY;INTERVAL=2;UNTIL=${instant('2099-11-10', 23)}`), '2099-11-16'],
      ['on the third Monday', () => timed(`FREQ=MONTHLY;BYDAY=3MO;UNTIL=${instant('2099-12-20', 23)}`, { day: '2099-10-19' }), '2099-12-21'],
      ['on several weekdays', () => timed(`FREQ=WEEKLY;BYDAY=MO,WE,FR;UNTIL=${instant('2099-11-17', 23)}`), '2099-11-18'],
      ['by count', () => timed('FREQ=WEEKLY;COUNT=6'), '2099-11-16'],
      ['by count, on several weekdays', () => timed('FREQ=WEEKLY;BYDAY=MO,WE;COUNT=5'), '2099-10-21'],
      ['early in the day', () => timed(`FREQ=WEEKLY;UNTIL=${instant('2099-11-15', 23)}`, { hour: 1 }), '2099-11-16'],
      ['late in the day', () => timed(`FREQ=WEEKLY;UNTIL=${instant('2099-11-15', 23)}`, { hour: 23 }), '2099-11-16'],
      ['with no zone', () => timed('FREQ=WEEKLY;UNTIL=20991115T235959', { tzid: 'floating' }), '2099-11-16'],
      ['all-day, ended the day before the next', () => allDay('FREQ=WEEKLY;UNTIL=20991115'), '2099-11-16'],
      ['all-day, ended on its own day', () => allDay('FREQ=WEEKLY;UNTIL=20991116'), '2099-11-23'],
      ['every year, ended just within a hundred years', () => timed('FREQ=YEARLY;COUNT=99'), '2198-10-05'],
      ['all-day, by count', () => allDay('FREQ=DAILY;COUNT=3'), '2099-10-08'],
    ])('%s', async (_what, series, next) => {
      onCalendar([series()], tzid);
      const read = await readSeries();
      expect(nextOf(read)).toEqual([next, weekday(next)]);
      expect(nextOf(await readOccurrence(read.start_iso))).toEqual([next, weekday(next)]);
    });

    it('on the user\'s clock, for a series kept in another zone', async () => {
      // 20:00 in Los Angeles is the next day in Sydney; 08:00 in Sydney the day before in Los Angeles.
      const [zone, hour, shift] = tzid === 'Australia/Sydney' ? ['America/Los_Angeles', 20, 1] : ['Australia/Sydney', 8, -1];
      onCalendar([seriesOf({ tzid: zone, day: MONDAY, hour, rule: `FREQ=WEEKLY;UNTIL=${instant('2099-11-15', 23, zone)}` })], tzid);
      expect(nextOf(await readSeries())[0]).toBe(dayPlus('2099-11-16', shift));
    });

    it('a skipped or moved occurrence before the end changes nothing', async () => {
      const series = timed(`FREQ=WEEKLY;UNTIL=${instant('2099-11-15', 23)}`, {
        changed: [{ rid: at(tzid, '2099-11-09', 9), start: at(tzid, '2099-11-20', 9), end: at(tzid, '2099-11-20', 10) }],
      });
      series.recurrenceInfo.appendRecurrenceItem(recurrenceDate('EXDATE', at(tzid, '2099-11-02', 9)));
      onCalendar([series], tzid);
      expect(nextOf(await readSeries())).toEqual(['2099-11-16', 'Monday']);
    });

    it.each([
      ['a series with no end', () => timed('FREQ=WEEKLY')],
      ['a series with more than one rule', () => {
        const series = timed(`FREQ=WEEKLY;UNTIL=${instant('2099-11-15', 23)}`);
        series.recurrenceInfo.appendRecurrenceItem(recurrenceItem('RRULE', 'FREQ=MONTHLY;COUNT=3'));
        return series;
      }],
      ['a series that ends more than a hundred years after its start', () => timed('FREQ=YEARLY;COUNT=101')],
      ['a rule with both a count and an end date, the end date reached first', () => timed(`FREQ=WEEKLY;COUNT=10;UNTIL=${instant('2099-11-15', 23)}`)],
      ['a rule with both, the count reached first', () => timed(`FREQ=WEEKLY;UNTIL=${instant('2099-11-15', 23)};COUNT=3`)],
      ['a series that ends in the year 9999', () => timed('FREQ=WEEKLY;UNTIL=99991231T235959Z')],
      ['a series of a million meetings', () => timed('FREQ=DAILY;COUNT=1000000')],
      ['a rule finer than a day', () => timed(`FREQ=HOURLY;UNTIL=${instant(MONDAY, 12)}`)],
      ['an event that does not repeat', () => fakeEvent({ id: 'ser', title: 'Lunch', startDate: at(tzid, MONDAY, 12), endDate: at(tzid, MONDAY, 13) })],
    ])('not for %s', async (_what, event) => {
      onCalendar([event()], tzid);
      const read = await readSeries();
      expect(read.text).not.toContain('after_series_end');
      expect((await readOccurrence(read.start_iso)).text).not.toContain('after_series_end');
    });

    // Thunderbird would go through every meeting up to that end, so the rule must not even be built.
    it.each([
      ['a series with an end soon after its start', `FREQ=WEEKLY;UNTIL=${instant('2099-11-15', 23)}`, true],
      ['one that ends on a date more than a hundred years after its start', 'FREQ=WEEKLY;UNTIL=22500101T235959Z', false],
    ])('expands %s: %s', async (_what, rule, expands) => {
      const { ctx } = onCalendar([timed(rule)], tzid);
      const { Cc } = ctx;
      let built = 0;
      ctx.Cc = new Proxy({}, { get: (_t, key) => { if (key === '@mozilla.org/calendar/recurrence-rule;1') built += 1; return Cc[key]; } });
      expect(nextOf(await readOccurrence(iso(MONDAY, 9)))[0]).toBe(expands ? '2099-11-16' : null);
      expect(built > 0).toBe(expands);
    });

    it('not when Thunderbird fails to expand the rule, and the event is still read', async () => {
      const { ctx } = onCalendar([timed('FREQ=WEEKLY;COUNT=2')], tzid);
      const { Cc } = ctx;
      ctx.Cc = new Proxy({}, { get: (_t, key) => (key === '@mozilla.org/calendar/recurrence-rule;1' ? { createInstance: () => { throw new Error('not supported'); } } : Cc[key]) });
      for (const read of [await readSeries(), await readOccurrence(iso(MONDAY, 9))]) {
        expect(read.start_iso).toBe(iso(MONDAY, 9));
        expect(read.text).not.toContain('after_series_end');
      }
    });
  });

  describe(`calendar_event_read prints an event's notes, the user in ${tzid}`, () => {
    const lunch = (notes) => fakeEvent({ id: 'ser', title: 'Lunch', startDate: at(tzid, day(0), 12), endDate: at(tzid, day(0), 13), properties: notes === undefined ? {} : { DESCRIPTION: notes } });
    it('read by its event_id and by its start', async () => {
      onCalendar([lunch('Bring the plans.\nJoin: https://example.com/room')], tzid);
      const read = await readSeries();
      for (const { text } of [read, await readOccurrence(read.start_iso)]) {
        expect(text).toContain('description: Bring the plans.\nJoin: https://example.com/room');
      }
    });
    it.each([['no notes', undefined], ['empty notes', ''], ['blank notes', ' \n']])('and no line for %s', async (_what, notes) => {
      onCalendar([lunch(notes)], tzid);
      const read = await readSeries();
      for (const { text } of [read, await readOccurrence(read.start_iso)]) expect(text).not.toContain('description');
    });
  });

  describe(`calendar_event_read names the weekdays, the user in ${tzid}`, () => {
    // Early and late, so that the day in UTC is another one on either side of it.
    for (const hour of [1, 23]) {
      it(`of a series at ${hour}:00 for two hours whose last day is stored with a time`, async () => {
        const series = () => seriesOf({ tzid, day: day(0), hour, hours: 2, rule: `FREQ=DAILY;UNTIL=${utc(4, hour)}` });
        const endsOn = hour === 23 ? 1 : 0;
        onCalendar([series()], tzid);
        shows(await readSeries(), day(0), day(endsOn), day(4));
        shows(await readOccurrence(iso(day(2), hour)), day(2), day(2 + endsOn), day(4));
      });
    }

    it('of an all-day series by its own dates', async () => {
      const series = fakeEvent({ id: 'ser', title: 'Fair', startDate: dateOn(day(0)), endDate: dateOn(day(2)) });
      series.recurrenceInfo = fakeRecurrenceInfo([recurrenceItem('RRULE', `FREQ=WEEKLY;UNTIL=${compact(day(14))}`)]);
      series.recurrenceInfo.item = series;
      onCalendar([series], tzid);
      shows(await readSeries(), day(0), day(2), day(14));
      shows(await readOccurrence(`${day(7)}T00:00:00`), day(7), day(9), day(14));
    });

    it('and of no last day where there is none', async () => {
      onCalendar([seriesOf({ tzid, day: day(0), hour: 10 })], tzid);
      shows(await readSeries(), day(0), day(0), null);
      onCalendar([fakeEvent({ id: 'ser', title: 'Holiday', startDate: dateOn(day(0)), endDate: dateOn(day(1)) })], tzid);
      shows(await readSeries(), day(0), day(1), null);
    });
  });
}
