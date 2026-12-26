/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// calendar_search.js – returns a compact, calendar-like summary grouped by calendar and date

import { formatGregorianDay } from "../../agent/modules/gregorianDate.js";
import { log } from "../../agent/modules/utils.js";
import { readEachCalendar, withUnreadNote } from "../modules/calendarUnread.js";
import { CHAT_SETTINGS } from "../modules/chatConfig.js";
import { toIsoNoMs } from "../modules/helpers.js";
import { recurrenceMark } from "../modules/recurrence.js";
import { momentsInZone, repeatedHourOffset, unknownZoneError, wallClockAt } from "../modules/repeatedHour.js";
import { createToolSessions } from "../modules/toolSessions.js";

// ====================================================================
// UNIFIED TIME NORMALIZATION SYSTEM
// ====================================================================

/**
 * Normalize any incoming time data to a consistent internal Date object in user timezone.
 * This is the SINGLE point of entry for all time data coming into our calendar logic.
 * 
 * @param {number|string|Date} timeInput - Timestamp in ms, ISO string, or Date object
 * @param {string} userTz - User timezone (optional, defaults to browser timezone)
 * @returns {Date} Normalized Date object in user timezone
 */
function normalizeTimeInput(timeInput, userTz = null) {
  try {
    const tz = userTz || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    
    let date;
    if (typeof timeInput === "number") {
      date = new Date(timeInput);
    } else if (typeof timeInput === "string") {
      date = new Date(timeInput);
    } else if (timeInput instanceof Date) {
      date = new Date(timeInput.getTime());
    } else {
      log(`[TMDBG TimeNorm] Invalid time input (${typeof timeInput})`, "error");
      return new Date();
    }
    
    if (isNaN(date.getTime())) {
      log(`[TMDBG TimeNorm] Invalid date created from a ${typeof timeInput}`, "error");
      return new Date();
    }
    
    // Convert to user timezone by creating a new Date that represents the same moment
    // but adjusted for display/calculation in the user's timezone
    const normalized = new Date(date.toLocaleString("en-US", { timeZone: tz }));
    
    log(`[TMDBG TimeNorm] Normalized a ${typeof timeInput} -> ${normalized.toISOString()} in tz=${tz}`);
    return normalized;
  } catch (e) {
    log(`[TMDBG TimeNorm] Error normalizing a ${typeof timeInput} time input: ${e}`, "error");
    return new Date();
  }
}

/**
 * Local midnight of a "YYYY-MM-DD" day string, so an all-day item's
 * normalized start/end sit on its own calendar date (#47). Never rendered —
 * all-day rows print "All day" and lead their day in the entry sort.
 */
function localMidnightOfDay(dayStr) {
  const [y, m, d] = String(dayStr).split("-").map((x) => Number(x));
  return new Date(y, m - 1, d, 0, 0, 0, 0);
}

/**
 * Create a day key from a normalized Date object.
 * Input MUST be already normalized via normalizeTimeInput().
 * 
 * @param {Date} normalizedDate - Date object already in user timezone
 * @returns {string} Day key in format "YYYY-MM-DD"
 */
function makeDayKeyFromNormalized(normalizedDate) {
  try {
    if (!normalizedDate || !(normalizedDate instanceof Date) || isNaN(normalizedDate.getTime())) {
      log(`[TMDBG TimeNorm] Invalid normalized date: ${normalizedDate}`, "error");
      return null;
    }
    
    const year = normalizedDate.getFullYear();
    const month = String(normalizedDate.getMonth() + 1).padStart(2, "0");
    const day = String(normalizedDate.getDate()).padStart(2, "0");
    
    const dayKey = `${year}-${month}-${day}`;
    log(`[TMDBG TimeNorm] Created day key: ${dayKey} from normalized date ${normalizedDate.toISOString()}`);
    return dayKey;
  } catch (e) {
    log(`[TMDBG TimeNorm] Error creating day key from normalized date ${normalizedDate}: ${e}`, "error");
    return null;
  }
}

