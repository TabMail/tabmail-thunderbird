/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// calendarUnreadNamed.test.js — a calendar that could not be read is named in the assistant's answer, never taken for
// one with no events (#466), and a calendar is read whole. Every case runs the tools on the real bridge.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { CAL_ERRORS, fakeDateTime, fakeEvent, fakeRecurrenceInfo, loadCalendarBridge, recurrenceItem } from './helpers/calendarBridgeHarness.js';

const bridgeUrl = resolve(dirname(fileURLToPath(import.meta.url)), '../chat/experiments/tmCalendar/tmCalendar.sys.mjs');

function dayDigits(offsetDays) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const pad2 = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
const DAY = dayDigits(7);
const RANGE = { from_date: DAY, to_date: DAY };

globalThis.browser = {
  storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) } },
  runtime: { sendMessage: vi.fn(async () => undefined) },
};
vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn() }));
vi.mock('../agent/modules/config.js', () => ({ SETTINGS: { debugLogging: false } }));

const calendarRead = await import('../chat/tools/calendar_read.js');
const calendarSearch = await import('../chat/tools/calendar_search.js');
const { run: eventRead } = await import('../chat/tools/calendar_event_read.js');

const meeting = (id = 'm1', title = 'Planning', hour = 10) =>
  fakeEvent({ id, title, startDate: fakeDateTime(DAY, hour), endDate: fakeDateTime(DAY, hour + 1) });

const streamOf = (items) => new ReadableStream({ start(c) { c.enqueue(items); c.close(); } });
/** A calendar beside the one that can be read: `Team`, empty unless told otherwise. */
const team = (over = {}, properties = {}) => ({
  id: 'team', name: 'Team', type: 'caldav',
  getProperty: (k) => properties[k] ?? null,
  getItems: () => streamOf([]),
  getItem: async () => null,
  ...over,
});
/** A subscribed file that can't be parsed, as in Thunderbird 162: the next refresh finds it unchanged and sets the
 *  status back to 0; only `readOnly`, true without the calendar's own setting, still tells. */
const damaged = (code) => {
  const properties = { currentStatus: code };
  return team({ type: 'ics', readOnly: true, refresh() { properties.currentStatus = 0; } }, properties);
};
/** What Thunderbird sets when the server refuses the download (`disabled` alone is the user's own switch). */
const SWITCHED_OFF_BY_THUNDERBIRD = { currentStatus: 0, disabled: 'true', 'auto-enabled': 'true' };
const FAILURES = {
  'its read throws': () => team({ getItems() { throw new Error('no storage'); } }),
  'its read breaks off': () => team({ getItems: () => new ReadableStream({ start(c) { c.enqueue([meeting('half')]); }, pull(c) { c.error(new Error('lost')); } }) }),
  'its answer is no stream': () => team({ getItems: () => undefined }),
  'an event of it cannot be read': () => team({ getItems: () => streamOf([{ id: 'x', getProperty() { throw new Error('bad'); } }]) }),
  'its download failed': () => team({}, { currentStatus: CAL_ERRORS.READ_FAILED }),
  'its file is damaged': () => damaged(CAL_ERRORS.ICS_MALFORMEDDATA),
  'its file has a wrong encoding': () => damaged(CAL_ERRORS.CAL_UTF8_DECODING_FAILED),
  'Thunderbird switched it off after a refused download': () => team({}, SWITCHED_OFF_BY_THUNDERBIRD),
  'Thunderbird switches it off during the read': () => {
    const properties = {};
    return team({ refresh() { Object.assign(properties, SWITCHED_OFF_BY_THUNDERBIRD); } }, properties);
  },
};
const NOTE = 'These calendars could not be read, so their events are not listed: "Team". Tell the user they could not be read; do not say they have no events.';
const NOTE_WITH_NOTHING_FOUND = `No calendar events found in the requested date range in the calendars that could be read.\n\n${NOTE}`;

function load(options) {
  const bridge = loadCalendarBridge(bridgeUrl, options);
  browser.tmCalendar = bridge.api;
  return bridge;
}
const startIso = () => `${DAY}T10:00:00`;

beforeEach(() => { calendarSearch.resetPaginationSessions(); });

describe.each(Object.entries(FAILURES))('a calendar is named when %s', (_why, failing) => {
  it('beside the events of the others: listing, search and reading by start', async () => {
    load({ items: [meeting()], otherCalendars: [failing()] });
    for (const answer of [
      await calendarRead.run(RANGE),
      await calendarSearch.run({ ...RANGE, query: 'planning' }),
      await eventRead({ start_iso: startIso() }),
    ]) {
      expect(answer.results).toContain('Planning');
      expect(answer.results.endsWith(`\n\n${NOTE}`)).toBe(true);
    }
  });

  it('with nothing found in the others', async () => {
    load({ otherCalendars: [failing()] });
    expect((await calendarRead.run(RANGE)).results)
      .toBe(NOTE_WITH_NOTHING_FOUND);
    expect((await calendarSearch.run({ ...RANGE, query: 'planning' })).results)
      .toBe(`No calendar events found matching 'planning' in the requested date range in the calendars that could be read.\n\n${NOTE}`);
    expect((await eventRead({ start_iso: startIso() })).results)
      .toBe(`No entries matched in the calendars that could be read.\n\n${NOTE}`);
  });
});

