/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// calendarCardFullEvent.test.js: the create and edit confirmation cards show
// the full event: every guest with the address, and the whole description, each
// as plain text. The card's text goes through the chat's own renderer, and
// the checks read what the bubble then shows.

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
const { renderMarkdown } = await import('../chat/modules/markdown.js');
const { streamText } = await import('../chat/modules/helpers.js');
const { ctx } = await import('../chat/modules/context.js');

const { document } = new JSDOM('').window;

// The card the state shows, rendered: its body, and the texts shown as written (a fence in a title
// can put a block of its own around them).
async function shownCard(state, session) {
  ctx.activePid = 'pid';
  ctx.fsmSessions.pid = session;
  streamText.mockClear();
  await state();
  const body = document.createElement('body');
  body.innerHTML = await renderMarkdown(streamText.mock.calls[0][1]);
  const blocks = [...body.querySelectorAll('pre > code.language-card-text')].filter((el) => !el.querySelector('pre')).map((el) => el.textContent.replace(/\n$/, ''));
  return { body, blocks };
}
const createCard = (args) => shownCard(runStateCreateCalendarEventList, { createEventArgs: { calendar_id: 'cal1', title: 'Review', ...args } });
const editCard = (args, details = {}) => shownCard(runStateEditCalendarEventList, {
  editEventArgs: { event_id: 'ev', calendar_id: 'cal1', ...args },
  editEventDetails: { ok: true, id: 'ev', title: 'Review', attendees: 0, attendeeList: [], ...details },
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

beforeEach(() => { ctx.state = null; });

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
    const details = { attendees: 4, attendeeList: there.map((g) => ({ ...g, email: `mailto:mailto:${g.email.toUpperCase()}` })) };
    const removed = [...there.map(({ email }) => ({ email })), { email: 'zed@example.com' }];
    const { blocks } = await editCard({ add_attendees: added, remove_attendees: removed }, details);
    const shown = there.map((g) => ({ ...g, email: g.email.toUpperCase() }));
    expect(blocks).toEqual([lines(shown), [lines(added, '+ '), lines(shown, '- '), '- <zed@example.com>'].join('\n')]);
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

  it.each([
    ['ends in a fence', 'Sync ```', 'Room ```'],
    ['is a fence', '```', '~~~'],
    ["ends in the card's own marker", 'Sync ```card-text', 'Room ```card-text'],
    ["has the card's own marker on a line", 'Sync\n```card-text\n', 'Room\n```card-text'],
    ['opens a container', '```markdown\nSync', 'Room\n```'],
    ['has a fence character of another alphabet', 'Sync \uFF40\uFF40\uFF40', '\u1FEF\u1FEF\u1FEF'],
  ])('guests and descriptions show whole when the title or the place %s, on both cards', async (_name, title, location) => {
    const people = [{ name: '[Event](', email: 'ana@example.com' }, ...guests(2), { name: ') **x**', email: 'bo@example.com' }];
    const created = await createCard({ title, location, attendees: people, description: MARKED });
    // Fences in the title and the place can make a block of the text between them: theirs, not the card's.
    const expectWhole = ({ blocks }, texts) => expect(blocks.filter((text) => texts.includes(text))).toEqual(texts);
    expectWhole(created, [MARKED, lines(people)]);
    const edited = await editCard({ title: `New ${title}`, location: `New ${location}`, description: 'New **text**', add_attendees: people },
      { title, location, attendees: 4, attendeeList: people, description: MARKED });
    expectWhole(edited, [lines(people), MARKED, 'New **text**', lines(people, '+ ')]);
    // With no guests, the description is the block next to them.
    const alone = await createCard({ title, location, description: MARKED });
    expectWhole(alone, [MARKED]);
    for (const { body } of [created, edited, alone]) expect(body.querySelectorAll('a, h1, li, blockquote, table')).toHaveLength(0);
  });

  it('a description shows its line breaks however they are written', async () => {
    expect((await createCard({ description: 'one\r\ntwo\rthree' })).blocks).toEqual(['one\ntwo\nthree']);
  });

  it('a guest whose name holds written-out line breaks is one line', async () => {
    const name = 'Ana <ana@example.com>\\nBo\\nCy\\nDi';
    expect((await createCard({ attendees: [{ name, email: 'eve@example.com' }] })).blocks).toEqual([`${name} <eve@example.com>`]);
  });

  it('a guest is one line with the address readable, whatever the name holds', async () => {
    const name = 'Ana\r\nBo <bo@example.com>\u2028\u202Emoc.elpmaxe@a [x](https://example.com)';
    const people = [{ name, email: 'cy@example.com\u202E' }];
    const shown = 'Ana Bo <bo@example.com> moc.elpmaxe@a [x](https://example.com) <cy@example.com>';
    expect((await createCard({ attendees: people })).blocks).toEqual([shown]);
    expect((await editCard({ add_attendees: people })).blocks).toEqual([`+ ${shown}`]);
    expect((await editCard({ title: 'Planning' }, { attendees: 1, attendeeList: people })).blocks).toEqual([shown]);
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