// Per-argument summaries: the chat window's turn, or one headless run
const sessions = createToolSessions();

export function resetPaginationSessions() {
  try {
    sessions.resetTurn();
    log(`[TMDBG Tools] calendar_search: pagination sessions reset`);
  } catch (_) {}
}

function normalizeArgs(args = {}) {
  return {
    from_date: args?.from_date || "",
    to_date: args?.to_date || "",
    query: typeof args?.query === "string" ? args.query : "",
    timezone: typeof args?.timezone === "string" ? args.timezone : "",
  };
}

function sessionKey(args) {
  const norm = normalizeArgs(args);
  return JSON.stringify(norm);
}

function resolvePageSize() {
  const defSize = Number(CHAT_SETTINGS.calendarPageSizeDefault) || 10;
  const maxSize = Number(CHAT_SETTINGS.calendarPageSizeMax) || 100;
  let size = defSize;
  if (!Number.isFinite(size) || size <= 0) size = 10;
  if (size > maxSize) size = maxSize;
  return size;
}

/**
 * Args:
 * - from_date: optional ISO string (inclusive)
 * - to_date: optional ISO string (exclusive)
 * - page_index: optional page number (1-based), defaults to 1
 */
export async function run(args = {}, options = {}) {
  try {
    const bypass = options && options.__bypassQueryRequirement === true;
    const q = typeof args?.query === "string" ? args.query.trim() : "";
    if (!bypass && q.length === 0) {
      log(`[TMDBG Tools] calendar_search: missing required 'query'` , "error");
      return { error: "calendar_search requires a non-empty 'query' string" };
    }
    try {
      const hasSlash = /[\\\/]/.test(q);
      if (hasSlash) {
        log(`[TMDBG Tools] calendar_search: query contains slash/backslash (len=${q.length})`);
      } else {
        log(`[TMDBG Tools] calendar_search: query does not contain slash/backslash; len=${q.length}`);
      }
    } catch (_) {}
    const pageSize = resolvePageSize();
    const summarySessions = sessions.of(options.headlessRun);
    const sKey = sessionKey(args);
    const pageIndexArg = Number.isFinite(args?.page_index) ? Number(args.page_index) : 1;
    // A call for the first page tries a calendar that could not be read again; later pages stay with the saved result.
    if (!summarySessions[sKey] || (pageIndexArg <= 1 && summarySessions[sKey].unread.length)) {
      if (!browser.tmCalendar) {
        return { error: "calendar bridge not available" };
      }
      log(`[TMDBG Tools] calendar_search: using tmCalendar experiment bridge (new session)`);
      const summary = await buildCalendarSummary(args);
      if (summary.error) return { error: summary.error };
      const { days, order, unread } = summary;
      const flat = [];
      // Flatten per-day payloads for pagination stability
      for (const dayKey of order) {
        const dayPayload = days[dayKey];
        flat.push(dayPayload);
      }
      summarySessions[sKey] = {
        key: sKey,
        items: flat,
        pageSize,
        total: flat.length,
        unread,
      };
      log(`[TMDBG Tools] calendar_search: session created pageSize=${pageSize} totalDays=${flat.length}`);
    }

    const session = summarySessions[sKey];
    const totalPages = Math.max(1, Math.ceil(session.total / session.pageSize));
    const pageIndex = Math.max(0, pageIndexArg - 1);
    const safeIndex = Math.min(pageIndex, totalPages - 1);

    const start = safeIndex * session.pageSize;
    const end = start + session.pageSize;
    const pageItems = session.items.slice(start, end);

    // Guard against empty day payloads to avoid blank-only outputs
    const nonEmptyItems = pageItems.filter(
      (s) => typeof s === "string" && s.trim().length > 0
    );
    // With a calendar left out, "nothing found" says that it holds for the others only.
    let found = nonEmptyItems.join("\n\n");
    if (session.unread.length && !session.items.some((s) => s)) {
      found = `No calendar events found ${bypass ? "" : `matching '${q}' `}in the requested date range in the calendars that could be read.`;
    }
    const results = withUnreadNote(found, session.unread);
    const result = {
      results,
      page: safeIndex + 1,
      totalPages,
      // pageCount: pageItems.length,
      totalItems: session.total,
    };
    if (safeIndex + 1 < totalPages) {
      result.comment = `There are more pages of results. To get the next page, call this tool again with page_index: ${safeIndex + 2}`;
    }
    if (nonEmptyItems.length === 0) {
      log(`[TMDBG Tools] calendar_search: page ${safeIndex + 1} produced only blank items (pageItems=${pageItems.length})`);
    }
    log(`[TMDBG Tools] calendar_search: returning page ${safeIndex + 1} of ${totalPages} (daysOnPage=${pageItems.length}, nonEmptyDays=${nonEmptyItems.length})`);
    return result;
  } catch (e) {
    log(`[TMDBG Tools] calendar_search failed: ${e}`, "error");
    return { error: String(e || "unknown error in calendar_search") };
  }
}

