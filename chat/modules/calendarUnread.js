/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// calendarUnread.js – reads the calendars one by one and names the ones that could not be read (#466). The wording is
// the iOS app's (CalendarToolHelpers.withUnreadNote).

import { log } from "../../agent/modules/utils.js";

/** The events of `calendars` between two ISO times, and the names of the calendars whose read failed. */
export async function readEachCalendar(calendars, fromIso, toIso) {
  const items = [];
  const unread = [];
  for (const cal of calendars) {
    try {
      const found = await browser.tmCalendar.queryCalendarItems(fromIso, toIso, [cal.id]);
      if (Array.isArray(found)) for (const item of found) items.push(item);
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
