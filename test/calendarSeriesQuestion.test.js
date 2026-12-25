/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// calendarSeriesQuestion.test.js: which occurrences of a repeating event a
// call of calendar_event_edit or calendar_event_delete means, through the real
// tools, cards and bridge on Thunderbird's own dates.
//
// The rules (calendarSeries.js):
//   Q1  one occurrence is changed or deleted with no question in the chat;
//   Q2  every occurrence needs the user's answer first, also when the
//       assistant says that they said it: the chat holds the turn the
//       assistant was told to ask in, then its question, then a message of
//       the user;
//   Q3  the answer counts for that series only, and a card uses it up;
//   Q4  a change from one date on is refused, with the steps the user can take
//       in Thunderbird; from the first occurrence on is every one (Q2);
//   Q5  a repeat rule on an existing event is refused, on any event, with
//       words that fit the event;
//   Q6  every refusal comes before the card and writes nothing, and the
//       add-on itself says in the chat that nothing was changed;
//   Q7  dates taken out of a series name themselves: no question, and the
//       card names each of them;
//   Q8  the refusal of Q4 names the weekday of its dates, so that a new series
//       starts on the right day.

process.env.TZ = 'America/Los_Angeles';

import { describe, it, expect, vi, beforeEach } from 'vitest';

globalThis.browser = {
  tmCalendar: {},
  storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) } },
  runtime: { sendMessage: vi.fn(async () => undefined) },
};
globalThis.requestAnimationFrame = vi.fn((fn) => setTimeout(fn, 0));

// The lines the add-on writes into the chat.
const said = vi.hoisted(() => []);
vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn() }));
vi.mock('../agent/modules/config.js', () => ({ SETTINGS: { debugLogging: false } }));
vi.mock('../chat/modules/chatConfig.js', () => ({ CHAT_SETTINGS: {} }));
vi.mock('../chat/modules/helpers.js', async () => {
  const actual = await vi.importActual('../chat/modules/helpers.js');
  return { ...actual, streamText: vi.fn() };
});
vi.mock('../chat/modules/converse.js', () => ({ awaitUserInput: vi.fn() }));
vi.mock('../chatlink/modules/fsm.js', () => ({ relayFsmConfirmation: vi.fn() }));
vi.mock('../chat/modules/context.js', () => ({
  ctx: {
    activePid: 0, awaitingPid: 0, activeToolCallId: null,
    fsmSessions: Object.create(null), state: null, toolExecutionMode: null, rawUserTexts: ['original request'],
  },
  initFsmSession: vi.fn(),
}));
vi.mock('../chat/modules/markdown.js', () => ({ attachSpecialLinkListeners: vi.fn(), renderMarkdown: vi.fn() }));
vi.mock('../chat/chat.js', () => ({
  createNewAgentBubble: vi.fn(async () => ({ textContent: '', classList: { add: vi.fn(), remove: vi.fn() } })),
  appendSystemBubble: () => ({
    querySelector: (selector) => (selector === '.bubble-content' ? { set textContent(text) { said.push(text); } } : null),
  }),
}));
vi.mock('../chat/fsm/core.js', () => ({ executeAgentAction: vi.fn(async () => {}) }));

const { onCalendar, seriesOf, edit, remove, iso, dayPlus, asCard } = await import('./helpers/seriesEditFlow.js');
const { at, dateOn, digits } = await import('./helpers/nativeCalendarDates.js');
const { fakeEvent } = await import('./helpers/calendarBridgeHarness.js');
const { ctx } = await import('../chat/modules/context.js');
const { occurrencesMeant } = await import('../chat/modules/calendarSeries.js');

const LA = 'America/Los_Angeles';
const today = new Date().toISOString().slice(0, 10);
const day = (n) => dayPlus(today, 30 + n);
const series = (extra = {}) => seriesOf({ tzid: LA, day: day(0), hour: 10, rule: 'FREQ=DAILY;COUNT=5', ...extra });
const oneOff = () => fakeEvent({ id: 'ser', title: 'Dentist', startDate: at(LA, day(0), 10), endDate: at(LA, day(0), 11) });

