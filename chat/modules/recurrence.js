/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// One recurrence format for the calendar tools. The read tools show a rule in
// the same fields the create and edit tools take, so the model can pass back
// exactly what it read:
//
//   recurrence: {"freq":"WEEKLY","byDay":["MO","WE"],"until":"2099-12-31"}
//
// The calendar bridge (tmCalendar) produces that object from the stored rule;
// this module prints it and checks a `recurrence` argument before the
// confirmation card.

const FREQS = ["DAILY", "WEEKLY", "MONTHLY", "YEARLY"];
const DAY_CODE = /^(MO|TU|WE|TH|FR|SA|SU)$/;
const BY_DAY = /^(?:[+-]?(?:[1-9]|[1-4][0-9]|5[0-3]))?(MO|TU|WE|TH|FR|SA|SU)$/;
const PLAIN_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const FIELDS = ["freq", "interval", "count", "until", "byDay", "byMonthDay", "byMonth", "wkst", "other"];

export const OTHER_PARTS_NOTE = "the edit tool cannot express these; omit recurrence to keep the rule";

// On create there is no stored rule to keep, and leaving recurrence out would
// make an event that does not repeat, so the note says neither.
export const CREATE_OTHER_PARTS_NOTE = "the create tool cannot write these; tell the user to create this series in the calendar app";

/** `recurrence: {...}` for calendar_event_read, or "" when the event does not repeat. */
export function formatRecurrenceLine(recurrence) {
  if (!recurrence || typeof recurrence !== "object") return "";
  const line = `recurrence: ${JSON.stringify(recurrence)}`;
  return recurrence.other ? `${line} (${OTHER_PARTS_NOTE})` : line;
}

/** ` (↻ {...})` for the calendar_search / calendar_read listing, or "". */
export function recurrenceMark(recurrence) {
  if (!recurrence || typeof recurrence !== "object") return "";
  return ` (↻ ${JSON.stringify(recurrence)})`;
}

const INTERVAL_WORDS = {
  DAILY: ["daily", "days"],
  WEEKLY: ["weekly", "weeks"],
  MONTHLY: ["monthly", "months"],
  YEARLY: ["yearly", "years"],
};
const DAY_NAMES = { MO: "Monday", TU: "Tuesday", WE: "Wednesday", TH: "Thursday", FR: "Friday", SA: "Saturday", SU: "Sunday" };
const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const POSITION_WORDS = ["first", "second", "third", "fourth", "fifth"];

// 1 → first ... 5 → fifth, then 6th, 21st, 22nd, 23rd, 111th.
function positionWord(n) {
  if (n <= POSITION_WORDS.length) return POSITION_WORDS[n - 1];
  const teen = n % 100 >= 11 && n % 100 <= 13;
  const suffix = teen ? "th" : ({ 1: "st", 2: "nd", 3: "rd" }[n % 10] || "th");
  return `${n}${suffix}`;
}

// A signed position: 2 → second, -1 → last, -2 → second to last.
function signedPosition(n) {
  if (n === -1) return "last";
  return n < 0 ? `${positionWord(-n)} to last` : positionWord(n);
}

function byDayWords(code) {
  const m = BY_DAY.exec(code);
  if (!m) return code;
  const name = DAY_NAMES[m[1]];
  const pos = code.slice(0, code.length - 2);
  return pos ? `the ${signedPosition(Number(pos))} ${name}` : name;
}

/**
 * A stored rule (the bridge's recurrence fields) in words, as the iOS
 * confirmation card words it: `every 2 weeks on Monday, Wednesday (10 times)`.
 * "" when the rule cannot be fully stated (no `freq`, or `other` parts the
 * fields cannot express): a part left out would name a different rule. The last
 * day is written as the cards write a date.
 */
export function recurrenceInWords(recurrence) {
  if (!recurrence || typeof recurrence !== "object") return "";
  if (recurrence.other || !INTERVAL_WORDS[recurrence.freq]) return "";
  const r = recurrence;
  const [singular, plural] = INTERVAL_WORDS[r.freq];
  const interval = Number.isInteger(r.interval) ? r.interval : 1;
  const parts = [interval > 1 ? `every ${interval} ${plural}` : singular];
  if (Array.isArray(r.byMonth) && r.byMonth.length) {
    parts.push(`in ${r.byMonth.map((m) => MONTH_NAMES[m - 1] || String(m)).join(", ")}`);
  }
  if (Array.isArray(r.byMonthDay) && r.byMonthDay.length) {
    parts.push(`on ${r.byMonthDay.map((d) => (d < 0 ? `the ${signedPosition(d)} day` : `day ${d}`)).join(", ")}`);
  }
  if (Array.isArray(r.byDay) && r.byDay.length) parts.push(`on ${r.byDay.map(byDayWords).join(", ")}`);
  if (r.wkst) parts.push(`week starts ${DAY_NAMES[r.wkst] || r.wkst}`);
  // A rule with both ends stops at the earlier one, so both are said.
  const ends = [];
  if (Number.isInteger(r.count)) ends.push(`${r.count} ${r.count === 1 ? "time" : "times"}`);
  if (r.until) ends.push(`until ${r.until.replaceAll("-", "/")}`);
  if (ends.length) parts.push(`(${ends.join(", ")})`);
  return parts.join(" ");
}

