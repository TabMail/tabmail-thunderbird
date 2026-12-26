/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// calendar_event_read.js – returns detailed entry/entries matching by calendar and start time

import { formatGregorianDay } from "../../agent/modules/gregorianDate.js";
import { log } from "../../agent/modules/utils.js";
import { readEachCalendar, withUnreadNote } from "../modules/calendarUnread.js";
import { CHAT_SETTINGS } from "../modules/chatConfig.js";
import { formatRecurrenceLine } from "../modules/recurrence.js";
import { instantsOnClock, momentsInZone, parseShownIso, toShownIso, unknownZoneError } from "../modules/repeatedHour.js";

export function resetPaginationSessions() {}

/**
 * Args:
 * - event_id: optional string; if provided with calendar_id, fetches the event directly
 * - calendar_id: optional string; used with event_id for direct lookup
 * - start_iso: ISO8601 start datetime (in `timezone`, else the user's); only needed when event_id is not available
 * - timezone: optional IANA zone start_iso is given in
 * - title: optional string; if provided, used to further filter matching entries (for start_iso search)
 * 
 * When event_id + calendar_id are provided, uses direct lookup.
 * Otherwise, searches ALL calendars by start time.
 */
export async function run(args = {}, options = {}) {
  try {
    if (!browser.tmCalendar) return { ok: false, error: "calendar bridge not available" };

    const eventId = String(args?.event_id || "").trim();
    const calendarId = String(args?.calendar_id || "").trim();
    const startIso = String(args?.start_iso || "").trim();
    const titleFilter = typeof args?.title === "string" ? args.title.trim() : "";
    const timezoneOverride = typeof args?.timezone === "string" ? args.timezone.trim() : "";

    // Direct lookup path: when event_id is provided
    if (eventId) {
      log(`[TMDBG Tools] calendar_event_read: direct lookup for event_id=${eventId}, calendar_id=${calendarId || "(all)"}`);
      try {
        const details = await browser.tmCalendar.getCalendarEventDetails(eventId, calendarId || null);
        log(`[TMDBG Tools] calendar_event_read: getCalendarEventDetails returned ok=${details?.ok}`);
        if (details && details.ok) {
          // Format the response using the same formatDetailed function
          const formattedResult = formatFromDetails(details);
          return { ok: true, results: formattedResult };
        } else {
          const errMsg = details?.unread?.length
            ? withUnreadNote("Event not found in the calendars that could be read.", details.unread)
            : details?.error || "event not found";
          log(`[TMDBG Tools] calendar_event_read: direct lookup failed (len=${String(errMsg).length})`, "warn");
          return { ok: false, error: errMsg };
        }
      } catch (e) {
        log(`[TMDBG Tools] calendar_event_read: direct lookup exception: ${e}`, "error");
        return { ok: false, error: String(e || "direct lookup failed") };
      }
    }
    
    // Fallback: search by start_iso (original behavior)
    if (!startIso) return { ok: false, error: "missing required argument: provide either 'event_id' or 'start_iso'" };
    // Before any calendar is read: thrown while one is, it would count as that calendar not being readable.
    const zoneError = timezoneOverride && unknownZoneError(timezoneOverride);
    if (zoneError) return { ok: false, error: zoneError };

    // Get all calendars
    let allCalendars = [];
    try {
      allCalendars = await browser.tmCalendar.listCalendars();
    } catch (e) {
      log(`[TMDBG Tools] calendar_event_read: listCalendars failed: ${e}`, "error");
      return { ok: false, error: `failed to list calendars: ${String(e)}` };
    }
    if (!Array.isArray(allCalendars)) allCalendars = [];

    // Always search ALL calendars
    const targetCalendars = allCalendars;
    log(`[TMDBG Tools] calendar_event_read: searching ALL calendars (${allCalendars.length} total)`);

    // Build a tight query window around the provided start: every instant it
    // names (both passes of a repeated hour, instantsNamedBy), or, printed
    // with its UTC offset, the one moment that names. Any other value with a
    // note in parentheses is not read (`new Date` may skip the note).
    const shown = parseShownIso(startIso);
    const start = shown ? new Date(shown.ms) : /[()]/.test(startIso) ? new Date(NaN) : new Date(startIso);
    if (isNaN(start.getTime())) return { ok: false, error: `invalid start datetime: ${startIso}` };
    const named = shown ? [shown.ms] : momentsInZone(startIso, timezoneOverride) ?? instantsNamedBy(startIso, start);
    const tol = Number(CHAT_SETTINGS.calendarEntryMatchToleranceMs) || 60000;
    const windowStart = new Date(Math.min(...named) - tol);
    const windowEnd = new Date(Math.max(...named) + tol);

    // All-day items start on their own calendar date (midnight in the zone
    // named, else local midnight), not on the UTC-midnight epoch the bridge
    // carries for a DATE (#47).
    const startsThen = (it) => {
      const s = it.isAllDay && it.startDay ? new Date(momentsInZone(it.startDay, timezoneOverride)?.[0] ?? `${it.startDay}T00:00:00`) : normalizeDate(it.startMs);
      return named.some((ms) => isWithinTolerance(s, new Date(ms), tol));
    };

    // Query all target calendars
    const { items: allItems, unread } = await readEachCalendar(targetCalendars, windowStart.toISOString(), windowEnd.toISOString(), startsThen);

    log(`[TMDBG CalendarEntry] total items from ${targetCalendars.length} calendars: ${allItems.length}`);
    try {
      const sampleKeys = Object.keys(allItems[0] || {});
      log(`[TMDBG CalendarEntry] window=[${windowStart.toISOString()}..${windowEnd.toISOString()}] sampleKeys=${sampleKeys.join(",")}`);
    } catch (_) {}

    // Filter by exact start (within tolerance) and optional title
    const matches = [];
    for (const it of allItems) {
      try {
        if (!startsThen(it)) continue;
        if (titleFilter && (String(it.title || "").trim() !== titleFilter)) continue;
        // Debug: log raw item shape for filtering
        try {
          const keys = Object.keys(it || {});
          const attendeesMeta = Array.isArray(it.attendeeList)
            ? `list_len=${it.attendeeList.length}`
            : `type=${typeof it.attendees}`;
          const descMeta = typeof it.description === "string" ? `len=${it.description.length}` : `type=${typeof it.description}`;
          log(`[TMDBG CalendarEntry] match calId=${it.calendarId || "unknown"} itemId=${it.id || ""} titleLen=${(it.title || "").length} startMs=${it.startMs} endMs=${it.endMs} attendees=${attendeesMeta} description=${descMeta} keys=${keys.join(",")}`);
        } catch (_) {}
        
        // Find the calendar object for this item
        const itemCal = allCalendars.find(c => c.id === it.calendarId) || { id: it.calendarId || "unknown" };
        if (it.recurrence?.until || it.recurrence?.count) {
          it.nextAfterEnd = (await browser.tmCalendar.getCalendarEventDetails(it.id, it.calendarId))?.nextAfterEnd;
        }
        matches.push(formatDetailed(it, itemCal));
      } catch (e) {
        log(`[TMDBG Tools] calendar_event_read: format error: ${e}`, "warn");
      }
    }

    if (matches.length === 0) {
      try {
        const calIds = targetCalendars.map(c => c.id).join(",");
        log(`[TMDBG CalendarEntry] no-match calIds=[${calIds}] tolMs=${tol} window=[${windowStart.toISOString()}..${windowEnd.toISOString()}] titleFilterLen=${(titleFilter || "").length} itemsQueried=${allItems.length}`);
      } catch (_) {}
      return { ok: true, results: unread.length ? withUnreadNote("No entries matched in the calendars that could be read.", unread) : "No entries matched." };
    }
    return { ok: true, results: withUnreadNote(matches.join("\n-----\n"), unread) };
  } catch (e) {
    log(`[TMDBG Tools] calendar_event_read failed: ${e}`, "error");
    return { ok: false, error: String(e || "unknown error in calendar_event_read") };
  }
}