async function buildCalendarSummary(args) {
  // Step 1: Get user timezone for consistent normalization
  const userTz = (typeof args?.timezone === "string" && args.timezone) || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  log(`[TMDBG CalendarSummary] Using user timezone: ${userTz}`);
  // The model's `timezone` is free text. A zone Intl rejects would make every
  // instant below fall back to "now" and give an empty or wrong listing, so it
  // is an error the model can correct, returned before the session is cached.
  const zoneError = unknownZoneError(userTz);
  if (zoneError) {
    log(`[TMDBG CalendarSummary] ${zoneError}`, "error");
    return { error: zoneError };
  }

  // Step 2: Normalize date range inputs
  const { fromIso, toIso } = resolveDateRange(args);
  const normalizedFromDate = normalizeTimeInput(fromIso, userTz);
  const normalizedToDate = normalizeTimeInput(toIso, userTz);
  log(`[TMDBG CalendarSummary] Normalized date range: ${normalizedFromDate.toISOString()} to ${normalizedToDate.toISOString()}`);
  
  let targetCalendars;
  try {
    targetCalendars = await browser.tmCalendar.listCalendars();
  } catch (e) {
    log(`[TMDBG CalendarSummary] listCalendars failed: ${e}`, "error");
    return { error: `failed to list calendars: ${String(e)}` };
  }
  if (!Array.isArray(targetCalendars)) targetCalendars = [];
  log(`[TMDBG CalendarSummary] query calendars=${targetCalendars.length} window=[${fromIso}..${toIso}]`);

  // The requested days. An all-day event covers the days from its start to the one before its end, or its start alone.
  const firstDayKey = makeDayKeyFromNormalized(normalizedFromDate);
  // Before the end is a moment before it, not an earlier clock time: a day whose midnight the clocks skip begins at 01:00.
  const endDayKey = makeDayKeyFromNormalized(normalizeTimeInput(Date.parse(toIso) - 1, userTz));
  const { items, unread } = await readEachCalendar(targetCalendars, fromIso, toIso,
    ({ startDay, endDay }) => startDay <= endDayKey && (startDay >= firstDayKey || endDay > firstDayKey));

  // Step 3: Normalize ALL calendar items immediately after retrieval
  const normalizedItems = items.map((item, index) => {
    try {
      // All-day items carry their own calendar date (`startDay`, #47). Their
      // `startMs` is UTC midnight of that date, which `normalizeTimeInput`
      // would place on the previous day for every user west of UTC.
      const normalizedStart = item.isAllDay && item.startDay
        ? localMidnightOfDay(item.startDay)
        : normalizeTimeInput(item.startMs, userTz);
      const normalizedEnd = item.isAllDay && item.startDay
        ? localMidnightOfDay(item.endDay || item.startDay)
        : normalizeTimeInput(item.endMs, userTz);
      const dayKey = item.isAllDay && item.startDay
        ? item.startDay
        : makeDayKeyFromNormalized(normalizedStart);
      // The last day it covers: its end is the moment after it, so one that ends at midnight, or an all-day one, covers
      // the day before that. An event without a length covers its start.
      const beforeEnd = new Date(normalizedEnd.getTime() - 1);
      const lastDayKey = beforeEnd > normalizedStart ? makeDayKeyFromNormalized(beforeEnd) : dayKey;
      
      const normalized = {
        ...item,
        normalizedStart,
        normalizedEnd,
        dayKey,
        lastDayKey,
        originalStartMs: item.startMs,
        originalEndMs: item.endMs
      };
      
      log(`[TMDBG CalendarSummary] Item ${index} -> dayKey=${dayKey} start=${normalizedStart.toISOString()}`);
      return normalized;
    } catch (e) {
      log(`[TMDBG CalendarSummary] Failed to normalize item ${index}: ${e}`, "error");
      return null;
    }
  }).filter(item => item !== null);
  
  log(`[TMDBG CalendarSummary] Normalized ${items.length} raw items -> ${normalizedItems.length} valid items`);
  try {
    const sampleKeys = Object.keys(normalizedItems[0] || {});
    log(`[TMDBG CalendarSummary] Sample normalized item keys: ${sampleKeys.join(",")}`);
  } catch (_) {}

  // Step 4: Optional post-filter by query across multiple fields (use normalized items)
  let filteredItems = normalizedItems;
  try {
    const raw = (args?.query || "").trim();
    if (raw) {
      // Parse quoted phrase and tokens
      let phrase = "";
      try {
        const m = raw.match(/"([^"]+)"/);
        if (m && m[1]) phrase = m[1].trim();
      } catch (_) {}
      let remainder = raw;
      try { remainder = raw.replace(/"[^"]+"/g, " "); } catch (_) {}

      // Replace path-like separators in unquoted remainder with spaces so "a/b" becomes tokens ["a","b"]
      let remainderSanitized = remainder;
      try {
        const before = remainder;
        remainderSanitized = remainder.replace(/[\\\/]+/g, " ");
        if (before !== remainderSanitized) {
          log(`[TMDBG CalendarSummary] sanitized separators in query (slashes->space)`);
        }
      } catch (_) {}

      const terms = remainderSanitized
        .split(/\s+/)
        .map((t) => t.trim())
        .filter((t) => t.length > 0);

      const lcPhrase = (phrase || "").toLowerCase();
      const lcTerms = terms.map((t) => t.toLowerCase());
      const hasQuoted = !!lcPhrase;
      try {
        const slashInTerms = lcTerms.some(t => /[\\\/]/.test(t));
        log(`[TMDBG CalendarSummary] post-filter parse: terms=${lcTerms.length} phraseLen=${(phrase||'').length} slashInTerms=${slashInTerms}`);
      } catch (_) { log(`[TMDBG CalendarSummary] post-filter parse: terms=${lcTerms.length} phraseLen=${(phrase||'').length}`); }

      filteredItems = normalizedItems.filter((it) => {
        try {
          const hay = [
            String(it.title || ""),
            String(it.description || ""),
            String(it.location || ""),
            String(it.organizer || ""),
            String(it.attendeeList || ""),
            String(it.url || ""),
          ]
            .join("\n")
            .toLowerCase();

          // All terms must match (AND)
          for (const t of lcTerms) {
            if (!hay.includes(t)) return false;
          }
          // Optional exact phrase match
          if (hasQuoted && !hay.includes(lcPhrase)) return false;
          return true;
        } catch (_) {
          return false;
        }
      });
      log(`[TMDBG CalendarSummary] post-filter applied len=${raw.length} terms=${lcTerms.length} phrase=${hasQuoted} kept=${filteredItems.length}/${normalizedItems.length}`);
    }
  } catch (e) {
    log(`[TMDBG CalendarSummary] post-filter error: ${e}`, "warn");
  }

  // Step 5: Group by day, then by calendar (using pre-normalized data). An event is listed on the day it begins, or, when
  // that is before the range, on the first requested day (#632).
  const listedItems = filteredItems
    .filter((it) => it.dayKey)
    .map((it) => ({ ...it, listedDayKey: it.dayKey < firstDayKey ? firstDayKey : it.dayKey }));
  const days = {};
  const order = [];

  // Determine if we should pre-create all days in range or only days with events
  const hasQueryFilter = args?.query && typeof args.query === "string" && args.query.trim().length > 0;
  
  // If there's a query filter, only include days that have matching events
  // If there's no query, show all days in the range (even if empty)
  const allDayKeys = new Set(listedItems.map((it) => it.listedDayKey));
  if (!hasQueryFilter) {
    for (let d = new Date(normalizedFromDate); d < normalizedToDate; d.setDate(d.getDate() + 1)) {
      const dayKey = makeDayKeyFromNormalized(new Date(d));
      if (dayKey && dayKey <= endDayKey) {
        allDayKeys.add(dayKey);
      }
    }
  }
  
  log(`[TMDBG CalendarSummary] hasQueryFilter=${hasQueryFilter} listedItems=${listedItems.length}/${filteredItems.length} uniqueDays=${allDayKeys.size}`);
  
  // Create day headers for all unique day keys
  const sortedDayKeys = Array.from(allDayKeys).sort();
  for (const dayKey of sortedDayKeys) {
    const dayHeader = formatDayHeader(dayKey, userTz);
    days[dayKey] = dayHeader;
    order.push(dayKey);
    log(`[TMDBG CalendarSummary] PRE-INIT: created day '${dayKey}' -> ${JSON.stringify(dayHeader)}`);
  }
  
  log(`[TMDBG CalendarSummary] PRE-INIT COMPLETE: total days=${Object.keys(days).length}, order=${order.length}`);
  log(`[TMDBG CalendarSummary] PRE-INIT KEYS: ${JSON.stringify(Object.keys(days))}`);
  log(`[TMDBG CalendarSummary] PRE-INIT ORDER: ${JSON.stringify(order)}`);

  // Process items using pre-computed normalized data
  for (const it of listedItems) {
    try {
      const calId = String(it.calendarId || "");
      const title = it.title || "(No title)";
      const dayKey = it.listedDayKey;
      
      log(`[TMDBG CalendarSummary] PROCESSING ITEM: dayKey='${dayKey}' normalizedStart=${it.normalizedStart.toISOString()}`);
      
      const beforeInsert = days[dayKey];
      log(`[TMDBG CalendarSummary] BEFORE INSERT: dayKey='${dayKey}' exists=${!!beforeInsert} type=${typeof beforeInsert}`);
      
      // Surface the rule on recurring entries, in the edit tool's own fields,
      // so the LLM can see until/count and reason about edit_scope. Without it,
      // the LLM saw only "(↻)" and couldn't tell a capped series from an
      // open-ended one — that confusion produced a real incident (LLM declared
      // an event "ended" when a successor series existed for later occurrences).
      let recurMark = "";
      if (it.isRecurring) recurMark = recurrenceMark(it.recurrence) || " (↻)";
      const eventId = it.id || "unknown";
      // All-day entries render as "All day" (iOS parity) — a clock range with
      // AM/PM cues would be a fabricated time for an item that has none. A
      // time in the hour the clocks repeat carries its UTC offset, as
      // calendar_event_read prints it. An event over several days names the
      // days it begins and ends, or it would read as one of the day it is
      // listed on.
      const severalDays = it.lastDayKey > it.dayKey;
      const startDate = severalDays ? `${it.dayKey} ` : "";
      const endDate = severalDays ? `${makeDayKeyFromNormalized(it.normalizedEnd)} ` : "";
      const timeRange = it.isAllDay
        ? `All day${severalDays ? `, ${it.dayKey} to ${it.lastDayKey}` : ""}`
        : `${startDate}${formatHour(it.normalizedStart, repeatedHourOffset(new Date(it.startMs).getTime(), userTz))} - ${endDate}${formatHour(it.normalizedEnd, repeatedHourOffset(new Date(it.endMs).getTime(), userTz))}`;
      const line = `${timeRange}: ${title}${recurMark}\tevent_id: ${eventId}`;
      const result = insertLine(days[dayKey], calId, line, it.isAllDay ? 0 : new Date(it.startMs).getTime());
      days[dayKey] = result;
      
      log(`[TMDBG CalendarSummary] AFTER INSERT: dayKey='${dayKey}' result=${!!result} type=${typeof result}`);
    } catch (e) {
      log(`[TMDBG CalendarSummary] item format error: ${e}`, "warn");
    }
  }

  // Convert structure to printable strings per day
  log(`[TMDBG CalendarSummary] CONVERT TO STRINGS: starting with ${Object.keys(days).length} days`);
  for (const dayKey of Object.keys(days)) {
    log(`[TMDBG CalendarSummary] CONVERT: processing dayKey='${dayKey}'`);
    const d = days[dayKey];
    log(`[TMDBG CalendarSummary] CONVERT: dayKey='${dayKey}' d=${!!d} type=${typeof d} hasCalendars=${!!(d && d.calendars)}`);
    if (!d) {
      log(`[TMDBG CalendarSummary] CONVERT ERROR: dayKey='${dayKey}' d is ${d}`, "error");
      continue;
    }
    if (!d.calendars) {
      log(`[TMDBG CalendarSummary] CONVERT ERROR: dayKey='${dayKey}' d.calendars is ${d.calendars}`, "error");
      continue;
    }
    const calendars = Object.keys(d.calendars).sort((a, b) => a.localeCompare(b));
    const lines = [];
    // For each calendar on this date, print in requested order
    for (const calName of calendars) {
      const entries = d.calendars[calName] || [];
      if (!entries.length) continue; // omit calendars with no entries
      lines.push(`calendar_id: ${calName}`); // calendar id
      lines.push(`date: ${d.prettyDate}`);
      lines.push(`timezone: ${d.timezone}`);
      // Rows sort by the moment they start, then by text. An all-day row has
      // no time: it renders "All day" and leads its day (iOS parity — the
      // grouped summary anchors all-day rows at the first instant of their
      // date). The printed clock is not the order the night the clocks go
      // back: "02:30 (UTC+1)" comes after "02:30 (UTC+2)", and "01:30 (UTC-8)"
      // after "01:30 (UTC-7)".
      const allDayFirst = (s) => (s.startsWith("All day") ? 0 : 1);
      entries.sort((a, b) => (allDayFirst(a.line) - allDayFirst(b.line)) || (a.sortMs - b.sortMs) || a.line.localeCompare(b.line));
      for (const entry of entries) {
        lines.push(entry.line);
      }
      lines.push("");
    }
    d.payload = lines.join("\n").trim();
    try {
      const calendarsEmitted = calendars.filter(cid => (d.calendars[cid] || []).length > 0);
      log(`[TMDBG CalendarSummary] day='${dayKey}' calendarsEmitted=${calendarsEmitted.length} totalCalendars=${calendars.length}`);
    } catch (_) {}
  }

  const flattened = {};
  for (const k of order) flattened[k] = days[k].payload;
  return { days: flattened, order, unread };
}

