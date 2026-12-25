/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// readWeekdayCases.js: calendar_event_read names the weekday of an event's
// start, its end and a series' last day, each the weekday of the date it
// prints beside it, read by the event and by the start. Shared by the test
// files west and east of UTC, which hold the mocks and the user's zone.

import { describe, it, expect } from 'vitest';
import { onCalendar, seriesOf, iso, dayPlus, field, readSeries, readOccurrence } from './seriesEditFlow.js';
import { at, dateOn } from './nativeCalendarDates.js';
import { fakeEvent, fakeRecurrenceInfo, recurrenceItem } from './calendarBridgeHarness.js';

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

export function readWeekdayCases(tzid) {
  // The user's clock at `hour` on day `n`, as a rule's UTC bound writes it.
  const utc = (n, hour) => new Date(at(tzid, day(n), hour).nativeTime / 1000).toISOString().replace(/[-:]|\.\d+/g, '');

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