/** True for `{}`, which clears an event's rule. */
export function isClearRecurrence(recurrence) {
  return !!recurrence && typeof recurrence === "object" && Object.keys(recurrence).length === 0;
}

function shown(value) {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function invalid(field, value, allowed) {
  return `recurrence.${field} has an invalid value "${shown(value)}": ${allowed}`;
}

function isValidPlainDate(s) {
  const m = PLAIN_DATE.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function isPositiveInteger(v) {
  return typeof v === "number" && Number.isInteger(v) && v > 0;
}

function listError(field, value, isValid, allowed) {
  if (!Array.isArray(value)) return invalid(field, value, `a list of ${allowed}`);
  for (const el of value) if (!isValid(el)) return invalid(field, el, allowed);
  return null;
}

/**
 * The tool error for a `recurrence` argument the tools cannot write, or null.
 * Checked before the confirmation card, so a field the read tools would never
 * show (an unknown key, a value outside its field's form, `other`) is refused
 * rather than written with a part silently dropped or changed. Combinations of
 * valid fields are not checked here (#275).
 *
 * `{}` clears the rule, so it is valid only where there is a rule to clear
 * (`canClear`, the edit tool). On create it would make a one-off event out of
 * a request to repeat, so it is refused there, and create's messages suggest
 * neither `{}` nor leaving recurrence out to keep a rule.
 */
export function recurrenceArgError(recurrence, { canClear }) {
  const clearHint = canClear ? ", or {} to clear the rule" : "";
  if (!recurrence || typeof recurrence !== "object" || Array.isArray(recurrence)) {
    return `recurrence has an invalid value "${shown(recurrence)}": an object of recurrence fields${clearHint}`;
  }
  if (isClearRecurrence(recurrence)) {
    return canClear ? null : `recurrence {} sets no rule: give freq, such as {"freq":"WEEKLY"}, or omit recurrence for an event that does not repeat`;
  }
  const r = recurrence;
  for (const key of Object.keys(r)) {
    if (!FIELDS.includes(key)) return `recurrence.${key} is not a recurrence field: use ${FIELDS.slice(0, -1).join(", ")}`;
  }
  if (!FREQS.includes(r.freq)) return invalid("freq", r.freq ?? "", `one of ${FREQS.join(", ")}${canClear ? " (use {} to clear the rule)" : ""}`);
  if ("interval" in r && !isPositiveInteger(r.interval)) return invalid("interval", r.interval, "a positive integer");
  if ("count" in r && !isPositiveInteger(r.count)) return invalid("count", r.count, "a positive integer");
  if ("until" in r && !(typeof r.until === "string" && isValidPlainDate(r.until))) {
    return invalid("until", r.until, "a date YYYY-MM-DD (the last day of the series)");
  }
  if ("byDay" in r) {
    const e = listError("byDay", r.byDay, (v) => typeof v === "string" && BY_DAY.test(v), "day codes MO..SU, optionally with a position such as 2TU or -1FR");
    if (e) return e;
  }
  if ("byMonthDay" in r) {
    const e = listError("byMonthDay", r.byMonthDay, (v) => Number.isInteger(v) && v !== 0 && v >= -31 && v <= 31, "integers from 1 to 31 or -31 to -1");
    if (e) return e;
  }
  if ("byMonth" in r) {
    const e = listError("byMonth", r.byMonth, (v) => Number.isInteger(v) && v >= 1 && v <= 12, "integers from 1 to 12");
    if (e) return e;
  }
  if ("wkst" in r && !(typeof r.wkst === "string" && DAY_CODE.test(r.wkst))) return invalid("wkst", r.wkst, "one of MO, TU, WE, TH, FR, SA, SU");
  if ("other" in r) return invalid("other", r.other, canClear ? OTHER_PARTS_NOTE : CREATE_OTHER_PARTS_NOTE);
  return null;
}

/**
 * The tool error for a new series whose last day (`until`) is before its first,
 * or null: it would not repeat (Thunderbird keeps only its start). The end date
 * of an older series is easily taken over with the rest of its rule.
 */
export function endBeforeStartError(until, startDay) {
  if (!until || until >= startDay) return null;
  return `recurrence.until "${until}", the last day of the series, is before its start on ${startDay}, so it would not repeat. If that date comes from an older series, it is that one's last day: leave until out for a series that goes on. Otherwise ask the user for its last day, then retry`;
}

/**
 * The tool error for an edit that restates the rule of a series whose stored
 * rule has parts the tools cannot express, or null. Restating it would drop
 * those parts. `{}` (stop repeating) is not a restatement.
 */
export function otherPartsRefusal(recurrenceArg, storedRecurrence) {
  if (!recurrenceArg || isClearRecurrence(recurrenceArg)) return null;
  const parts = storedRecurrence && typeof storedRecurrence === "object" ? storedRecurrence.other : "";
  if (!parts) return null;
  return `this series repeats in a way the edit tool cannot express (${parts}); omit recurrence to keep it, or change the repeat in the calendar app`;
}
