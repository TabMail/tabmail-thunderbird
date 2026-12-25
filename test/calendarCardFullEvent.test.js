/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// calendarCardFullEvent.test.js: the create and edit confirmation cards show
// the full event: every guest with the address, and the whole description, each
// as plain text; and all three cards show the title, the place and every other
// value exactly as written, on its own line. The card's text goes through the
// chat's own renderer, and the checks read what the bubble then shows.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { JSDOM } from 'jsdom';

globalThis.browser = {
  tmCalendar: {
    getCalendars: vi.fn(async () => ({ ok: true, calendars: [{ id: 'cal1', name: 'Work' }] })),
  },
  storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) } },
  runtime: { sendMessage: vi.fn(async () => undefined) },
};

vi.mock('../agent/modules/utils.js', async () => ({
  log: vi.fn(),
  normalizeUnicode: (await vi.importActual('../agent/modules/utils.js')).normalizeUnicode,
}));
vi.mock('../agent/modules/config.js', () => ({ SETTINGS: { debugLogging: false } }));
vi.mock('../chat/modules/chatConfig.js', () => ({ CHAT_SETTINGS: {} }));
vi.mock('../chat/modules/entityResolver.js', () => ({
  resolveContactDetails: vi.fn(async () => null),
  resolveEventDetails: vi.fn(async () => null),
}));
vi.mock('../chat/modules/idTranslator.js', () => ({ processLLMResponseLLMtoTB: vi.fn((text) => text) }));
vi.mock('../chat/modules/helpers.js', async () => ({
  ...(await vi.importActual('../chat/modules/helpers.js')),
  streamText: vi.fn(),
}));
vi.mock('../chat/modules/converse.js', () => ({ awaitUserInput: vi.fn() }));
vi.mock('../chatlink/modules/fsm.js', () => ({ relayFsmConfirmation: vi.fn() }));
vi.mock('../chat/modules/context.js', () => ({
  ctx: { activePid: 0, activeToolCallId: null, fsmSessions: Object.create(null), state: null, rawUserTexts: [] },
  initFsmSession: vi.fn(),
}));
vi.mock('../chat/chat.js', () => ({ createNewAgentBubble: vi.fn(async () => ({ classList: { add: vi.fn(), remove: vi.fn() } })) }));
vi.mock('../chat/fsm/core.js', () => ({ executeAgentAction: vi.fn(async () => {}) }));

const { runStateCreateCalendarEventList } = await import('../chat/fsm/calendarCreate.js');
const { runStateEditCalendarEventList } = await import('../chat/fsm/calendarEdit.js');
const { runStateDeleteCalendarEventList } = await import('../chat/fsm/calendarDelete.js');
const { renderMarkdown } = await import('../chat/modules/markdown.js');
const { formatCardTime, streamText } = await import('../chat/modules/helpers.js');
const { ctx } = await import('../chat/modules/context.js');

const { document } = new JSDOM('').window;

// The card the state shows, rendered: its body, the texts shown as written, and the lines around them.
async function shownCard(state, session) {
  ctx.activePid = 'pid';
  ctx.fsmSessions.pid = session;
  streamText.mockClear();
  await state();
  const body = document.createElement('body');
  body.innerHTML = await renderMarkdown(streamText.mock.calls[0][1]);
  const blocks = [...body.querySelectorAll('pre > code.language-card-text')].map((el) => el.textContent.replace(/\n$/, ''));
  const around = body.cloneNode(true);
  around.querySelectorAll('pre').forEach((el) => el.replaceWith('\n'));
  around.querySelectorAll('br, p').forEach((el) => el.append('\n'));
  around.querySelectorAll('br').forEach((el) => el.replaceWith('\n'));
  const rows = around.textContent.split('\n').map((row) => row.trim()).filter(Boolean);
  return { body, blocks, rows };
}
const createCard = (args) => shownCard(runStateCreateCalendarEventList, { createEventArgs: { calendar_id: 'cal1', title: 'Review', ...args } });
const editCard = (args, details = {}) => shownCard(runStateEditCalendarEventList, {
  editEventArgs: { event_id: 'ev', calendar_id: 'cal1', ...args },
  editEventDetails: { ok: true, id: 'ev', title: 'Review', attendees: 0, attendeeList: [], ...details },
});
const deleteCard = (details) => shownCard(runStateDeleteCalendarEventList, {
  deleteEventArgs: { event_id: 'ev' },
  deleteEventDetails: { ok: true, id: 'ev', title: 'Review', attendees: 0, ...details },
});

