/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// calendarSeries.js – which occurrences of a repeating event the user means,
// for calendar_event_edit and calendar_event_delete alike: the scope a call
// gets, the question the user answers before every occurrence is changed or
// deleted, and what is refused. The iPhone app has the same rules
// (CalendarWhichOnes, CalendarSeriesQuestion, CalendarSeriesRefusal).

import { formatGregorianDay } from "../../agent/modules/gregorianDate.js";
import { ctx } from "./context.js";

// `which_ones`, as the assistant sorted the user's words (protocol 2.0.2), and
// the scope the calendar bridge takes for it (edit_scope, delete_scope).
// Anything else, "not_said" and a missing one included, means that the user
// has to say. "from_a_date_on" is refused.
const SCOPE_OF = { one: "this_only", every_one: "all" };
const FROM_A_DATE_ON = "from_a_date_on";

// The lines the add-on writes into the chat itself, whatever the assistant says.
const LINE_WAITS = "Nothing was changed yet.";
const LINE_REFUSED = "Nothing was changed.";

const ASK = "this event repeats, and TabMail needs the user's answer first, also when they already said all of them. Ask \"Just this one, or all of them, past ones too?\" in their language, with a question mark, and wait for their answer before you call again. Then pass which_ones 'one' with recurrence_id (the occurrence's start_iso as calendar_event_read shows it), or 'every_one'. Nothing was changed yet.";
const NEEDS_OCCURRENCE = "which_ones 'one' needs recurrence_id: the occurrence's start_iso as calendar_event_read shows it. Nothing was changed.";
const NO_OTHER_WAY = "Nothing was changed. Do NOT do it another way: not every one, no single dates one by one, and no new event unless the user says that they have ended the series themselves.";

/** What a call is told for a repeat rule on an event that repeats. */
export const REPEAT_RULE_REFUSED = {
  line: LINE_REFUSED,
  error: `TabMail can't make an existing event repeat, change when a series repeats (another day included), or set when it ends. Tell the user: "I can't change when a series repeats, so nothing was changed. You can do it in Thunderbird's calendar: open the event and choose Edit all occurrences." ${NO_OTHER_WAY}`,
};

/** The same on an event that does not repeat. */
export const MAKE_REPEAT_REFUSED = {
  line: LINE_REFUSED,
  error: `TabMail can't make an existing event repeat. Tell the user: "I can't make an event repeat, so nothing was changed. You can do it in Thunderbird's calendar: open the event and set Repeat." Nothing was changed. Do NOT create another event instead unless the user asks for it.`,
};

// "Thursday, December 31" for the date of an occurrence's start_iso, `offset`
// days later. The weekday is given because the assistant gets it wrong on its own.
function dateInWords(iso, offset = 0) {
  const day = new Date(`${String(iso).slice(0, 10)}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + offset);
  return formatGregorianDay(day.toISOString().slice(0, 10), { weekday: "long", month: "long", day: "numeric" });
}

// Thunderbird counts the last day of a series in, so the user ends it the day
// before. A deleted rest needs no new series.
function fromOneDateOnRefused(recurrenceId, deleting) {
  const [last, from] = recurrenceId
    ? [dateInWords(recurrenceId, -1), dateInWords(recurrenceId)]
    : ["<the day before>", "<the date they named>"];
  const again = deleting ? "" : ` Then I can create a new series from ${from}.`;
  return {
    line: LINE_REFUSED,
    error: `TabMail can't change or delete a series from one date on. Tell the user: "I can't change a series from one date on, so nothing was changed. You can end it in Thunderbird: open the event, choose Edit all occurrences and set it to repeat until ${last}.${again}" Then wait for their answer. ${NO_OTHER_WAY}`,
  };
}

/**
 * The occurrences a call means: `{ scope }` for the bridge, null for an event
 * that does not repeat (it has no occurrences, whatever the call gave), or
 * `{ error }` with what the assistant is told, and `line` with what the add-on
 * writes into the chat. `details` is the event as getCalendarEventDetails reads
 * it with the call's recurrence_id.
 */
export function occurrencesMeant({ whichOnes, recurrenceId, details, deleting = false }) {
  if (!details.isRecurring) return { scope: null };
  // From the first occurrence on is every one, which the user is asked about.
  const everyOneFromTheFirst = whichOnes === FROM_A_DATE_ON && details.recurrenceIdIsFirst === true;
  if (whichOnes === FROM_A_DATE_ON && !everyOneFromTheFirst) return fromOneDateOnRefused(recurrenceId, deleting);
  const scope = everyOneFromTheFirst ? "all" : Object.hasOwn(SCOPE_OF, whichOnes ?? "") ? SCOPE_OF[whichOnes] : null;
  if (!scope || (scope === "all" && !isAnswered(seriesOf(details)))) {
    askAbout(seriesOf(details));
    return { line: LINE_WAITS, error: ASK };
  }
  if (scope === "this_only" && !recurrenceId) return { error: NEEDS_OCCURRENCE };
  return { scope };
}

// ---------------------------------------------------------------------------
// The question before every occurrence is changed or deleted
// ---------------------------------------------------------------------------

// The series the assistant was told to ask about, by the user's turn it was
// told in. The chat's turns decide whether the user has answered; nothing is
// stored, so a turn that is gone (retried, dropped from the history, or from
// before a restart) means that the user is asked again.
const askedIn = new WeakMap();

const seriesOf = (details) => `${details.calendarId} ${details.id}`;
const turns = () => ctx.persistedTurns || [];

function askAbout(series) {
  const turn = turns().findLast((t) => t.role === "user");
  if (turn) askedIn.set(turn, new Set(askedIn.get(turn)).add(series));
}

/**
 * Whether the chat holds, in this order: the turn the assistant was told to
 * ask in, a question of the assistant, and a message of the user. Only the
 * newest such turn counts.
 */
function isAnswered(series) {
  const all = turns();
  const asked = all.findLastIndex((t) => askedIn.get(t)?.has(series));
  if (asked < 0) return false;
  const question = all.findIndex((t, i) => i > asked && t.role === "assistant" && t._type === "normal" && isQuestion(t.content));
  return question >= 0 && all.some((t, i) => i > question && t.role === "user");
}

/** A confirmation card for this event uses the user's answer up. */
export function cardShownFor(details) {
  for (const turn of turns()) askedIn.get(turn)?.delete(seriesOf(details));
}

// A question mark: Latin, full-width, Arabic, Armenian or Ethiopic. Greek
// writes it as a semicolon, so that one counts only in a text with Greek letters.
function isQuestion(text) {
  const said = String(text || "");
  return /[?\uFF1F\u061F\u055E\u1367]/.test(said) || (/[;\u037E]/.test(said) && /\p{Script=Greek}/u.test(said));
}