const ASK = "this event repeats, and TabMail needs the user's answer first, also when they already said all of them. Ask \"Just this one, or all of them, past ones too?\" in their language, with a question mark, and wait for their answer before you call again. Then pass which_ones 'one' with recurrence_id (the occurrence's start_iso as calendar_event_read shows it), or 'every_one'. Nothing was changed yet.";
const WAITS = 'Nothing was changed yet.';
const REFUSED = 'Nothing was changed.';
const QUESTION = 'Just this one, or all of them, past ones too?';

const user = (text) => ({ role: 'user', _type: 'normal', user_message: text });
const assistant = (text) => ({ role: 'assistant', _type: 'normal', content: text });
const say = (...turns) => ctx.persistedTurns.push(...turns);

// The two tools with the same change of the whole series, or of the
// occurrence on day 2.
const TOOLS = [
  ['an edit', edit, { title: 'Day shift' }],
  ['a delete', remove, {}],
];
const call = (tool, change, which) => tool({ event_id: 'ser', ...change, ...which });
const all = { which_ones: 'every_one' };
const one = (n = 2) => ({ which_ones: 'one', recurrence_id: iso(day(n), 10) });

function refused(run, loaded, error, line) {
  expect(run.card).toBeNull();
  expect(run.state).toBe('exec_fail');
  expect(run.failReason).toBe(error);
  expect(run.result.error).toBe(error);
  expect(loaded.modifications).toEqual([]);
  expect(loaded.deletions).toEqual([]);
  expect(said).toEqual(line ? [line] : []);
  said.length = 0;
}
function shown(run) {
  expect(run.failReason).toBeUndefined();
  expect(run.card).toBeTruthy();
  expect(said).toEqual([]);
}

beforeEach(() => {
  said.length = 0;
  ctx.persistedTurns = [user('Change my night shift')];
});