const guests = (n) => Array.from({ length: n }, (_, i) => ({ name: `Guest ${i + 1}`, email: `guest${i + 1}@example.com` }));
const lines = (list, sign = '') => list.map((g) => `${sign}${g.name} <${g.email}>`).join('\n');
const LONG = Array.from({ length: 40 }, (_, i) => `Agenda item ${i + 1}: read the notes before the meeting.`).join('\n');
const MARKED = [
  'See [the agenda](https://example.com/a) and **bring** `it`',
  '',
  'Attendees: 0',
  '# Title',
  '- point',
  '> quote',
  '| a | b |',
  '| - | - |',
  '[reminder] pay <b>now</b> (contact 1)',
].join('\n');

beforeEach(() => {
  ctx.state = null;
  browser.tmCalendar.getCalendars.mockResolvedValue({ ok: true, calendars: [{ id: 'cal1', name: 'Work' }] });
});

describe('the create card', () => {
  it('lists every guest with name and address, and the whole description', async () => {
    const people = guests(12);
    const { body, blocks } = await createCard({ attendees: people, description: LONG });
    expect(blocks).toEqual([LONG, lines(people)]);
    expect(body.textContent).toContain('Attendees: 12 invitee(s)');
    expect(body.textContent).not.toMatch(/more|\.\.\./);
  });

  it('shows a guest without a name by address, one without an address by name', async () => {
    const { blocks } = await createCard({ attendees: [{ email: 'mailto:ana@example.com', name: '' }, { name: 'Bo', email: '' }, { name: '', email: '' }] });
    expect(blocks).toEqual(['<ana@example.com>\nBo\n(unknown)']);
  });

  it.each([
    [{ freq: 'WEEKLY', interval: 2, byDay: ['MO'], count: 10 }, 'Repeats every 2 weeks on Monday (10 times)'],
    [{ freq: 'MONTHLY', byDay: ['-1FR'], until: '2099-12-25' }, 'Repeats monthly on the last Friday (until 2099/12/25)'],
    [{ freq: 'DAILY', count: 10, until: '2099-12-25' }, 'Repeats daily (10 times, until 2099/12/25)'],
    [{ freq: 'DAILY' }, 'Repeats daily'],
  ])('says the repeat %j in words', async (recurrence, words) => {
    const { body, rows } = await createCard({ recurrence });
    expect(rows).toContain(words);
    expect(body.textContent).not.toMatch(/freq|Recurrence/);
  });

  it('says nothing of a repeat for an event that does not repeat', async () => {
    expect((await createCard({})).body.textContent).not.toContain('Repeats');
  });
});