function normalizeDate(msOrIso) {
  if (typeof msOrIso === "number") return new Date(msOrIso);
  if (typeof msOrIso === "string") return new Date(msOrIso);
  if (msOrIso && typeof msOrIso === "object" && typeof msOrIso.toISOString === "function") return new Date(msOrIso.toISOString());
  return new Date(0);
}

// The instants (epoch ms) a start_iso names: `start`, as JavaScript reads it,
// and for a time with no zone every instant the user's clock reads those
// digits at (instantsOnClock). The night the clocks go back, a bare time
// inside the repeated hour names both passes, and JavaScript reads it as the
// first, so an occurrence starting in the second pass was never found by its
// digits (#387).
export function instantsNamedBy(startIso, start) {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2}))?$/.exec(String(startIso));
  return [...new Set([start.getTime(), ...(m ? instantsOnClock(`${m[1]}:${m[2] || "00"}`) : [])])];
}

function isWithinTolerance(a, b, tolMs) {
  try { return Math.abs(a.getTime() - b.getTime()) <= tolMs; } catch (_) { return false; }
}

function safeGetCalendarName(cals, id) {
  try {
    const m = (cals || []).find((c) => c.id === id);
    return (m && (m.name || m.title || m.id)) || String(id || "");
  } catch (_) { return String(id || ""); }
}