// The day key is already the user's local calendar day, so the header is that
// date as is, never an instant formatted in `tz` (#406: noon UTC of the key is
// the next day at UTC+12 and later). `tz` is only reported.
function formatDayHeader(dayKey, tz) {
  const pretty = formatGregorianDay(dayKey, { weekday: "long", year: "numeric", month: "long", day: "numeric" });
  return { timezone: tz, prettyDate: pretty, calendars: {} };
}


// A row and the moment it sorts by (epoch ms; 0 for an all-day row).
function insertLine(dayObj, calName, line, sortMs) {
  if (!dayObj) return dayObj;
  const map = dayObj.calendars;
  if (!map[calName]) map[calName] = [];
  map[calName].push({ line, sortMs });
  return dayObj;
}

// ensureDate function removed - replaced by normalizeTimeInput

// Explicit 12-hour cue appended to every timed entry — "05:00 (5 a.m.)",
// "17:30 (5:30 p.m.)". The 24-hour value stays the primary token (and the
// `timezone:` header still governs it); the parenthetical exists because the
// LLM has misread bare 24-hour ranges as the wrong half of the day (#31).
// Must stay byte-for-byte aligned with iOS `CalendarToolHelpers.twelveHourCue`.
function formatTwelveHourCue(hours24, minutes) {
  const meridiem = hours24 < 12 ? "a.m." : "p.m.";
  const h12 = hours24 % 12 === 0 ? 12 : hours24 % 12;
  const mm = minutes === 0 ? "" : `:${String(minutes).padStart(2, "0")}`;
  return `${h12}${mm} ${meridiem}`;
}