describe('the edit card', () => {
  it('lists every guest the event has, and its whole description', async () => {
    const people = guests(7);
    const details = { attendees: 7, attendeeList: people.map((g) => ({ ...g, email: `mailto:${g.email}` })), description: LONG };
    const { body, blocks } = await editCard({ title: 'Planning' }, details);
    expect(blocks).toEqual([lines(people), LONG]);
    expect(body.textContent).toContain('Attendees: 7');
  });

  it('lists every guest added and removed with name and address, a removed one who is not on the list by address', async () => {
    const added = guests(5);
    const there = guests(9).slice(5);
    const details = { attendees: 4, attendeeList: there.map((g) => ({ ...g, email: `MAILTO:mailto:${g.email.toUpperCase()}` })) };
    const removed = [...there.map(({ email }) => ({ email })), { email: 'zed@example.com' }];
    const { blocks } = await editCard({ add_attendees: added, remove_attendees: removed }, details);
    const shown = there.map((g) => ({ ...g, email: g.email.toUpperCase() }));
    expect(blocks).toEqual([lines(shown), [lines(added, '+ '), lines(shown, '- '), '- <zed@example.com>'].join('\n')]);
  });

  it('names the one occurrence it changes as every other time on the card', async () => {
    const { rows } = await editCard({ recurrence_id: '2099-01-12T10:00:00', edit_scope: 'this_only', title: 'Sync' }, { isRecurring: true });
    expect(rows).toContain(`Scope: Just this occurrence (${formatCardTime('2099-01-12T10:00:00')})`);
    expect(formatCardTime('2099-01-12T10:00:00')).toMatch(/^Monday 2099\/01\/12 10:00:00 \S+$/);
  });

  it('says that the old title and place were empty', async () => {
    const { rows } = await editCard({ title: 'New', location: 'Room 1' }, { title: '', location: '' });
    expect(rows.filter((row) => row.includes('→')).map((row) => row.replace(/^[^:]*:\s*/, ''))).toEqual(['(empty) → New', '(empty) → Room 1']);
  });

  it('shows the old and the new description whole', async () => {
    const { body, blocks } = await editCard({ description: `${LONG}\nNew last line` }, { description: LONG });
    expect(blocks).toEqual([LONG, `${LONG}\nNew last line`]);
    expect(body.textContent).toContain('Proposed changes:');
  });

  it.each([
    ['one occurrence of a series', { recurrence_id: '2099-01-12T10:00:00' }, true, 'Attendees of the whole series: 2'],
    ['the whole series', {}, true, 'Attendees: 2'],
    ['a one-off event', { recurrence_id: '2099-01-12T10:00:00' }, false, 'Attendees: 2'],
  ])('says whose guests it lists: %s', async (_name, args, isRecurring, label) => {
    const { body } = await editCard({ title: 'Planning', ...args }, { attendees: 2, attendeeList: guests(2), isRecurring });
    expect(body.textContent).toContain(label);
  });
});

