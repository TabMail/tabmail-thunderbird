# A calendar that could not be read is named, and a calendar is read whole

Recorded 2026-12-25 (#466). The iOS app does the same with the same words (tabmail-ios #1293).

## The rule

An empty list means "no events". So nothing between Thunderbird's calendar and the assistant's answer may turn a failure
into an empty or shorter list.

- **The bridge (`chat/experiments/tmCalendar`)** rejects: `listCalendars` when the calendars can't be listed,
  `queryCalendarItems` when one of the calendars throws, breaks off, gives no stream or takes longer than its 10 seconds.
  Before, each of these answered with `[]` or with the part that had arrived.
- **A failed download does not throw.** A network calendar answers with its saved copy, often nothing. No events together
  with one of these marks is "not read" (`lastReadFailed`, checked in Thunderbird 162); a saved copy that does give events
  is listed as it is, without a note. "No events" means none in the range asked for: the tools ask the calendar for two
  days more on each side (note 034), so each row from such a calendar carries `lastReadFailed`, and `readEachCalendar`
  names the calendar when it keeps none of them. The marks:
  - `getProperty("currentStatus")` is `READ_FAILED`. `MODIFICATION_FAILED` is a failed change, not a failed read.
  - `disabled` with `auto-enabled`: Thunderbird switched the calendar off itself after the server refused the download
    (a 4xx or 5xx answer, an expired password), until its next start. Its `currentStatus` says 0.
  - `readOnly` is true while `getProperty("readOnly")` is not set: a subscribed file that can't be parsed or decoded. Its
    `currentStatus` (`ICS_MALFORMEDDATA`, `CAL_UTF8_DECODING_FAILED`) is back to 0 after the bridge's own `refresh()`,
    which finds the file unchanged and does not parse it again.
- **A calendar the user turned off** (`disabled` without `auto-enabled`) is not listed, searched or named, as in
  Thunderbird's own views. It may well carry a failure from before. A read by id still looks into it and returns an event
  found there, but never names it. Thunderbird leaves the same marks when a server answers 410 (gone) or the user refuses
  its redirect, so such a calendar is left out like one the user turned off.
- **Failures Thunderbird leaves no mark for** still read as "no events" when the saved copy is empty: a CalDAV server's
  5xx answer to the first request, a subscribed file that is gone (404), an error inside the storage calendar's database,
  a failed change that overwrites `READ_FAILED`, and a first sync still running after the bridge's 1.2 s wait. In
  Thunderbird 140 also a connection that fails without an answer.
- **The tools** ask one calendar at a time (`readEachCalendar`, `chat/modules/calendarUnread.js`), because a rejection for
  several says nothing about which one, and add `withUnreadNote`'s line to every page. With a calendar left out, "nothing
  found" says that it holds for the calendars that could be read. When all were read, every answer is as before.
- **By id:** `getCalendarEventDetails` answers "event not found" with `unread`, the names of the calendars whose lookup
  threw or whose last read failed. Only `calendar_event_read` puts them into its answer.
- Within one user message the next page comes from the saved result (note 047), the note included. The first page asked for
  again, after a calendar could not be read, reads all of them again, so a retry can succeed (#413).

## No limit on the number of events

`getItems(filter, count, …)` was called with a count of 100. Thunderbird's storage gives the single events first and the
repeating ones after them, and cuts there: with 100 single events in the range, no repeating event was ever listed. A
search by name covers 395 days and compares names only afterwards, so it said "not found" about a weekly meeting that was
there. The count is 0 now, no limit; what goes to the model is paged by day as before.

Measured in Thunderbird 162 (note 052's way), one storage calendar of 4,990 single events, ten daily series and a weekly
one, about 9,000 occurrences over 395 days: Thunderbird reads them in about 0.1 s after the bridge's fixed 1.2 s wait. Our
own loop that turns them into rows took 1.2 s in one go and froze the window for that long, so it gives the main thread
back after every `ROWS_PER_TURN` rows; the longest stop was then 46 ms (184 ms with the Mac busy), and the search took
2.7 to 3.0 s in all, 2.4 s before.

`calendar_search.js` builds the set of the range's days once, before it goes through the events: built per event, a year
of that calendar was 3.5 million steps. Listing the whole range took 8 s on a busy Mac (load above 30), with a longest
stop of 81 to 110 ms.

## Tests

`test/calendarUnreadNamed.test.js` runs the three tools on the real bridge: every way a read fails, every page, the list of
calendars, by id, the days counted once per call, the time limit with its timers, and the weekly event behind 100 single ones.