// The weekday of a printed date, on a line of its own: the assistant gets it
// wrong when it works it out itself, and the *_iso values stay as the other
// tools take them.
const weekdayLine = (label, iso) => `${label}: ${formatGregorianDay(iso.slice(0, 10), { weekday: "long" })}`;

// A series with an end: the date it would have had next (nextAfterEnd). A new
// series that goes on from the old one starts there, and the assistant gets
// that date wrong too.
const nextAfterEndLines = (iso) => (iso ? [`next_date_after_series_end: ${iso}`, weekdayLine("next_weekday_after_series_end", iso)] : []);

function formatDetailed(it, cal) {
  const lines = [
    `calendar_id: ${cal.id}`,
    `event_id: ${it.id || ""}`,
  ];
  
  // Use naive ISO format for consistency with LLM input format, with the UTC
  // offset only in the hour the clocks repeat (toShownIso).
  // An all-day DATE is frame-free: render its own digits, never the epoch
  // re-expressed in the user's zone (which names the previous day west of UTC).
  const allDayFrame = !!(it.isAllDay && it.startDay);
  const startIso = allDayFrame ? `${it.startDay}T00:00:00` : toShownIso(new Date(it.startMs).getTime());

  // An occurrence's recurrence_id is its start, the value the edit tools take
  // to name it (they find the occurrence of the series that starts there).
  if (it.isOccurrence && it.recurrenceId) {
    lines.push(`recurrence_id: ${startIso}`);
  }

  const endIso = allDayFrame ? `${it.endDay || it.startDay}T00:00:00` : toShownIso(new Date(it.endMs).getTime());
  lines.push(`title: ${it.title || "(No title)"}`,
    `start_iso: ${startIso}`,
    weekdayLine("start_weekday", startIso),
    `end_iso: ${endIso}`,
    weekdayLine("end_weekday", endIso),
    `all_day: ${it.isAllDay ? "yes" : "no"}`);
  if (it.isRecurring) lines.push(`recurring: yes`);
  const recurrenceLine = formatRecurrenceLine(it.recurrence);
  if (recurrenceLine) lines.push(recurrenceLine);
  if (it.recurrence?.until) lines.push(weekdayLine("until_weekday", it.recurrence.until));
  lines.push(...nextAfterEndLines(it.nextAfterEnd));
  if (it.location) lines.push(`Location: ${it.location}`);
  if (it.organizer) lines.push(`Organizer: ${it.organizer}`);
  if (typeof it.transparency === "string") {
    const mapped = it.transparency === "free" ? "free" : "busy";
    lines.push(`transparency: ${mapped}`);
  }
  if (typeof it.exdates === "string" && it.exdates) {
    lines.push(`EXDATE: ${it.exdates}`);
  }
  // Attendees: prefer attendeeList (detailed), otherwise try to expand known structures
  const attendeeLines = buildAttendeeLines(it);
  if (attendeeLines.length) {
    lines.push(`attendees:`);
    lines.push(...attendeeLines.map(v => `- ${v}`));
  } else if (typeof it.attendees !== "undefined") {
    const count = Number(it.attendees) || 0;
    lines.push(`attendees: ${count}`);
  }
  if (typeof it.description === "string" && it.description.trim().length) {
    lines.push(`description: ${it.description}`);
  }
  if (it.conference_url) lines.push(`conference_url: ${it.conference_url}`);
  return lines.join("\n");
}

