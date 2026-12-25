/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// calendarUnread.js – reads the calendars one by one and names the ones that could not be read (#466). The wording is
// the iOS app's (CalendarToolHelpers.withUnreadNote).

import { log } from "../../agent/modules/utils.js";
import { CHAT_SETTINGS } from "./chatConfig.js";

/**
 * The events of `calendars` between two ISO times, and the names of the calendars whose read failed. A calendar compares
 * an all-day event as midnight to midnight UTC, or, when its end is its start, as that one midnight, so hours of its own
 * day can lie outside that (#634). It is asked for two days more on each side: an event with a time is kept only when it
 * is in the range, an all-day one when the caller, who knows the days asked for, says so (`coversDay`). A calendar whose
 * download failed is not read when nothing of its saved copy is kept (#466).
 */
export async function readEachCalendar(calendars, fromIso, toIso, coversDay) {
  const from = Date.parse(fromIso);
  const to = Date.parse(toIso);
  const day = Number(CHAT_SETTINGS.msPerDay) || 86400000;
  const askedFrom = new Date(from - 2 * day).toISOString();
  const askedTo = new Date(to + 2 * day).toISOString();
  // Thunderbird's own rule (cal.item.checkIfInRange): an event without a length counts at its start.
  const inRange = ({ startMs, endMs }) => startMs < to && (endMs > from || (endMs === startMs && startMs === from));
  const items = [];
  const unread = [];
  for (const cal of calendars) {
    try {
      const found = await browser.tmCalendar.queryCalendarItems(askedFrom, askedTo, [cal.id]);
      if (!Array.isArray(found)) continue;
      const kept = found.filter((item) => (item.isAllDay ? coversDay(item) : inRange(item)));
      if (!kept.length && found[0]?.lastReadFailed) throw new Error("its last read failed");
      items.push(...kept);
    } catch (e) {
      log(`[TMDBG Tools] calendar ${cal.id} could not be read: ${e}`, "error");
      unread.push(cal.name || cal.id);
    }
  }
  return { items, unread };
}

/** `output`, followed by the calendars that could not be read; `output` as it is when there are none. */
export function withUnreadNote(output, unread) {
  if (!unread?.length) return output;
  const names = unread.map((name) => `"${name}"`).sort().join("; ");
  const note = `These calendars could not be read, so their events are not listed: ${names}. Tell the user they could not be read; do not say they have no events.`;
  return output ? `${output}\n\n${note}` : note;
}
