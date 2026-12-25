/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The calendar bridge refuses a write with text that quotes the arguments it was given (a time the zone skips, a time
// zone it does not know, an occurrence that is not one). After the user confirms the card, each flow logs that
// refusal at error level, which every build writes: by its length. The model and the chat still get the refusal.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const REFUSAL = 'timezone "Quillfeather/Nowhere" is not a time zone the calendar knows';

globalThis.browser = {
  tmCalendar: {
    createCalendarEvent: vi.fn(async () => ({ ok: false, error: REFUSAL })),
    modifyCalendarEvent: vi.fn(async () => ({ ok: false, error: REFUSAL })),
    deleteCalendarEvent: vi.fn(async () => ({ ok: false, error: REFUSAL })),
    getCalendars: vi.fn(async () => ({ ok: true, calendars: [] })),
  },
  storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) } },
  runtime: { sendMessage: vi.fn(async () => undefined) },
};
globalThis.requestAnimationFrame = vi.fn((fn) => setTimeout(fn, 0));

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
vi.mock('../chat/chat.js', () => ({ createNewAgentBubble: vi.fn(async () => ({ textContent: '', classList: { add: vi.fn(), remove: vi.fn() } })), appendSystemBubble: vi.fn(() => ({ querySelector: () => ({}) })) }));
vi.mock('../chat/fsm/core.js', () => ({ executeAgentAction: vi.fn(async () => {}) }));

const { log } = await import('../agent/modules/utils.js');
const { ctx } = await import('../chat/modules/context.js');
const { runStateCreateCalendarEventExec } = await import('../chat/fsm/calendarCreate.js');
const { runStateEditCalendarEventExec } = await import('../chat/fsm/calendarEdit.js');
const { runStateDeleteCalendarEventExec } = await import('../chat/fsm/calendarDelete.js');

beforeEach(() => {
  log.mockClear();
  ctx.state = null;
});

describe("a calendar flow's write refusal", () => {
  it.each([
    ['create', runStateCreateCalendarEventExec, { createEventArgs: { title: 'Offsite', start_iso: '2099-10-20T09:00:00', end_iso: '2099-10-20T10:00:00', calendar_id: 'cal1' } }, '[CalendarCreate] create failed'],
    ['edit', runStateEditCalendarEventExec, { editEventArgs: { event_id: 'evt', calendar_id: 'cal1', title: 'Renamed' } }, '[CalendarEdit] edit failed'],
    ['delete', runStateDeleteCalendarEventExec, { deleteEventArgs: { event_id: 'evt', calendar_id: 'cal1' } }, '[CalendarDelete] delete failed'],
  ])('%s: is logged by its length, and still reaches the model', async (name, run, session, line) => {
    const pid = `pid-refusal-${name}`;
    ctx.fsmSessions[pid] = { ...session };
    ctx.activePid = pid;

    await run();

    // Non-vacuous: the write was refused, the model gets the refusal's words, and the refusal was logged.
    expect(ctx.state).toBe('exec_fail');
    expect(ctx.fsmSessions[pid].failReason).toContain('Quillfeather/Nowhere');
    const logged = log.mock.calls.map(([message]) => String(message));
    expect(logged.some((message) => message.includes(line))).toBe(true);
    expect(logged.filter((message) => /quillfeather/i.test(message))).toEqual([]);
  });
});
