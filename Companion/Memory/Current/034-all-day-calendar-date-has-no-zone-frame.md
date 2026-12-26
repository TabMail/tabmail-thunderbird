# An all-day calendar item is a DATE with no zone; never key it by its epoch

An RFC 5545 all-day value (`DTSTART;VALUE=DATE`) has no time zone and no instant. ical.js, which
backs `calIDateTime`, deliberately skips zone conversion for `isDate` values, so
`toEpochMsUTC(startDate)` and `startDate.nativeTime` of a floating DATE (an imported all-day event)
yield **UTC midnight of the calendar date**. Every consumer that re-expresses that epoch in the
user's zone then names the **previous day** anywhere west of UTC (#47): the grouped summary put a
holiday under the day before, and the `start_iso` the summary printed did not find the item on
lookup.

**Correction (#265, 2026-11-09):** "a DATE's epoch time is UTC midnight" holds only for a floating or
UTC DATE. `nativeTime` is `toUnixTime()`, which subtracts the DATE's own zone offset
(`Time.utcOffset`: 0 only for floating and UTC), so a DATE that carries a zone (an all-day event
made in a zone, as TabMail's create does: `toCalIDateTime` in the user's zone, then `isDate = true`)
reports midnight **in that zone**. Day arithmetic on a DATE therefore uses its digits, and comparisons use `compare`, never the epoch, whatever zone
it carries. The harness's DATE follows its zone too.

**Written with no zone (#303, 2026-11-10):** every all-day value the bridge builds from a create or
an edit is now a DATE with no zone, as Thunderbird's own event dialog writes one
(`calendar-item-iframe.js` `onUpdateAllDay`: `gStartTimezone = gEndTimezone = cal.dtz.floating`).
`asAllDayDate(dt)` sets `isDate = true` and relabels `dt` floating (`cal.timezoneService.floating`;
the digits stay as read, a relabel converts nothing). Its callers:
- `createCalendarEvent` (start and end);
- `toCalIDateTimeInFrameOf`, which returns it first for an all-day edit, so every edit (whole
  series, one occurrence) gets a floating DATE. An all-day edit is one
  with `all_day: true`, or one that leaves `all_day` out on an all-day item: the edit keeps the
  item's kind, as the edit tool's schema says ("Leave empty to keep existing"). Before #309 a missing
  `all_day` read as false, so new dates for an all-day event made it a timed one at midnight. This
  is the one place an edit's kind is decided: `applyDurationPreservation` (and its mirror) writes
  the converter's values as given (`test/calendarEditKeepsAllDay.test.js`). Two edits of an
  all-day item are refused before anything is written (`editTimesError`, `allDayEditError` until
  #350, which also refuses a start and an end of different kinds and a timed end before the start;
  an end alone keeps the item's own start, so its all-day end is compared with that start, after the times are
  applied, in `modifyCalendarEvent`), and the message tells the
  assistant to ask the user: a `start_iso` or `end_iso` with a time of day and no `all_day` (the
  user may want a timed event or that date all day; a date at midnight, `T00:00:00` as the read
  tools show one, is a date), and an all-day end on or before the start (an all-day end is the day
  after the last day, RFC 5545 DTEND is exclusive, so it would be a zero-length event). Until this
  refusal, #309's converter kept such an edit all-day and dropped the time unasked. The edit tool
  gets these refusals before its confirmation card, so the assistant can ask the user first:
  `_runEditCalendarEvent` calls `modifyCalendarEvent` with `check_only: true` for every edit (#339;
  until then only for an edit that gives times), and the bridge runs the same edit up to its first
  write and returns without writing, so the rule is not copied into the tool.
  A create has the same end rule (#316):
  `createCalendarEvent` refuses an all-day event whose end is on or before its start, before
  anything is written, with a message that says what to send (the next day as `end_iso`), and the
  create tool gets it before its card the same way (`check_only` on `createCalendarEvent`, sent
  with the times (and `timezone` when given), the calendar and `all_day` only). A create's kind
  is stated, so it has no time-of-day refusal (`test/calendarCreateAllDayEnd.test.js`);
- `asAllDayItem` (below), for a stored series. Relabelling a DATE moves none of the series' dates:
  Thunderbird's `onStartDateChange` diffs the two starts in UTC, where a DATE keeps its digits.

Why it matters beyond display: ical.js compares a rule's UNTIL with each occurrence by instant
(`toUnixTime`), and a bare-date UNTIL is at offset 0, so west of UTC an all-day series with a zoned
start lost its last day. A floating DATE's instant is its digits at
offset 0, so the last day is admitted.

**Every write of an all-day series writes plain dates (#329, 2026-11-10; Google Calendar's rule: an
all-day value is a DATE with no zone, and a date-start rule's UNTIL is a plain date).** Series stored
with zoned all-day DATEs (TabMail's before #303, or another app's) are not migrated; the next write
rewrites them. `asAllDayItem(item)` relabels, through `asAllDayDate`, every DATE of an all-day item:
DTSTART and DTEND, each EXDATE and RDATE date, and each changed occurrence's RECURRENCE-ID and its own
DTSTART/DTEND when they are dates (the exception is cloned, relabelled and stored again with
`modifyException(ex, true)`, which replaces the entry under the same `getRidKey`, as
`onStartDateChange` re-keys one). Timed values in those lists (an occurrence moved to a time of day,
a date-time EXDATE or RDATE) are left as they are. A rule's date-time UNTIL (released versions up to
v1.11.1 wrote every UNTIL as a UTC date-time from `new Date(until)`, and some apps do) is written as
a plain date: the bound's date in the start's stored zone, which is the last day Thunderbird shows
for the zoned series (ical.js compares the bound with each start at midnight in that zone). So a
bound in the local evening west of UTC does not gain the next day and one at local midnight east of
UTC does not lose its day. A date-only bound older versions wrote as `T000000Z` keeps the day it
showed (west of UTC, the day before the date the user gave); restoring the given date there would
move the other forms, and old data gets no code of its own, so it is left as shown (decided
2026-11-10; the user can give the series a new last day). The digits stay, so nothing moves:
`onStartDateChange` diffs the starts in UTC, where a DATE keeps its day (diff zero; comm-central also
converts each RECURRENCE-ID into the new start's or a matching RDATE's zone, which for a DATE is a
relabel), and `getRidKey` of a zoned DATE is its digits (converted to UTC, a relabel), so a changed
occurrence and an excluded date stay keyed to their occurrence. Its callers: an edit of the whole
series (`modifyCalendarEvent`, scope series, before its excluded dates and time change, also a
title-only edit), and a delete of one occurrence. `addExdateToItem` writes an all-day RECURRENCE-ID as a plain date. A one-occurrence edit
(this_only) writes no series dates: the series keeps whatever zone it has, the exception's
RECURRENCE-ID is the series' slot as stored, and its new dates are plain (`toCalIDateTimeInFrameOf`);
since #298 it refuses `exdates_add` (050; superseded: its `exdates_add` were written plain on the zoned
parent, keyed by date, a write the immutable stored series never took). A rewritten series
west of UTC with a date UNTIL regains the day its UNTIL names, which Thunderbird dropped from the
zoned copy (the date the user and Google read it as); that is the only occurrence change (a
date-time UNTIL keeps its last day, above). Superseded (#303 to #329): stored zoned series were left as they were, only an edit that restated their dates
or wrote a rule rewrote the start and end floating. The harness moves dates as Thunderbird does for this: its
`onStartDateChange` diffs two DATEs by their days (in UTC, relabelled; read field by field, so a
Thunderbird date from `test/fixtures/mozilla` takes part too), and a DATE's `addDuration` adds whole
days only (ical.js `Time.adjust`). Pinned by `test/calendarAllDayHasNoZone.test.js`
and `test/calendarRecurrenceNative.test.js` (Thunderbird's own ical.js: the zoned start loses the
UNTIL's day, the rewritten one keeps it)
(TZ=America/Vancouver; harness `timezoneService.floating` is `FLOATING_ZONE`).

## The frame-free contract (PR #48)

- The bridge (`tmCalendar.sys.mjs`) emits `isAllDay`, `startDay`, `endDay` (`YYYY-MM-DD` from the
  DATE's own `year`/`month + 1`/`day` — `calIDateTime.month` is 0-based) on every `queryCalendarItems`
  row and on `getCalendarEventDetails`. `startMs`/`endMs` stay UTC midnight; they are still the sort
  key for timed items.
- An all-day `RECURRENCE-ID` is a DATE too. The bridge emits it as `${day}T00:00:00`
  (`allDayNaiveIso`), the shape `toNaiveIso` round-trips unchanged. `toNaiveIso` reads a bare `YYYY-MM-DD` from the model
  as that date at `T00:00:00` (#313; before, `new Date` read it as UTC midnight, a day early west of
  UTC), and returns null for input that is not a date, which the create and edit tools refuse before
  the card instead of using the current time. A `start_iso`/`end_iso` given with a `timezone` is that
  zone's wall clock: the create and edit tools pass the zone, and `toNaiveIso(iso, timezone)` keeps the
  string's digits (checked zone-free, `wallClockDigits`), never reading them on the system clock, which
  moved a time in the computer's own skipped hour by an hour although the named zone has it (#385). A
  time the named zone itself skips is passed on as given; the bridge decides it in that zone. Without a
  `timezone` (and for `recurrence_id`, always on the user's clock) the reading is unchanged
  (`test/calendarToolDates.test.js`, `test/helpers.test.js`). A timed create given no end (#393) gets
  its default end from the start AS THE CALENDAR STORES IT (`ensureTimes`): the start's digits placed in
  the named zone, or with no `timezone` on the user's clock (where `toNaiveIso` read a bare start), as
  ical.js places them (`instantOfWallClockInZone`; `Timezone.utcOffset`: a repeated time is the second
  pass, a skipped one takes the offset after the change; offsets from `repeatedHour.js` `wallClockAt`),
  plus the default length as elapsed time, printed on the same clock by #387's printer `toShownIso`: the
  plain wall clock, or, inside the hour the clocks repeat, that time with its UTC offset
  (`2027-11-07T01:15:00 (UTC-4)`). The bridge's create reads such an end as that moment
  (`momentNamedBy`) and stores it as an edit stores a time given so (`createEndAt`, through
  `intoFrameOf`/`atInstantInFrameOf`): in the start's zone whenever the zone can name the moment (the
  second pass included), and as a UTC value only for the first pass, which the zone cannot name (an edit
  refuses that time, TB #441, owner's call). A UTC value is only wrong for a series START (it drifts an
  hour across a clock change); for an END, Thunderbird builds each occurrence from its start plus the
  stored length (`createProxy`), so later occurrences last the default length. Measured in the harness: the
  FIRST occurrence of such a series, expanded by `createProxy`, lasts 1h45 (its start plus 45 minutes by the
  clock lands in the second pass), as for any series whose first night spans a clock change (ADR-031);
  the stored DTEND is exact. The tool's start placement (`instantOfWallClockInZone`) is a copy of the
  bridge's (`toCalIDateTime`'s `resetTo`), since neither can import the other; a comment at each names the
  other and an agreement test pins both passes of the repeated hour and the skipped hour (decided
  2026-11-13). The card prints the end through `formatCardTime`. A create given its own end still takes
  bare times only (a value with a note in parentheses is "cannot read"). Before: `new Date(start_iso)`
  read the digits on the computer's clock and wrote a UTC `Z` end, off by the difference between the
  zones (an end before the start east of the named zone); after the first fix (2026-11-12) the zoned end
  was a naive wall clock, which in the first pass of the repeated hour the calendar read an hour later
  (owner 2026-11-13: write the exact end in the offset form, never refuse); and a bare start in the
  repeated hour was read as the first pass while the bridge stores the second, so its end came out
  before its start (accepted: the bridge checks end after start only for all-day events). Which pass a
  bare create time means is TB #437; the default end follows whatever pass the start is stored at. The
  length is elapsed, as iOS does it (`toolInstant` + interval). Pinned by `test/calendarToolDates.test.js`
  (Thunderbird's own ical.js as the oracle around New York's clock changes, two computer zones for
  London) and `test/calendarCreateDefaultEnd.test.js` (tool to the real bridge's write on Thunderbird's
  own dates; the clock changes found from today; the stored start, end and their zones compared; the
  placement agreement; a repeating create read back through the bridge).
- Consumers key an all-day row by `startDay`, never by the epoch: `calendar_search` uses
  `localMidnightOfDay(startDay)` for the day key and ordering; `calendar_event_read` renders
  `start_iso`/`end_iso` as `${day}T00:00:00` and matches a `start_iso` lookup on the day.
- `calendar_search` lists every event that covers a requested day (#632): on the day it begins, or on the
  first requested day when it began earlier. The last day covered is the day of the moment before the end
  (for an all-day event the day before `endDay`), so an event that ends at midnight does not reach into the
  next day. The row of an event over several days names its dates: `All day, 2099-12-20 to 2099-12-27: …`
  and `2099-12-20 10:00 (10 a.m.) - 2099-12-27 17:00 (5 p.m.): …`; a one-day row is as before
  (`test/calendarEventUnderWay.test.js`).
- The confirmation cards (#312, #358) are consumers too. The edit and delete cards read the stored
  times through `shownEventTimesIso(details)` (keyed by `startDay`/`endDay`), never
  `new Date(details.start)`, and the edit, delete and create cards print every start and end through
  ONE formatter, `formatCardTime(naiveIso, { allDay, endAfter, timezone })` in `chat/modules/helpers.js`.
  An all-day value prints as `<Weekday> YYYY/MM/DD` from its date digits only, never through the
  DATE's epoch or a zone: the weekday and the day before come from `new Date(Date.UTC(y, m - 1,
  d + shift))` read back through the getUTC* getters only (the zone-free day arithmetic
  `isValidPlainDate` uses; a local getter names the previous day
  west of UTC, a local constructor the previous day east of it); an all-day end prints the last
  day, the day before the exclusive DTEND, never before the start shown beside it (`endAfter`), so a
  DTEND equal to DTSTART shows one day, as Google Calendar does. A timed value prints through
  `formatNaiveIsoInTimezone`, unchanged. All-day change lines read **Start date**/**End date** (the
  new value's kind decides), timed ones **Start time**/**End time**. A new value's kind is `all_day`
  when given, else the event's own. The edit card decides "changed" by the naive values and their
  kinds (all-day by day; timed by digits, and always shown when `timezone` is given), not by
  comparing formatted strings, which outside UTC showed an unchanged all-day start as a change. The
  Scope line names an all-day occurrence (`recurrence_id`) by its date, taking
  the kind from the event read. Pinned by `test/calendarCardAllDayDates.test.js` (Thunderbird's own
  dates, west and east of UTC, plus a four-year sweep from today over every month end, year end and
  leap day against a local-noon oracle).
- The chat's event links and @-mention list are consumers too (#407). `resolveEventDetails`
  (`chat/modules/entityResolver.js`) passes `isAllDay`/`startDay`/`endDay` through as `allDay`/`startDay`/`endDay`.
  The event-link tooltip (`markdown.js` `showTooltip`) prints an all-day event's days through
  `formatGregorianDay` (last day by `allDayLastDay`, shared with `formatCardTime`), and the @-mention
  list's `startDate` is built from `startDay` (UTC midnight of the digits, formatted with
  `timeZone: "UTC"` in the user's locale), never from `start`. Before, both named the previous day
  west of UTC, and typing the event's own date did not find it in the list. Pinned by
  `test/eventLinkAllDayTooltip.test.js` (the real bridge, the real markdown and mentionAutocomplete
  modules, three zones west of UTC and Auckland).

## Invitations in email (#412)

`email_read` (and the FTS indexer, which stores the same text) summarises a `text/calendar` part with
`chat/modules/icsParser.js`. A `DTSTART;VALUE=DATE` is never turned into an instant there:
`parseDateTimeBasic` returns only its digits (`utcMs: null`), and the event is emitted with
`all_day: true`, `start.date`, `end.last_date` (the day before the exclusive DTEND, never before the
start; a day DURATION counts the same way) and `when: "all day, <Weekday> YYYY/MM/DD[ to ...]"`,
weekday from `formatGregorianDay`. Before, UTC midnight printed in the user's zone named the previous
day west of UTC with clock times. The index stores the raw invite parts and `email_read` formats them as it reads (ADR-032), so this
fix reaches every indexed message. A row indexed before stored the formatted text; it is never shown:
`email_read` re-derives the invite from the message (`safeGetFull` `skipIndex`) and writes the raw
parts back, and offline shows the body without the invite. (Superseded wording, 2026-11-12: "rows
indexed before the fix keep the old text in `message_meta.parsedIcsAttachments`, `email_read` serves
that copy, and a reindex rewrites the same stored text".)
Pinned by `test/emailReadAllDayInvite.test.js` (real email_read + parser, LA/Honolulu/New York/Auckland).

## The second filter that dropped the item

`queryCalendarItemsInternal` asked the provider for items in `[start, end)` and then re-filtered
the answer with `calIDateTime.compare`. Those are NOT the same test: `compare` treats a DATE as equal
to any date-time on the same day, so the ±60 s window `calendar_event_read` builds around an
all-day `start_iso` satisfied the provider (`compare(end) == 0`, not `< 0`) and was dropped by the
bridge. The provider's bounded range query is now the only window filter. Grade the fix on what it
deleted; do not reintroduce a bridge-side overlap pass "for safety".

**The provider's range misses hours of an all-day event's own day (#634, 2026-12-25).** It compares the
DATE as midnight to midnight UTC (`cal.item.checkIfInRange`), so 17:00 to 23:00 in Vancouver and 08:00 to
10:00 in Auckland did not return that day's all-day event, and `calendar_event_read` could not open one by
its `start_iso` east of UTC. `readEachCalendar` (`chat/modules/calendarUnread.js`), the one place both read
paths ask through, asks for two days more on each side: an all-day event whose end is its start (older
versions and other programs wrote those) counts only at that one midnight UTC, and a DATE can carry a zone of
its own. It keeps an event with a time only when it is in the range, by its instants and Thunderbird's own
rule, and an all-day one when the caller's `coversDay` says so, by day digits. An event without a zone goes by
the time it shows; Thunderbird compares that time as if it were UTC. This is not the bridge-side pass above:
no DATE is compared with a moment. A calendar whose download failed is judged on what is kept (note 064).
Pinned by `test/calendarAllDayInHours.test.js`; measured in Thunderbird 162 in both zones.

## How it is pinned

`test/calendarAllDayFrame.test.js` pins the process zone to `America/Vancouver` before any Date
arithmetic and runs BOTH sides: consumers with a hand-written `startDay`, and the real bridge
executed in `node:vm` via `test/helpers/calendarBridgeHarness.js` — a fake `calIDateTime` keeping
the semantics that matter (a DATE made without a zone reports UTC-midnight `nativeTime`, one with a
zone reports midnight in it, and `compare` is CalDateTime's: date-only when either side is a DATE,
the other side read in this side's zone; by digits when either side is floating). Reinstating the compare filter fails the tight-window and `start_iso`
lookup tests. A consumer test with a hand-written `startDay` proves nothing about whether the bridge
emits one; keep the producer-backed tests when touching the bridge.

**A series' rule is expanded as Thunderbird expands it (#390, 2026-11-11).** The harness's rule
compared its occurrences with the range by `CalDateTime.compare` (a DATE by date only) and from the
range's own start, so a `start_iso` lookup of a plain occurrence of a floating all-day series west of
UTC answered "No entries matched." Thunderbird 159, measured headless, finds it:
`CalRecurrenceRule.getOccurrences` compares by instant (`isDate = false`, ical.js `Time.compare`) and
`calculateDates` searches from the range's start moved back by the series' length. The harness now does
both; method and detail in
[052-measure-calendar-behaviour-in-real-thunderbird-headless.md](052-measure-calendar-behaviour-in-real-thunderbird-headless.md).

## Dates given with a named zone (#635)

`calendar_read`, `calendar_search` and `calendar_event_read` take a `timezone`, and their descriptions say that every date and
time without an offset is read in it. Until #635 the range and the `start_iso` were read on the
computer's clock, so "Friday in Tokyo" on a computer in Vancouver left out Friday morning and listed Saturday morning, and the
same dates asked for in a second zone in one turn got the first zone's saved list. Now `momentsInZone` (`repeatedHour.js`)
turns such a value into its moments, and returns null for anything else (no zone named, a time with its own offset), which is
then read as before. A range begins at the first of two moments and ends at the last; a zone without dates means that zone's
today; an all-day event starts at midnight in the zone named. A day asked for without its
end ends when the next one begins there (`endOfDayFrom`), not 24 hours on: the day the clocks go back has 25. Since #643 that
holds with no zone named too, on the computer's clock. The last day listed
(`endDayKey`) is the day of the moment before the end, not of its clock digits less a millisecond: where the clocks skip
midnight, the next day begins at 01:00, and Saturday's list had Sunday's all-day events. The zone is part
of the saved list's key (`normalizeArgs`). `calendar_event_read` refuses a zone Intl doesn't know (`unknownZoneError`) before it
reads a calendar: thrown inside `readEachCalendar`, it would count as that calendar not being readable (064).
Measured in Thunderbird 162 with topic 052's method.