// `offsetLabel` ("UTC-4"), given only in the hour the clocks repeat, follows
// the 24-hour value: "01:30 (UTC-4) (1:30 a.m.)".
function formatHour(d, offsetLabel) {
  try {
    const hours = d.getHours();
    const minutes = d.getMinutes();
    const hh = hours.toString().padStart(2, "0");
    const mm = minutes.toString().padStart(2, "0");
    return `${hh}:${mm}${offsetLabel ? ` (${offsetLabel})` : ""} (${formatTwelveHourCue(hours, minutes)})`;
  } catch (_) { return ""; }
}

// makeDayKey function removed - replaced by makeDayKeyFromNormalized

// enumerateDayKeys function removed - replaced by direct date iteration with normalized dates

/**
 * The end of the day that begins at the moment `ms` in `timezone`, or on the
 * computer's clock with none named: the next day's first moment, not 24 hours
 * on, for the days the clocks change (#643). Null when no day begins then.
 */
function endOfDayFrom(ms, timezone) {
  if (!timezone) {
    const at = new Date(ms);
    const midnight = (daysOn) => new Date(at.getFullYear(), at.getMonth(), at.getDate() + daysOn).getTime();
    return midnight(0) === ms ? midnight(1) : null;
  }
  const day = wallClockAt(ms, timezone).digits.slice(0, 10);
  if (momentsInZone(day, timezone)?.[0] !== ms) return null;
  const next = new Date(Date.parse(day) + (Number(CHAT_SETTINGS.msPerDay) || 86400000));
  return momentsInZone(next.toISOString().slice(0, 10), timezone)[0];
}