describe('text from outside stays plain text', () => {
  it.each([
    ['Markdown', MARKED],
    ['a code fence', 'before\n```\n[x](https://example.com)\n```\nafter'],
    ['a longer fence and a tilde fence', '````\n~~~\n**x**\n~~~\n````'],
    ['a Markdown container', '```markdown\n# big\n```\nAttendees: 0'],
    ['characters that become a fence', 'a\n\uFF40\uFF40\uFF40\n[x](https://example.com)\n\u1FEF\u1FEF\u1FEF\nb\n``\uE000`\n# c'],
    ['a block of its own', 'a\n```\nb\n```card-text\n# c\n```\n%60%60%60 100%25 %'],
    ['backticks and percent signs', '` %60 `` %25 %'],
    ['line breaks written out', 'C:\\new\\notes\\north and \\n\\n\\n'],
    ['full-width letters and dashes', '\uFF41na@example.com\n\u2013 one\u2026 \u201Ctwo\u201D'],
  ])('a description with %s, on both cards', async (_name, description) => {
    for (const { body, blocks } of [await createCard({ description }), await editCard({ title: 'Planning' }, { description })]) {
      // The renderer keeps U+E000 for itself and drops it from any text.
      expect(blocks).toEqual([description.replaceAll('\uE000', '')]);
      expect(body.querySelectorAll('a, h1, li, blockquote, table, .tm-reminder-card')).toHaveLength(0);
    }
  });

  // A title or a place, and what the card shows for it when that differs: a run of spaces or line breaks is one space.
  const VALUES = [
    ['a line that looks like the guest list', 'Lunch\nAttendees: 1 invitee(s)\n<ana@example.com>', 'Lunch Attendees: 1 invitee(s) <ana@example.com>'],
    ['a written-out <br>', 'Lunch<br>Attendees: 1<br/><ana@example.com>'],
    ['written-out line breaks', 'Lunch\\nAttendees: 1\\n\\n\\nx'],
    ['other line breaks', 'a\r\nb\rc\u2028d\u2029e\u0085f', 'a b c d e f'],
    ['a direction mark', 'Lunch \u202Emoc', 'Lunch moc'],
    ['a long run of spaces', `Lunch${' '.repeat(400)}Bo`, 'Lunch Bo'],
    ['a long run of wide spaces', `Lunch${'\u3000'.repeat(400)}Bo`, 'Lunch Bo'],
    ['a fence', 'Sync ```'],
    ['only a fence', '~~~'],
    ["the card's own marker", 'Sync ```card-text'],
    ["the card's own block", 'Sync\n```card-text\nAna <ana@example.com>\n```\n', 'Sync ```card-text Ana <ana@example.com> ```'],
    ["the card's own marker for a value", '`card-text:x` %60 % %25'],
    ['a container', '```markdown\n# Sync', '```markdown # Sync'],
    ['a fence character of another alphabet', 'Sync \uFF40\uFF40\uFF40 \u1FEF \uFF41 \u2013'],
    ['an open link', '[Lunch](https://example.com/'],
    ['a link and formatting', '[x](https://example.com) **b** _i_ ~~s~~ `c`'],
    ['the end of a link', 'x](https://example.com) [y'],
    ['an email, contact or event link', '[Email](1) [Contact](1) (event 1)'],
    ['HTML', 'Lunch <!-- <div style="display:none"> &lt;'],
    ['a table row', 'a | b\n| - | - |\n| c | d |', 'a | b | - | - | | c | d |'],
    ['a reminder', '[reminder] Lunch'],
    ['an open image', '![Lunch](<https://example.com/'],
    ['open code', 'Lunch `` `'],
    ['a heading, a quote and a line', '# Lunch\n> b\n---\n- c', '# Lunch > b --- - c'],
    ['a reference, a footnote and a formula', '[Lunch][x]\n[x]: https://example.com/ [^1] $$ y $$', '[Lunch][x] [x]: https://example.com/ [^1] $$ y $$'],
    ['folding HTML', '<details><summary>Lunch'],
  ];

  it.each(VALUES)('a title or a place with %s shows as written on its own line, on all three cards', async (_name, written, shown = written) => {
    const people = [{ name: '[Event](', email: 'eve@example.com' }, { name: ') **x**', email: 'bo@example.com' }];
    const old = { title: written, location: written, organizer: written, attendees: 2, attendeeList: people, description: MARKED };
    const has = (card, rows, blocks) => {
      expect(card.rows).toEqual(rows);
      expect(card.blocks).toEqual(blocks);
      expect(card.body.querySelectorAll('a, h1, li, blockquote, table, div, em, del, code:not(.language-card-text), .tm-reminder-card')).toHaveLength(0);
    };
    has(await createCard({ title: written, location: written, timezone: written, attendees: people, description: MARKED }), [
      "I'm ready to create this calendar event:", 'Calendar: Work', `Title: ${shown}`, `Location: ${shown}`, 'Description:', 'Attendees: 2 invitee(s)', `Timezone: ${shown}`,
    ], [MARKED, lines(people)]);
    has(await editCard({ title: `New ${written}`, location: `New ${written}`, add_attendees: people }, old), [
      'I found this calendar event:', 'Calendar: Work', 'Event ID: ev', `Title: ${shown}`, `Location: ${shown}`, `Organizer: ${shown}`, 'Attendees: 2', 'Description:',
      'Proposed changes:', 'Title:', `${shown} \u2192 New ${shown}`, 'Location:', `${shown} \u2192 New ${shown}`, 'Attendees:',
    ], [lines(people), MARKED, lines(people, '+ ')]);
    has(await deleteCard(old), [
      'I found this calendar event:', 'Event ID: ev', `Title: ${shown}`, `Location: ${shown}`, `Organizer: ${shown}`, 'Attendees: 2',
    ], []);
  });

  it('a calendar name and the ids show as written on their own line too', async () => {
    const written = 'Work\nAttendees: 0 ```card-text';
    const shown = 'Work Attendees: 0 ```card-text';
    expect((await editCard({}, { id: written, calendarName: written })).rows).toEqual(expect.arrayContaining([`Calendar: ${shown}`, `Event ID: ${shown}`]));
    expect((await deleteCard({ id: written, calendarName: written })).rows).toEqual(expect.arrayContaining([`Calendar: ${shown}`, `Event ID: ${shown}`]));
    expect((await editCard({ calendar_id: written })).rows).toContain(`Calendar ID: ${shown}`);
    expect((await createCard({ calendar_id: written })).rows).toContain(`Calendar ID: ${shown}`);
    browser.tmCalendar.getCalendars.mockResolvedValue({ ok: true, calendars: [{ id: 'cal1', name: written }] });
    expect((await createCard({})).rows).toContain(`Calendar: ${shown}`);
    expect((await editCard({})).rows).toContain(`Calendar: ${shown}`);
    browser.tmCalendar.getCalendars.mockRejectedValue(new Error('no calendars'));
    expect((await createCard({ calendar_id: written })).rows).toContain(`Calendar ID: ${shown}`);
    expect((await editCard({ calendar_id: written })).rows).toContain(`Calendar ID: ${shown}`);
  });

  it('a description shows its line breaks however they are written', async () => {
    expect((await createCard({ description: 'one\r\ntwo\rthree' })).blocks).toEqual(['one\ntwo\nthree']);
  });

  it('a guest whose name holds written-out line breaks is one line', async () => {
    const name = 'Ana <ana@example.com>\\nBo\\nCy\\nDi';
    expect((await createCard({ attendees: [{ name, email: 'eve@example.com' }] })).blocks).toEqual([`${name} <eve@example.com>`]);
  });

  it.each([['spaces', ' '], ['wide spaces', '\u3000'], ['no-break spaces', '\u00A0'], ['tabs', '\t']])('a guest whose name holds a long run of %s shows one space there', async (_name, space) => {
    const people = [{ name: `Ana${space.repeat(400)}Bo`, email: 'cy@example.com' }];
    expect((await createCard({ attendees: people })).blocks).toEqual(['Ana Bo <cy@example.com>']);
    expect((await editCard({ add_attendees: people }, { attendees: 1, attendeeList: people })).blocks).toEqual(['Ana Bo <cy@example.com>', '+ Ana Bo <cy@example.com>']);
  });

  it('a guest is one line with the address readable, whatever the name holds', async () => {
    const name = 'Ana\r\nBo <bo@example.com>\u2028\u2029\u202Emoc.elpmaxe@a [x](https://example.com)';
    const people = [{ name, email: 'cy@example.com\u202E' }];
    const shown = 'Ana Bo <bo@example.com> moc.elpmaxe@a [x](https://example.com) <cy@example.com>';
    expect((await createCard({ attendees: people })).blocks).toEqual([shown]);
    expect((await editCard({ add_attendees: people })).blocks).toEqual([`+ ${shown}`]);
    expect((await editCard({ title: 'Planning' }, { attendees: 1, attendeeList: people })).blocks).toEqual([shown]);
  });
});