function buildAttendeeLines(it) {
  try {
    const lines = [];
    if (Array.isArray(it.attendeeList)) {
      for (const a of it.attendeeList) {
        const parts = [];
        if (a.name) parts.push(a.name);
        // Extract email from various possible fields, removing mailto: prefix if present
        let email = "";
        if (a.email) {
          email = String(a.email).replace(/^mailto:/i, "").trim();
        } else if (a.id) {
          email = String(a.id).replace(/^mailto:/i, "").trim();
        } else if (a.mail) {
          email = String(a.mail).replace(/^mailto:/i, "").trim();
        } else if (a.address) {
          email = String(a.address).replace(/^mailto:/i, "").trim();
        }
        // Always show email if available (this is the email used to add the attendee)
        if (email) parts.push(`<${email}>`);
        const role = a.role || a.participationRole || "";
        const status = a.participationStatus || a.status || "";
        const extra = [role, status].filter(Boolean).join(", ");
        const base = parts.join(" ");
        lines.push(extra ? `${base} (${extra})` : base);
      }
      return lines;
    }
    // Sometimes providers include attendees as a string array or object
    if (Array.isArray(it.attendees)) {
      for (const at of it.attendees) {
        if (typeof at === "string") {
          // If it's a string, try to extract email from mailto: format
          const email = at.replace(/^mailto:/i, "").trim();
          lines.push(email || at);
        } else if (at && typeof at === "object") {
          const nm = at.name || at.displayName || "";
          // Extract email from various possible fields, removing mailto: prefix if present
          let em = "";
          if (at.email) {
            em = String(at.email).replace(/^mailto:/i, "").trim();
          } else if (at.id) {
            em = String(at.id).replace(/^mailto:/i, "").trim();
          } else if (at.mail) {
            em = String(at.mail).replace(/^mailto:/i, "").trim();
          } else if (at.address) {
            em = String(at.address).replace(/^mailto:/i, "").trim();
          }
          // Always show email if available
          const base = [nm, em ? `<${em}>` : ""].filter(Boolean).join(" ");
          lines.push(base || JSON.stringify(at));
        }
      }
      return lines;
    }
    return lines;
  } catch (_) {
    return [];
  }
}

/**
 * An event's start_iso and end_iso as this tool shows them, from
 * getCalendarEventDetails (start/end in ms since epoch): an all-day DATE from
 * its own digits (#47), a timed one in the user's zone (with its UTC offset in
 * the hour the clocks repeat, toShownIso).
 */
export function shownEventTimesIso(details) {
  if (details?.isAllDay && details.startDay) {
    return { start_iso: `${details.startDay}T00:00:00`, end_iso: `${details.endDay || details.startDay}T00:00:00` };
  }
  return {
    start_iso: details?.start ? toShownIso(new Date(details.start).getTime()) : "",
    end_iso: details?.end ? toShownIso(new Date(details.end).getTime()) : "",
  };
}

/**
 * Format event details from getCalendarEventDetails API response
 * (different structure from queryCalendarItems)
 */
function formatFromDetails(details) {
  const lines = [
    `calendar_id: ${details.calendarId || ""}`,
    `event_id: ${details.id || ""}`,
  ];
  
  // Title
  lines.push(`title: ${details.title || "(No title)"}`);
  
  const shown = shownEventTimesIso(details);
  if (shown.start_iso) lines.push(`start_iso: ${shown.start_iso}`, weekdayLine("start_weekday", shown.start_iso));
  if (shown.end_iso) lines.push(`end_iso: ${shown.end_iso}`, weekdayLine("end_weekday", shown.end_iso));
  
  lines.push(`all_day: ${details.isAllDay ? "yes" : "no"}`);
  
  if (details.isRecurring) lines.push(`recurring: yes`);
  const recurrenceLine = formatRecurrenceLine(details.recurrence);
  if (recurrenceLine) lines.push(recurrenceLine);
  if (details.recurrence?.until) lines.push(weekdayLine("until_weekday", details.recurrence.until));
  lines.push(...nextAfterEndLines(details.nextAfterEnd));
  if (details.location) lines.push(`Location: ${details.location}`);
  if (details.organizer) {
    // Clean up organizer - remove mailto: prefix if present
    const organizer = String(details.organizer).replace(/^mailto:/i, "").trim();
    lines.push(`Organizer: ${organizer}`);
  }
  if (details.transparency) {
    lines.push(`transparency: ${details.transparency}`);
  }
  
  // Attendees
  if (Array.isArray(details.attendeeList) && details.attendeeList.length > 0) {
    lines.push(`attendees:`);
    for (const a of details.attendeeList) {
      const parts = [];
      if (a.name) parts.push(a.name);
      let email = "";
      if (a.email) {
        email = String(a.email).replace(/^mailto:/i, "").trim();
      }
      if (email) parts.push(`<${email}>`);
      const status = a.status || "";
      const base = parts.join(" ");
      lines.push(`- ${status ? `${base} (${status})` : base}`);
    }
  } else if (typeof details.attendees === "number" && details.attendees > 0) {
    lines.push(`attendees: ${details.attendees}`);
  }
  if (details.description?.trim()) lines.push(`description: ${details.description}`);
  
  return lines.join("\n");
}

export const _testExports = { safeGetCalendarName, isWithinTolerance, buildAttendeeLines, formatFromDetails, formatDetailed, normalizeDate };