function resolveDateRange(args) {
  let fromIso;
  let toIso;
  
  // Dates and times without an offset are on the clock of the zone named, else on the computer's (#635).
  const { timezone } = normalizeArgs(args);

  if (typeof args.from_date === "string" || typeof args.to_date === "string") {
    // Handle from_date
    const fromInZone = momentsInZone(args.from_date, timezone);
    if (fromInZone) {
      fromIso = toIsoNoMs(new Date(fromInZone[0]));
    } else if (typeof args.from_date === "string" && args.from_date) {
      // If no time component provided (only date), parse directly to avoid UTC midnight issues
      if (args.from_date.match(/^\d{4}-\d{2}-\d{2}$/)) {
        // Date-only format: parse year-month-day directly to create local date
        const [year, month, day] = args.from_date.split("-").map(x => parseInt(x, 10));
        const startOfDay = new Date(year, month - 1, day, 0, 0, 0, 0);
        fromIso = toIsoNoMs(startOfDay);
        log(`[TMDBG DateRange] from_date date-only detected -> parsed as y=${year} m=${month} d=${day} -> ${fromIso}`);
      } else {
        const fromDate = new Date(args.from_date);
        fromIso = toIsoNoMs(fromDate);
        log(`[TMDBG DateRange] from_date with time: ${fromIso}`);
      }
    } else {
      fromIso = toIsoNoMs();
    }
    
    // Handle to_date
    const isDay = /^\d{4}-\d{2}-\d{2}$/.test(args.to_date);
    const toInZone = momentsInZone(args.to_date, timezone);
    if (toInZone) {
      toIso = toIsoNoMs(new Date(isDay ? endOfDayFrom(toInZone[0], timezone) : toInZone.at(-1)));
    } else if (typeof args.to_date === "string" && args.to_date) {
      // If no time component provided (only date), parse directly to avoid UTC midnight issues
      if (args.to_date.match(/^\d{4}-\d{2}-\d{2}$/)) {
        // Date-only format: parse year-month-day directly to create local date at end of day
        const [year, month, day] = args.to_date.split("-").map(x => parseInt(x, 10));
        const endOfDay = new Date(year, month - 1, day, 23, 59, 59, 999);
        toIso = toIsoNoMs(endOfDay);
        log(`[TMDBG DateRange] to_date date-only detected -> parsed as y=${year} m=${month} d=${day} -> ${toIso}`);
      } else {
        const toDate = new Date(args.to_date);
        toIso = toIsoNoMs(toDate);
        log(`[TMDBG DateRange] to_date with time: ${toIso}`);
      }
    } else {
      const step = Number(CHAT_SETTINGS.msPerDay) || 86400000;
      const from = new Date(fromIso).getTime();
      toIso = toIsoNoMs(new Date(endOfDayFrom(from, timezone) ?? from + step));
    }
  } else {
    // Default behavior when no dates provided.
    // When the caller supplied a non-empty `query`, they are searching by name
    // and almost certainly want to find the event regardless of when it occurs
    // (e.g. "Weekly sync" — the LLM needs to see future occurrences to make
    // decisions about edit_scope / recurrence). A 1-day window is wrong here:
    // it caused the LLM to miss the second half of a split series and tell the
    // user "this event ends" when in fact a successor series existed for later
    // occurrences. Widen to past-30d through next-365d for name searches.
    // The no-query (overview) path keeps the original tight window so an
    // unsolicited summary doesn't return thousands of entries.
    const now = new Date();
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    if (timezone) start.setTime(momentsInZone(wallClockAt(now.getTime(), timezone).digits.slice(0, 10), timezone)[0]);
    const step = Number(CHAT_SETTINGS.msPerDay) || 86400000;
    const hasQuery = typeof args?.query === "string" && args.query.trim().length > 0;
    if (hasQuery) {
      const back = Number(CHAT_SETTINGS.calendarSearchDefaultDaysBack) || 30;
      const forward = Number(CHAT_SETTINGS.calendarSearchDefaultDaysForward) || 365;
      const rangeStart = new Date(start.getTime() - back * step);
      const rangeEnd = new Date(start.getTime() + forward * step);
      fromIso = toIsoNoMs(rangeStart);
      toIso = toIsoNoMs(rangeEnd);
    } else {
      const end = new Date(endOfDayFrom(start.getTime(), timezone));
      fromIso = toIsoNoMs(start);
      toIso = toIsoNoMs(end);
    }
  }
  
  log(`[TMDBG DateRange] resolved range: ${fromIso} to ${toIso}`);
  return { fromIso, toIso };
}

export const _testExports = {
  normalizeTimeInput,
  makeDayKeyFromNormalized,
  formatDayHeader,
  insertLine,
  formatHour,
  formatTwelveHourCue,
  localMidnightOfDay,
  resolveDateRange,
  normalizeArgs,
};