for (const [name, tool, change] of TOOLS) {
  describe(`${name}: which occurrences the user means`, () => {
    it('one occurrence reaches the card with no question (Q1)', async () => {
      onCalendar([series()], LA);
      const run = await call(tool, change, one());
      shown(run);
      expect(run.state).toBe('exec_success');
    });

    it('every occurrence is asked about first, and changed after the answer (Q2)', async () => {
      const loaded = onCalendar([series()], LA);
      say(user('Change all of them, past ones too'));
      refused(await call(tool, change, all), loaded, ASK, WAITS);
      say(assistant(QUESTION), user('All of them'));
      const run = await call(tool, change, all);
      shown(run);
      expect(run.card).toMatch(tool === edit ? /\*\*Scope:\*\* Every occurrence, past ones too/ : /^Repeating event: every occurrence will be deleted, past ones too$/m);
      expect(run.state).toBe('exec_success');
    });

    it('an answer that names one occurrence changes that one (Q1)', async () => {
      const loaded = onCalendar([series()], LA);
      refused(await call(tool, change, { which_ones: 'not_said' }), loaded, ASK, WAITS);
      say(assistant(QUESTION), user('Just this one'));
      shown(await call(tool, change, one()));
    });

    for (const which of ['not_said', undefined, null, '', 'all', 'toString', 'constructor']) {
      it(`which_ones ${JSON.stringify(which)}: the user is asked, also with an occurrence named (Q2)`, async () => {
        const loaded = onCalendar([series()], LA);
        refused(await call(tool, change, { which_ones: which }), loaded, ASK, WAITS);
        refused(await call(tool, change, { which_ones: which, recurrence_id: iso(day(2), 10) }), loaded, ASK, WAITS);
      });
    }

    it('a scope in the words of older versions is not read (Q2)', async () => {
      const loaded = onCalendar([series()], LA);
      const old = { edit_scope: 'all', delete_scope: 'all', which_ones: undefined };
      refused(await call(tool, change, old), loaded, ASK, WAITS);
      refused(await call(tool, change, { ...old, edit_scope: 'this_only', delete_scope: 'this_only', recurrence_id: iso(day(2), 10) }), loaded, ASK, WAITS);
    });

    it('one occurrence with no recurrence_id is refused (Q6)', async () => {
      const loaded = onCalendar([series()], LA);
      refused(await call(tool, change, { which_ones: 'one' }), loaded, "which_ones 'one' needs recurrence_id: the occurrence's start_iso as calendar_event_read shows it. Nothing was changed.", null);
    });

    for (const which of ['every_one', 'from_a_date_on', 'one', undefined]) {
      it(`an event that does not repeat has no occurrences, whatever the call says (${which})`, async () => {
        onCalendar([oneOff()], LA);
        const run = await call(tool, change, { which_ones: which, recurrence_id: iso(day(0), 10) });
        shown(run);
        expect(run.card).not.toMatch(/occurrence|Scope/);
        expect(run.state).toBe('exec_success');
      });
    }

    it('from one date on is refused, with the day before as the last (Q4)', async () => {
      const loaded = onCalendar([series()], LA);
      const words = (n) => new Date(`${day(n)}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' });
      const run = await call(tool, change, { which_ones: 'from_a_date_on', recurrence_id: iso(day(2), 10) });
      const again = tool === edit ? ` Then I can create a new series from ${words(2)}.` : '';
      refused(run, loaded, `TabMail can't change or delete a series from one date on. Tell the user: "I can't change a series from one date on, so nothing was changed. You can end it in Thunderbird: open the event, choose Edit all occurrences and set it to repeat until ${words(1)}.${again}" Then wait for their answer. Nothing was changed. Do NOT do it another way: not every one, no single dates one by one, and no new event unless the user says that they have ended the series themselves.`, REFUSED);
    });

    it('from the first occurrence on is every one: the user is asked (Q4)', async () => {
      const loaded = onCalendar([series()], LA);
      const fromTheFirst = { which_ones: 'from_a_date_on', recurrence_id: iso(day(0), 10) };
      refused(await call(tool, change, fromTheFirst), loaded, ASK, WAITS);
      say(assistant(QUESTION), user('Yes, all'));
      const run = await call(tool, change, fromTheFirst);
      shown(run);
      expect(run.card).toContain('very occurrence');
      expect(run.card).toContain('past ones too');
    });
  });

  describe(`${name}: what counts as the user's answer (Q2, Q3)`, () => {
    // Each case: the turns after the one the assistant was told to ask in.
    const NOT_ANSWERED = [
      ['nothing after it', []],
      ['a question the user has not answered', [assistant(QUESTION)]],
      ['an answer of the assistant that asks nothing', [assistant('I will change all of them.'), user('ok')]],
      ['a message of the user before the question', [user('all'), assistant(QUESTION)]],
      ['a greeting with a question mark', [{ role: 'assistant', _type: 'greeting', content: 'How can I help?' }, user('all')]],
      ['a semicolon in a text with no Greek letters', [assistant('This one; or all of them.'), user('all')]],
    ];
    for (const [what, turns] of NOT_ANSWERED) {
      it(`${what}: asked again`, async () => {
        const loaded = onCalendar([series()], LA);
        refused(await call(tool, change, all), loaded, ASK, WAITS);
        say(...turns);
        refused(await call(tool, change, all), loaded, ASK, WAITS);
      });
    }

    for (const [script, question] of [
      ['Latin', 'Nur diesen oder alle?'], ['full-width', '只有这一次，还是全部？'], ['Arabic', 'هذا فقط أم الكل؟'],
      ['Armenian', 'Միայն ա՞յս մեկը'], ['Ethiopic', 'ይህን ብቻ፧'],
      ['Greek', 'Μόνο αυτό ή όλα;'], ['Greek question mark', 'Μόνο αυτό ή όλα\u037E'],
    ]) {
      it(`a question in ${script} writing counts`, async () => {
        const loaded = onCalendar([series()], LA);
        refused(await call(tool, change, all), loaded, ASK, WAITS);
        say(assistant(question), user('all'));
        shown(await call(tool, change, all));
      });
    }

    it('a question before the assistant was told to ask does not count', async () => {
      const loaded = onCalendar([series()], LA);
      ctx.persistedTurns = [user('Hi'), assistant('What can I do?'), user('Change all night shifts')];
      refused(await call(tool, change, all), loaded, ASK, WAITS);
      refused(await call(tool, change, all), loaded, ASK, WAITS);
    });

    it('an answer about another series does not count', async () => {
      const loaded = onCalendar([series(), series({ id: 'other', title: 'Standup' })], LA);
      refused(await tool({ event_id: 'other', ...change, ...all }), loaded, ASK, WAITS);
      say(assistant(QUESTION), user('All of them'));
      refused(await call(tool, change, all), loaded, ASK, WAITS);
    });

    it('two series asked about in one turn are both answered', async () => {
      const loaded = onCalendar([series(), series({ id: 'other', title: 'Standup' })], LA);
      refused(await call(tool, change, all), loaded, ASK, WAITS);
      refused(await tool({ event_id: 'other', ...change, ...all }), loaded, ASK, WAITS);
      say(assistant(QUESTION), user('All of them'));
      shown(await call(tool, change, all));
      shown(await tool({ event_id: 'other', ...change, ...all }));
    });

    it('the card uses the answer up, confirmed or not', async () => {
      const loaded = onCalendar([series()], LA);
      refused(await call(tool, change, all), loaded, ASK, WAITS);
      say(assistant(QUESTION), user('All of them'));
      shown(await tool({ event_id: 'ser', ...change, ...all }, { confirm: false }));
      refused(await call(tool, change, all), loaded, ASK, WAITS);
    });

    it('a card for one occurrence uses it up too', async () => {
      const loaded = onCalendar([series()], LA);
      refused(await call(tool, change, all), loaded, ASK, WAITS);
      say(assistant(QUESTION), user('All of them'));
      shown(await tool({ event_id: 'ser', ...change, ...one() }, { confirm: false }));
      refused(await call(tool, change, all), loaded, ASK, WAITS);
    });

    it('told to ask twice, only a question after the second time counts', async () => {
      const loaded = onCalendar([series()], LA);
      refused(await call(tool, change, all), loaded, ASK, WAITS);
      say(assistant('Which event?'), user('The night shift'));
      refused(await call(tool, change, { which_ones: 'not_said' }), loaded, ASK, WAITS);
      refused(await call(tool, change, all), loaded, ASK, WAITS);
      say(assistant(QUESTION), user('All of them'));
      shown(await call(tool, change, all));
    });

    it('a turn that is gone from the chat takes the answer with it', async () => {
      const loaded = onCalendar([series()], LA);
      refused(await call(tool, change, all), loaded, ASK, WAITS);
      ctx.persistedTurns = ctx.persistedTurns.map((t) => ({ ...t }));
      say(assistant(QUESTION), user('All of them'));
      refused(await call(tool, change, all), loaded, ASK, WAITS);
    });

    it('with no chat turns the user is asked every time', async () => {
      const loaded = onCalendar([series()], LA);
      delete ctx.persistedTurns;
      refused(await call(tool, change, all), loaded, ASK, WAITS);
      refused(await call(tool, change, all), loaded, ASK, WAITS);
    });
  });
}

it('the card of a delete of every occurrence shows the series, also when a later one is named', async () => {
  const loaded = onCalendar([series()], LA);
  refused(await remove({ event_id: 'ser', ...one(), ...all }), loaded, ASK, WAITS);
  say(assistant(QUESTION), user('All of them'));
  const run = await remove({ event_id: 'ser', ...one(), ...all });
  shown(run);
  expect(run.card).toContain(`Start: ${await asCard(iso(day(0), 10))}`);
  expect(run.card).not.toContain(await asCard(iso(day(2), 10)));
  expect(loaded.calendar.items).toEqual([]);
});

describe('the same id in another calendar is another series (Q3)', () => {
  it('its answer does not count', () => {
    const details = (calendarId) => ({ ok: true, id: 'ser', calendarId, isRecurring: true });
    const asks = (calendarId) => 'error' in occurrencesMeant({ whichOnes: 'every_one', details: details(calendarId) });
    expect(asks('cal1')).toBe(true);
    say(assistant(QUESTION), user('All of them'));
    expect(asks('cal1')).toBe(false);
    expect(asks('cal2')).toBe(true);
  });
});

describe('the day a series can be ended on (Q4)', () => {
  const words = (recurrenceId) => {
    const { error } = occurrencesMeant({ whichOnes: 'from_a_date_on', recurrenceId, details: { isRecurring: true, recurrenceIdIsFirst: false } });
    return /until (.*?)\. Then I can create a new series from (.*?)\./.exec(error).slice(1);
  };
  it('is the day before, over the end of a month and a year, and across both clock changes', () => {
    expect(words('2098-12-31T09:00:00')).toEqual(['Tuesday, December 30', 'Wednesday, December 31']);
    expect(words('2099-01-01T00:00:00')).toEqual(['Wednesday, December 31', 'Thursday, January 1']);
    expect(words('2099-03-01T23:30:00')).toEqual(['Saturday, February 28', 'Sunday, March 1']);
    expect(words('2099-03-09T00:30:00')).toEqual(['Sunday, March 8', 'Monday, March 9']);
    expect(words('2099-11-02T00:30:00')).toEqual(['Sunday, November 1', 'Monday, November 2']);
    expect(words('2099-11-01T01:30:00 (UTC-7)')).toEqual(['Saturday, October 31', 'Sunday, November 1']);
  });
  it('is left for the assistant to fill in when no occurrence is named', () => {
    expect(words(undefined)).toEqual(['<the day before>', '<the date they named>']);
  });
});

describe('a repeat rule on an existing event (Q5)', () => {
  const RULE = `TabMail can't make an existing event repeat, change when a series repeats (another day included), or set when it ends. Tell the user: "I can't change when a series repeats, so nothing was changed. You can do it in Thunderbird's calendar: open the event and choose Edit all occurrences." Nothing was changed. Do NOT do it another way: not every one, no single dates one by one, and no new event unless the user says that they have ended the series themselves.`;
  const MAKE_REPEAT = `TabMail can't make an existing event repeat. Tell the user: "I can't make an event repeat, so nothing was changed. You can do it in Thunderbird's calendar: open the event and set Repeat." Nothing was changed. Do NOT create another event instead unless the user asks for it.`;
  for (const [what, make, told] of [['a series', series, RULE], ['an event that does not repeat', oneOff, MAKE_REPEAT]]) {
    for (const recurrence of [{ freq: 'WEEKLY', byDay: ['TH'] }, {}, 'FREQ=WEEKLY']) {
      it(`${what}, ${JSON.stringify(recurrence)}`, async () => {
        const loaded = onCalendar([make()], LA);
        refused(await edit({ event_id: 'ser', title: 'Day shift', recurrence, ...one() }), loaded, told, REFUSED);
      });
    }
  }

  it('an event that cannot be read is refused as any edit of it is', async () => {
    const loaded = onCalendar([series()], LA);
    const run = await edit({ event_id: 'gone', recurrence: { freq: 'WEEKLY' } });
    refused(run, loaded, run.failReason, null);
    expect(run.failReason).toMatch(/^event not found: /);
  });

  it('null is the same as leaving it out', async () => {
    onCalendar([series()], LA);
    const run = await edit({ event_id: 'ser', title: 'Day shift', recurrence: null, ...one() });
    shown(run);
    expect(run.state).toBe('exec_success');
  });
});

describe('an answer is used up by a card, not by a call that shows none (Q3)', () => {
  it('a call the calendar refuses, or that changes nothing, leaves it for the next', async () => {
    onCalendar([series()], LA);
    await edit({ event_id: 'ser', title: 'Day shift', ...all });
    said.length = 0;
    say(assistant(QUESTION), user('All of them'));
    expect((await edit({ event_id: 'ser', title: 'Day shift', exdates_add: [iso(day(1), 11)], ...all })).failReason).toContain('exdates_add');
    expect((await edit({ event_id: 'ser', title: 'Night shift', ...all })).result.result).toMatch(/^Nothing changed/);
    shown(await edit({ event_id: 'ser', title: 'Day shift', ...all }));
  });
});

describe('dates taken out of a series (Q7)', () => {
  for (const which of ['one', 'not_said', undefined]) {
    it(`need no question (which_ones ${which}), and the card, the chat and the result say that only they go`, async () => {
      const loaded = onCalendar([series()], LA);
      const run = await edit({ event_id: 'ser', which_ones: which, exdates_add: [iso(day(1), 10), iso(day(3), 10)] });
      shown(run);
      expect(run.changes.trim().split('\n')).toEqual([
        'Only these dates are deleted. The rest of the series stays.',
        `  ${await asCard(iso(day(1), 10))}`, `  ${await asCard(iso(day(3), 10))}`,
      ]);
      expect(run.done).toBe('Calendar event updated (only those dates were deleted; the rest of the series stays)');
      expect(run.result).toMatchObject({ ok: true, result: 'Calendar event modified successfully (only the dates in exdates_add were removed; the rest of the series stays).' });
      const [stored] = loaded.calendar.items;
      const gone = stored.recurrenceInfo.getRecurrenceItems().filter((r) => r.isNegative && r.date).map((r) => digits(r.date));
      expect(gone).toEqual([iso(day(1), 10), iso(day(3), 10)]);
    });
  }

  it('of an all-day series are shown as days, however the date is written', async () => {
    const allDay = series();
    allDay.startDate = dateOn(day(0));
    allDay.endDate = dateOn(day(1));
    onCalendar([allDay], LA);
    const run = await edit({ event_id: 'ser', which_ones: 'one', exdates_add: [day(1), `${day(3)}T00:00:00`] });
    shown(run);
    expect(run.changes.trim().split('\n').slice(1)).toEqual([
      `  ${await asCard(day(1), { allDay: true })}`, `  ${await asCard(day(3), { allDay: true })}`,
    ]);
  });

  it('of a series at midnight, a bare date is that day on the card and in the calendar, west of UTC too', async () => {
    const loaded = onCalendar([series({ hour: 0 })], LA);
    const run = await edit({ event_id: 'ser', which_ones: 'one', exdates_add: [day(3)] });
    shown(run);
    const [year, month, date] = day(3).split('-');
    expect(run.changes.trim().split('\n')[1]).toContain(`${year}/${month}/${date}`);
    const gone = loaded.calendar.items[0].recurrenceInfo.getRecurrenceItems().filter((r) => r.isNegative && r.date).map((r) => digits(r.date));
    expect(gone).toEqual([iso(day(3), 0)]);
  });

  it('a date that is no occurrence is refused, however it is written', async () => {
    for (const date of [iso(day(1), 11), 'next Thursday']) {
      const loaded = onCalendar([series()], LA);
      const run = await edit({ event_id: 'ser', which_ones: 'one', exdates_add: [date] });
      refused(run, loaded, run.failReason, null);
      expect(run.failReason).toContain('exdates_add');
    }
  });

  it('with another change of every occurrence, the card names both', async () => {
    onCalendar([series()], LA);
    const args = { event_id: 'ser', title: 'Day shift', exdates_add: [iso(day(1), 10)], ...all };
    await edit(args);
    said.length = 0;
    say(assistant(QUESTION), user('All of them'));
    const run = await edit(args);
    shown(run);
    expect(run.changes).toContain(`**Excluded dates:**\n  ${await asCard(iso(day(1), 10))}\n`);
    expect(run.changes).toContain('**Scope:** Every occurrence, past ones too');
    expect(run.done).toBe('Calendar event updated (entire event/series)');
  });

  it('with another change of every occurrence are asked about', async () => {
    const loaded = onCalendar([series()], LA);
    refused(await edit({ event_id: 'ser', title: 'Day shift', exdates_add: [iso(day(1), 10)], ...all }), loaded, ASK, WAITS);
  });
});

describe('an event that cannot be read', () => {
  it('is refused with the way to find it, and no question', async () => {
    const loaded = onCalendar([series()], LA);
    const run = await edit({ event_id: 'gone', title: 'Day shift', ...all });
    refused(run, loaded, run.failReason, null);
    expect(run.failReason).toMatch(/^event not found: /);
  });
});