describe('a calendar that takes too long', () => {
  it('is named when its 10 seconds are over, and its timers end', async () => {
    const timers = [];
    load({ items: [meeting()], otherCalendars: [team({ getItems: () => new ReadableStream({}) })], timers });
    const answer = calendarRead.run(RANGE);
    // The wait for a calendar's own load ends by its timer, for each calendar in turn.
    await vi.waitFor(() => {
      for (const t of timers) if (t.ms === 1200 && !t.cancelled && !t.fired) { t.fired = true; t.fire(); }
      expect(timers.filter((t) => t.ms === 10000)).toHaveLength(2);
    });
    const [, slow] = timers.filter((t) => t.ms === 10000);
    slow.fire();
    expect((await answer).results).toMatch(/Planning[\s\S]*These calendars could not be read[^"]*"Team"\./);
    expect(timers.filter((t) => t.ms === 2000).map((t) => t.cancelled)).toEqual([true, true]);
  });

  it('a read that throws leaves no timer running', async () => {
    const timers = [];
    load({ otherCalendars: [team({ getItems() { throw new Error('no storage'); } })], timers });
    const answer = calendarRead.run(RANGE);
    await vi.waitFor(() => {
      for (const t of timers) if (t.ms === 1200 && !t.fired) { t.fired = true; t.fire(); }
      expect(timers.filter((t) => t.ms === 2000)).toHaveLength(2);
    });
    await answer;
    expect(timers.filter((t) => t.ms !== 1200).every((t) => t.cancelled)).toBe(true);
  });
});

describe('what stays as it was', () => {
  it('every calendar read: no note, and an empty range answers as before', async () => {
    load({ otherCalendars: [team()] });
    expect((await calendarRead.run(RANGE)).results).toBe('');
    expect((await calendarSearch.run({ ...RANGE, query: 'planning' })).results).toBe('');
    expect((await eventRead({ start_iso: startIso() })).results).toBe('No entries matched.');
    expect(await eventRead({ event_id: 'gone' })).toEqual({ ok: false, error: 'event not found' });
  });

  it.each([
    ['failed', { currentStatus: CAL_ERRORS.READ_FAILED }],
    ['refused, the calendar switched off by Thunderbird', SWITCHED_OFF_BY_THUNDERBIRD],
  ])('a download that %s, with a saved copy: its events are listed, without a note', async (_how, properties) => {
    load({ otherCalendars: [team({ getItems: () => streamOf([meeting()]) }, properties)] });
    const { results } = await calendarRead.run(RANGE);
    expect(results).toContain('Planning');
    expect(results).not.toContain('could not be read');
  });

  it.each([
    ['a change that failed is not a failed read', {}, { currentStatus: CAL_ERRORS.MODIFICATION_FAILED }],
    ['a read-only calendar without events is no damaged one', { readOnly: true }, { readOnly: true }],
  ])('%s', async (_what, over, properties) => {
    load({ otherCalendars: [team(over, properties)] });
    expect((await calendarRead.run(RANGE)).results).toBe('');
  });

  it('a calendar turned off in Thunderbird is neither asked nor named', async () => {
    const getItems = vi.fn(() => { throw new Error('off'); });
    load({ items: [meeting()], otherCalendars: [team({ getItems }, { disabled: true, currentStatus: CAL_ERRORS.READ_FAILED })] });
    expect((await calendarRead.run(RANGE)).results).not.toContain('could not be read');
    expect((await eventRead({ start_iso: startIso() })).results).not.toContain('could not be read');
    expect(await eventRead({ event_id: 'gone' })).toEqual({ ok: false, error: 'event not found' });
    expect(getItems).not.toHaveBeenCalled();
  });
});

describe('several and later pages', () => {
  it('names every calendar that could not be read, in one line', async () => {
    load({ otherCalendars: [FAILURES['its read throws'](), { ...FAILURES['its download failed'](), id: 'home', name: 'Home' }] });
    expect((await calendarRead.run(RANGE)).results).toContain('not listed: "Home"; "Team". Tell the user');
  });

  it('says it on every page, and a page without events does not say that none were found', async () => {
    load({ items: [meeting()], otherCalendars: [FAILURES['its read throws']()] });
    const range = { from_date: dayDigits(-120), to_date: dayDigits(8) };
    const first = await calendarRead.run(range);
    expect(first.totalPages).toBeGreaterThan(1);
    expect(first.results).toBe(NOTE);
    const last = await calendarRead.run({ ...range, page_index: first.totalPages });
    expect(last.results).toContain('Planning');
    expect(last.results).toContain(NOTE);
  });
});

it('the same call again reads the calendars again, and a later page does not (#413)', async () => {
  const failing = FAILURES['its read throws']();
  const { getItemsCalls } = load({ otherCalendars: [failing] });
  const range = { from_date: dayDigits(-120), to_date: dayDigits(8) };
  const first = await calendarRead.run(range);
  expect(first.results).toBe(NOTE_WITH_NOTHING_FOUND);
  failing.getItems = () => streamOf([meeting()]);
  const last = { ...range, page_index: first.totalPages };
  expect((await calendarRead.run(last)).results).toBe(NOTE_WITH_NOTHING_FOUND);
  expect(getItemsCalls).toHaveLength(1);
  await calendarRead.run({ ...range, page_index: 1 });
  expect(getItemsCalls).toHaveLength(2);
  const { results } = await calendarRead.run(last);
  expect(results).toContain('Planning');
  expect(results).not.toContain('could not be read');
  // Every calendar read: the first page comes from the saved result too.
  await calendarRead.run(range);
  expect(getItemsCalls).toHaveLength(2);
});

describe('the list of calendars itself', () => {
  it.each([
    ['fails', (bridge) => { bridge.ctx.ChromeUtils.importESModule('calUtils').cal.manager.getCalendars = () => { throw new Error('down'); }; }],
    ['is not there', (bridge) => { bridge.ctx.ChromeUtils.importESModule('calUtils').cal.manager = undefined; }],
  ])('when it %s, every read is an error, not an empty answer', async (_how, breakIt) => {
    breakIt(load({ items: [meeting()] }));
    for (const answer of [await calendarRead.run(RANGE), await calendarSearch.run({ ...RANGE, query: 'planning' }), await eventRead({ start_iso: startIso() })]) {
      expect(answer.error).toMatch(/^failed to list calendars: /);
      expect(answer).not.toHaveProperty('results');
    }
  });
});

describe('reading by id', () => {
  const NOT_FOUND = { ok: false, error: `Event not found in the calendars that could be read.\n\n${NOTE}` };

  it.each(['its download failed', 'its file is damaged', 'its file has a wrong encoding', 'Thunderbird switched it off after a refused download'])('names a calendar when %s', async (why) => {
    load({ otherCalendars: [FAILURES[why]()] });
    expect(await eventRead({ event_id: 'gone' })).toEqual(NOT_FOUND);
  });

  it('names a calendar whose lookup throws', async () => {
    load({ items: [meeting()], otherCalendars: [team({ getItem: async () => { throw new Error('no storage'); } })] });
    expect(await eventRead({ event_id: 'gone' })).toEqual(NOT_FOUND);
    expect(await eventRead({ event_id: 'gone', calendar_id: 'team' })).toEqual(NOT_FOUND);
  });

  it('says nothing of it when the event is found', async () => {
    load({ items: [meeting()], otherCalendars: [FAILURES['its download failed']()] });
    const answer = await eventRead({ event_id: 'm1' });
    expect(answer.ok).toBe(true);
    expect(answer.results).not.toContain('could not be read');
  });
});

describe('a calendar is read whole', () => {
  it('a full calendar leaves the window its turns, and a small one waits for none', async () => {
    const all = Array.from({ length: 1000 }, (_, i) => meeting(`s${i}`, `Single ${i}`));
    const { turns } = load({ items: all });
    expect((await calendarSearch.run({ ...RANGE, query: 'single' })).results.match(/Single/g)).toHaveLength(1000);
    expect(turns.count).toBe(10);
    const small = load({ items: all.slice(0, 50) });
    await calendarRead.run(RANGE);
    expect(small.turns.count).toBe(0);
  });

  it('counts the days of the range once, not once per event', async () => {
    const steps = vi.spyOn(Date.prototype, 'setDate');
    const range = { from_date: dayDigits(-50), to_date: dayDigits(40) };
    const stepsFor = async (events) => {
      load({ items: Array.from({ length: events }, (_, i) => meeting(`s${i}`, `Single ${i}`)) });
      calendarSearch.resetPaginationSessions();
      steps.mockClear();
      expect((await calendarRead.run(range)).results.match(/Single/g)).toHaveLength(events);
      return steps.mock.calls.length;
    };
    try {
      const few = await stepsFor(1);
      expect(few).toBeGreaterThan(90);
      expect(await stepsFor(50)).toBe(few);
    } finally { steps.mockRestore(); }
  });

  it('a weekly event is found by name behind 100 single ones', async () => {
    const single = Array.from({ length: 100 }, (_, i) => meeting(`s${i}`, `Single ${i}`));
    const weekly = fakeEvent({ id: 'w', title: 'Weekly review', startDate: fakeDateTime(DAY, 15), endDate: fakeDateTime(DAY, 16) });
    weekly.recurrenceInfo = fakeRecurrenceInfo([recurrenceItem('RRULE', 'FREQ=WEEKLY;COUNT=4')]);
    weekly.recurrenceInfo.item = weekly;
    load({ items: [...single, weekly] });
    const { results } = await calendarSearch.run({ query: 'weekly review' });
    expect(results.match(/Weekly review/g)).toHaveLength(4);
    expect(results).not.toContain('could not be read');
  });
});