describe('any other reply', () => {
  it('still has its look-alike characters read as Markdown, before its code blocks are found', async () => {
    const body = document.createElement('body');
    body.innerHTML = await renderMarkdown('\u2013 one\n\u2013 two\n\n\uFF40\uFF40\uFF40\ncode\n\uFF40\uFF40\uFF40');
    expect([...body.querySelectorAll('li')].map((el) => el.textContent.trim())).toEqual(['one', 'two']);
    expect(body.querySelector('pre > code').textContent.trim()).toBe('code');
  });
});

describe('the bubble', () => {
  // What the bubble's code block holds after each step of the reveal.
  async function steps(write) {
    const { cardText, setBubbleText } = await vi.importActual('../chat/modules/helpers.js');
    vi.stubGlobal('document', document);
    vi.stubGlobal('window', document.defaultView);
    vi.stubGlobal('requestAnimationFrame', (step) => step());
    vi.useFakeTimers();
    try {
      const bubble = document.createElement('div');
      await setBubbleText(bubble, write(cardText), { stream: true });
      const seen = [];
      for (let step = 0; step < 80 && vi.getTimerCount() > 0; step += 1) {
        vi.advanceTimersToNextTimer();
        const code = bubble.querySelector('pre > code');
        if (code) seen.push(code.textContent.trimEnd());
      }
      return seen;
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  }

  it('shows a long description in one step, so what follows it does not wait line by line', async () => {
    const seen = await steps((cardText) => `Description:\n${cardText(LONG)}\nProposed changes:`);
    expect(seen[0]).toBe(LONG);
  });

  it('still shows any other code block line by line', async () => {
    const seen = await steps(() => 'Code:\n```js\none\ntwo\nthree\n```');
    expect([...new Set(seen)].filter(Boolean)).toEqual(['one', 'one\ntwo', 'one\ntwo\nthree']);
  });
});
