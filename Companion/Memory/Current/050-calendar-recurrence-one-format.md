# Calendar recurrence: the tools read a rule in the fields they write

The calendar tools used to read a rule as a raw RRULE string (`RRULE: FREQ=WEEKLY;UNTIL=20991101T065959Z`)
and write it as structured fields (`freq`, `interval`, `count`, `until`, `byDay`, `byMonthDay`, `byMonth`,
`wkst`). Restating a rule meant translating between the two, including turning a UTC `UNTIL` instant back into
a date, so a wrong translation silently changed the series (#261). The iOS app's calendar tools follow the
same design (tabmail-ios #421).

## The one format

- **Producer:** the bridge (`tmCalendar.sys.mjs`, `recurrenceFieldsOfItem`) emits `recurrence` on every
  `queryCalendarItems` row and on `getCalendarEventDetails`. It is null when the event does not repeat. The
  raw `recurrenceRRule` field is gone.
- **Printing:** `chat/modules/recurrence.js` prints it as `recurrence: {"freq":"WEEKLY","byDay":["MO"],"until":"2099-10-31"}`
  in `calendar_event_read`, and as ` (↻ {...})` in the `calendar_search`/`calendar_read` listing. The delete card
  (`calendarDelete.js`, #355) adds `Repeating event: every occurrence will be deleted` for a repeating event deleted
  whole, `delete_scope` 'all' (keyed on `isRecurring`, so a series by added dates alone gets it too) and
  `Repeats <words>` from `recurrenceInWords`, the iOS card's wording (`every 2 weeks on Monday, Wednesday (10 times)`,
  `(1 time)`; both ends when a rule has a count and an until, where the iOS card names the count). A rule with `other` parts or no `freq` gets no Repeats line: a part left out would
  name a different rule (iOS words the known parts instead). Superseded (#373): one occurrence was removed only with
  the edit tool's `exdates_add`, and the delete always removed the whole item; see "Deleting by scope".
- **Only the stated fields are shown.** Thunderbird never stores `INTERVAL=1` or `WKST=MO` (ical.js `Recur.toString`
  omits both), so neither is ever shown.
- **The rule is read from `recurrenceInfo` only** (`ruleValuesOfItem` / `rruleOfItem`, used by both read tools): the fields describe its first rule item. **Thunderbird 140-160 expands EVERY rule item** (no
  `MAX_RULES` before comm-central 161), and an imported EXRULE becomes one more of them: `CalRecurrenceRule` is
  always positive (`isNegative: false`, "We don't support EXRULE anymore") and its `icalProperty` always names
  itself RRULE. That holds before comm-central bug 2082832 (2026-10-28: "Keep EXRULE properties as EXRULE, and
  don't expand them"; "Only expand the first recurrence rule"); from that change on an EXRULE reads back as a
  negative EXRULE, `isRuleItem` skips it, a restatement keeps it, and it never reaches `other`. So a series another app wrote with two RRULEs (RFC 5545: SHOULD NOT) or an RFC 2445 EXRULE repeats
  by both. Each further rule is shown in `other` as `RRULE:<value>`, so restating the fields (which writes one rule)
  is refused.
  Correction: this note used to say an
  EXRULE is never expanded and is kept by a write; Thunderbird's own source says otherwise. RRULE is a
  promoted property of `calItemBase`: Thunderbird neither imports it into the item's properties when parsing nor
  serializes it, so `getProperty("RRULE")` returns only an in-memory echo a caller set, which survives `clone()` and
  Thunderbird's own event dialog and can name an older rule. TabMail no longer sets it.
- **`until` (read)** is the last day the stored bound admits, read the way Thunderbird (ical.js) expands the rule.
  UNTIL is inclusive (RFC 5545 3.3.10). A `Z` value is that instant; a DATE or floating value is its digits at
  offset 0 (ical.js compares both at offset 0). In the frame occurrences are expanded in (the start's zone for a
  timed zoned event, offset 0 for an all-day or floating one), the bound's day is the last day when its time of day
  is at or after the start's time of day, otherwise the day before; an all-day series ends on the bound's day.
  Converting the instant into a zone and taking its date was wrong whenever the bound's time is before the
  occurrence time, e.g. a series ended one second before an occurrence read one day late.
  Near a daylight saving change that wall-clock reading can be off by the zone's shift: Thunderbird's own zone conversion
  (`CalDateTime.getInTimezone`, ical.js `convertToZone`) can move the instant near the autumn change, and a bound
  in the skipped spring interval reads that much late with the instant kept (such an end on the change day, for a start
  in the hour before it, read as the change day). So for a timed series the day is shown only when Thunderbird's
  own comparison, by instant, agrees: the stored bound and the bound the edit tool would write for that day
  (`untilForRRule`) each keep that day's occurrence at the start's time of day and not the next day's
  (`occurrenceInstantOn`, `resetTo` in the start's frame, as ical.js's iterator compares `last` with UNTIL).
  Otherwise the bound stays in `other`, and restating the rule is refused. (An earlier version checked only that
  the converted value kept its `nativeTime`; that guarded the conversion, not the day, and missed the spring gap.)
  The day is read at the start's time of day, so a rule that also repeats at other times of day (BYHOUR,
  BYMINUTE, BYSECOND, or a FREQ finer than DAILY, all of which the fields cannot write) keeps its UNTIL in
  `other`: its last occurrence can fall on another day (e.g. `FREQ=DAILY;BYHOUR=9,17` with a start at 17:00 and
  a bound at 10:00 read one day early). Only other apps write these parts.
- **BYSETPOS** is always shown in `other`, never folded into an ordinal byDay, so restating such a rule is refused.
  RFC 5545 makes `BYDAY=TU;BYSETPOS=2` and `BYDAY=2TU` the same within a month, but Thunderbird 140 to 158 (the
  BYSETPOS code before its 159 rewrite) expand the BYSETPOS form with an extra first occurrence when the series
  start is not itself an occurrence, and never select day 1 at positions -4 and -5. A fold correct on one version
  dropped or added occurrences on another. (Earlier versions of this change folded one weekday at one position for
  MONTHLY and one-month YEARLY rules; the fold was deleted rather than narrowed, as the simplest safe reading.)
- **`other`:** anything else goes there, e.g. BYSETPOS, BYWEEKNO, BYYEARDAY, BYHOUR, or a FREQ the schema has no value for. The read line then adds "the edit tool cannot express these; omit recurrence to keep the rule".

## Writing

- **Validation at the tool boundary only:** `recurrenceArgError` runs in `calendar_event_create` before the confirmation card. (The edit tool refuses every repeat rule, see [which occurrences a call means](065-which-occurrences-of-a-repeating-event-a-call-means.md).) It refuses an invalid field with `recurrence.<field> has an invalid value "<value>": <allowed>`. The checks:
  - `freq` is in the enum and is required; `{}` is refused too, as it would make a one-off event out of a request to
    repeat;
  - `interval` and `count` are positive integers;
  - only the eight fields (and `other`, refused below) are accepted; any other key (`bySetPos`, `byHour`) is refused
    rather than reaching Thunderbird's schema check after the card;
  - `until` is a real plain date `YYYY-MM-DD` (the last day of the series); a date-time is refused, because it
    cannot be stored in the start's value type (RFC 5545 3.3.10) and the read side only ever shows a plain date;
  - `byDay` matches `^(?:[+-]?(?:[1-9]|[1-4][0-9]|5[0-3]))?(MO|TU|WE|TH|FR|SA|SU)$`: a sign only before a position,
    as RFC 5545's BYDAY grammar has it (`+MO` and `-TU` are refused);
  - `byMonthDay` is ±1..31, `byMonth` is 1..12, and `wkst` is a day code;
  - `other` cannot be written.

  Fields are checked one by one, not in combination: `count` with `until`, a positioned `byDay` outside MONTHLY or
  YEARLY or beyond ±5 in MONTHLY, and `byMonthDay` with WEEKLY are written as given (#275).

  A non-object `recurrence` (e.g. the RRULE string the read tools printed before) is refused;
  create used to drop it silently and make a single event.

  Because invalid input is refused there, the bridge's `buildRRuleValueFromDetails` passes values through without its own checks.
- **Plain-date `until`** is the end of that day:
  - an all-day series gets a bare DATE;
  - a floating event gets `T235959`;
  - otherwise it is 23:59:59 in the event's zone, rendered as UTC.

  So the named day's occurrence stays in the series, and reading the stored value gives the same day back.
- **One writer of a rule value, `writeRuleItem`:** a new event's rule (`applyRecurrenceToItem`), an UNTIL that `asAllDayItem`
  rewrites as a plain date (034) or `moveDatesToNewZone` for another zone (065), and the endless copy `nextAfterEndOf` reads.
  An edit changes nothing else in a rule.
- **Cutting a series in two is gone (#465):** an edit or a delete from one date on is refused. How it was done, and why it is hard:
  [066](../History/066-calendar-series-cut-in-two.md).
- **The occurrence a call names: `occurrenceNamedBy`, the one resolver** for an edit or a delete of one occurrence (#285), a
  time change named at one, and the excluded dates. `recurrence_id` is the occurrence's `start_iso` as the read tools print it: in
  the user's zone whatever `timezone` the edit names (that zone is for the edit's new times), an all-day
  occurrence as its date; the read tools print an occurrence's `recurrence_id` as that same value. A floating
  time is printed at its own digits on the user's clock (`asShown` relabels it into the user's zone before the
  read paths take its epoch; ical.js gives floating offset 0, so its raw epoch read in the user's zone named
  another time, which the edit then could not match). Thunderbird's own expansion decides which occurrence starts
  there: `recurrenceInfo.getOccurrences` over `OCCURRENCE_LOOKUP_REACH_MS` either side (every rule, RDATE and
  EXDATE, and a changed occurrence at its own time), matched by the start the read tools print (`shownNaiveIso`
  on both sides; when either side is a DATE, `calIDateTime.compare`, by date). Until #387 (2026-11-12) a time was
  matched by instant, and the user's zone reads a printed time inside the hour the clocks repeat as its second
  pass, so an occurrence starting in the first pass (a series stored in UTC at 08:30Z is 01:30 PDT that night in
  Los Angeles) could not be named. Before #387 a printed time two occurrences share (one in each pass, e.g. an
  hourly series) named the second pass; for a while after the first #387 fix it named neither and was refused
  with the "more than one" text (the open question was: refuse, name the second pass, or print a
  disambiguating offset). **Decided (2026-11-13): print the offset.** A time whose digits name two moments on
  the clock it is printed on (the hour the clocks repeat) is printed with its UTC offset in parentheses,
  `2026-11-01T01:30:00 (UTC-4)` and `2026-11-01T01:30:00 (UTC-5)`; every other time is printed without one.
  Label form `UTC-4`, `UTC+5:30`, `UTC+0`. Printers: the tool layer's `chat/modules/repeatedHour.js`
  (`toShownIso`, used by `calendar_event_read`'s start_iso/end_iso, `shownEventTimesIso`; `repeatedHourOffset`,
  used by `calendar_read`'s rows, `01:30 (UTC-4) (1:30 a.m.)`, which now sort by instant, not by text, since
  `02:30 (UTC+1)` follows `02:30 (UTC+2)`), and the bridge's twin `shownIso` (the card's times, the
  `recurrence_id` an edit returns, the moved occurrence's slot). `calendar_event_edit` and
  `calendar_event_delete` take the form back (`canonicalShownIso`; the bridge's `parseShownIso` /
  `momentNamedBy`): as recurrence_id or exdates_add it names the occurrence starting at that moment; as an
  edit's start_iso/end_iso it is that exact moment, whatever `timezone` the edit names, through the same
  conversion and refusals as any other time (`intoFrameOf`: a time the event's zone cannot store is refused,
  naming the value as given). A bare time that names one occurrence in each pass gets an answer naming both,
  as printed, and asking the model to ask the user; nothing is written. That answer reaches the model word for
  word (the card's details read falls back to the first occurrence, so it is not wrapped in a read failure).
  The card prints such a time with its zone name taken from the moment the offset names
  (`formatCardTime`: `Sunday 2026/11/01 01:30:00 PT (UTC-4)`). Any other value with a note in parentheses is
  not read (`toNaiveIso`, `toCalIDateTime`: `new Date` may skip the note and read another moment); the parser
  accepts `UTC-4`, `UTC+0`, `UTC+10:30`, with or without seconds, and refuses `(UTC-04:00)`, `(PDT)`, an
  offset beyond 14 hours, an impossible date, and a space in place of `T`. Pinned by
  `test/calendarRepeatedHourOffset.test.js` (printer sweeps per zone against an offset oracle, the listing,
  the card, the bridge's twins, the accepted and refused forms) and `test/calendarRepeatedHourOccurrence.test.js`
  (the two-occurrence answer, every edit and delete scope by the printed value, the exact-moment edit times).
  The read tool's
  `start_iso` lookup (`calendar_event_read`, `instantsNamedBy`) finds every instant a bare printed time names:
  the JavaScript reading (the first pass) and the other pass (`instantsOnClock`, from the user's clock's offsets
  the day before and the day after at the same time of day); a value with its offset finds that moment only;
  before, a second-pass occurrence answered "No entries matched." Also pinned by
  the restate sweeps in `test/calendarSeriesTimes{West,East}.test.js`,
  which now include the first-pass rows. No occurrence, or more than one, is refused and nothing is written:
  `getOccurrenceFor` makes up a proxy for any time, and saving that adds an occurrence the series never had (#285).
  When the edit has more than one calendar to look in, the first that holds the event decides; a refusal there is the answer.
- **The zone and the kind of an edit's times:** the new times are read in the user's zone (or the edit's `timezone`; one
  Thunderbird does not know is refused by name, nothing written, for create and every edit scope: `toCalIDateTime` throws it
  outside its own null-returning try, #314) and written in the event's frame (`toCalIDateTimeInFrameOf`): a zoned event's own
  zone at the same instant, unless a zone is given with a new start (065), a floating event at the user's clock digits, kept
  floating (the inverse of `asShown`). Read straight in the user's zone, a new start moved a series into it: its rule expanded
  there (a Thursday east of UTC can be a Wednesday in the user's zone), and its excluded, added and changed dates no longer met
  the occurrences (#301). A start alone keeps the length and an end alone changes only the end, as Google Calendar does (#350).
  An all-day value (an edit to all day included) is the date as read with no zone (`asAllDayDate`, #303, note 034); an edit
  from all day to timed is written as read. An edit that leaves `all_day` out keeps the item's kind (#309, note 034); one that
  gives an all-day item a time of day without `all_day`, or whose all-day end would fall on or before its start, is refused
  before anything is written, asking the user (`editTimesError`); so is a start and an end of different kinds (a side the edit
  leaves out keeps its kind; #318) and a timed end before the start (an end at the start is written, a zero-length event as
  Google makes one).
- **A change of kind needs both times (#288, #349,
  2026-11-11):** an `all_day` other than the stored kind (the event's, the occurrence's on `this_only`, the
  series' on `all`) without both `start_iso` and `end_iso` is refused before the card with nothing
  written, on every scope, by `kindChangeTimesError` (checked first in `editTimesErrorOf` for one event, one occurrence and a series given no time, and once in
  `resolveEditTimes`, before `timesLeft`, against the occurrence read against, for series time edits); the message names both fields and says an all-day `end_iso` is the
  day after the last day. The dates are not derived from the stored ones (a timed event made all-day can span
  other days; one made timed needs the time of day and length the user wants). The `changes` answer of the check
  no longer has an `all_day` term: a change of kind is in `times`. A change of the series' kind named at an
  occurrence changed on its own is read against the series' plain
  occurrence there (`slot`), the same swap `resolveEditTimes` makes for the series' own start: read against an
  occurrence already of the kind asked, that occurrence's own dates restated and were dropped, and the edit was
  answered "Nothing changed" while every other occurrence kept its kind. The swap never fires when the edit changes
  the NAMED occurrence's kind (`changesNamedKind`): then the edit is read against that occurrence, so its old times
  are the card's (an occurrence moved in time and made the other kind shows its own 14:00, not the slot's 10:00,
  as #369 requires). The kind is checked ONCE, before `timesLeft`, against the occurrence read against
  (`kindChangeTimesError(!!ref.startDate.isDate, patch)`): any change of kind needs both times (2026-11-12). So at an occurrence made the other kind on its own, `all_day` of the series' kind is a
  change of that occurrence's kind: given alone or with a start alone (the series' time or another) it is refused
  for both times; with both times it is made. Before (2026-11-12 review), the series'-own-start swap read such an edit against the slot:
  the series' own times restated and it answered "Nothing changed", a start alone did too, and another end showed
  "All-day event: yes -> no" on the card while the write left that occurrence all-day. On `all` with no time the
  series path does not read the named occurrence. Superseded: `all_day` alone changed nothing
  while the card showed "All-day: no → yes" and the edit reported success; a change to timed with a start only kept the all-day length as a 24-hour timed
  event (one-off and `this_only`), and on a series it got the mixed-kinds refusal. Pinned by
  `test/calendarAllDayAloneWest.test.js` and `test/calendarAllDayAloneEast.test.js` (cases in
  `test/helpers/allDayAloneCases.js`).
- **Excluded dates (`exdates_add`) name occurrences by their start (#265, #295),** the same contract as
  `recurrence_id`: each value is an occurrence's `start_iso` as the read tools print it, in the user's zone,
  resolved by `exdatesNamedBy` through `occurrenceNamedBy` in the series as it is before the edit. Thunderbird
  names an occurrence by its RECURRENCE-ID, which for a changed occurrence is its slot, not its start, so the
  occurrence is removed at its RECURRENCE-ID, in the series' zone, with Thunderbird's own `removeOccurrenceAt`
  (`addExdateToItem`): the EXDATE, and the changed copy removed with it. An EXDATE alone is not enough:
  `CalRecurrenceInfo.calculateDates` applies one only to a query whose range (its start moved back by the series'
  duration) holds its date, so a changed occurrence moved to another day still showed on that day. A value that names no occurrence (or more than one) is
  refused before anything is written, for every scope. On the whole series the EXDATEs are added
  before the time change, so a value names the occurrence the user read and `onStartDateChange` moves the EXDATE
  with the series (the order #295 reported reversed). **An edit of one occurrence (`this_only`) with `exdates_add` is
  refused** by the bridge before anything is written, the check before the card included (#298, decided
  2026-11-12; `ONE_OCCURRENCE_EXDATES_ERROR`): the assistant makes the edit without `exdates_add`, then removes each
  other occurrence with `calendar_event_delete` (`delete_scope` 'this_only'), each on its own card; the two are never
  combined in one save. iOS already refuses the same combination (`exdates_add` is a call of its own there, tabmail-ios
  #694). An event that does not repeat keeps the "not the start of an occurrence" refusal. Superseded (#298): the
  excluded dates of one occurrence's edit were written to the stored series in place after the card; Thunderbird's
  stored items are immutable, so the write threw, was caught, the series was saved unchanged and the edit reported
  success. Superseded: the values were parsed as raw times and
  written as given after the time change, so a moved occurrence named by its printed start was not removed, and
  on a moved series the value named a time no occurrence had any more.
- **Whole-series time change (#287), as calendar apps make it (Google Calendar is the reference).** Applies to
  an edit of a repeating event with `start_iso`/`end_iso` whose scope resolves to `all`.
  - **Since 2026-11-11 (ADR-031): reset like Google, a wall-clock length.** One decision point,
    `resolveEditTimes(item, patch, tz, namedRid)`: the edit's times are read against the occurrence it names (or
    the first), as Thunderbird builds it (`info.getOccurrenceFor`/`createProxy`); a time it only restates is
    dropped by the one no-change rule `timesLeft` (every scope; an end is dropped only when no new start is kept;
    a restated time is compared as the read tools print it, `restates`/`shownNaiveIso`); the series' own start named at an occurrence moved on its own is no change (that occurrence keeps its time) and an
    end is then measured from the first slot, unless the edit changes that occurrence's kind: it is then read against
    that occurrence, made with both times and refused with fewer. An edit that changes the series' kind, named at an
    occurrence already of that kind, is read against the series' plain occurrence there (`slot`) (#288, #349). The length `W` is the end's clock digits minus the start's (`clockSeconds`), or
    the series' own (`seriesLength`); `editTimesErrorOf` refuses on it with main's texts. A new start resets every
    changed occurrence and excluded date (`resetChangedOccurrences`; added dates and EXRULEs stay; the edit's own
    `exdates_add` are added after it), then `writeSeriesTimes` writes the start
    and the end `afterElapsed(start, W)` (the instant Thunderbird reads `W` after the start, so every plain
    occurrence, rid plus the stored elapsed length, ends at the end given; null on the first pass of a repeated
    hour, refused). `newStartError` then refuses a start the series cannot follow (below). An end alone
    gives every changed occurrence of the series' kind its own start plus `W` (`applyNewLength`); one made
    all-day or timed on its own keeps its times, and an end alone named at it is refused (`NAMED_OTHER_KIND_ERROR` when the edit gives no
    `all_day`; with an `all_day` that changes its kind, the change-of-kind refusal, both times, comes first).
    A time given in another zone reaches the series' frame only through `atInstantInFrameOf` (`intoFrameOf`, used
    by `toCalIDateTimeInFrameOf`; a null result and digits the given zone skips are refusals). The check returns
    `changes`, `times` (`seriesEditTimes`/`shownEditTimes`: the named occurrence as printed, then as written) and
    `resetsChangedOccurrences`; the card's time lines come from `times` and it adds "Occurrences you changed
    individually will be reset, and deleted ones will come back." The keep-my-edits text below, and
    `applyEditToNamedOccurrence`, are superseded (deleted).
  - **The first occurrence is the one Thunderbird expands first (#386, #404, 2026-11-11).** ONE primitive,
    `firstOccurrenceOf` (earliest start Thunderbird expands: an excluded date is none, a changed occurrence
    at its own time), used in three places: `getCalendarEventDetails` with no `recurrence_id` shows the series
    at it (so `calendar_event_read` and both cards
    read it; a series with no occurrence left shows its stored start); `isFirstOccurrence` is "rid is its
    RECURRENCE-ID" (`recurrenceIdIsFirst`);
    and an `all` time change with no `recurrence_id` is read against it (`namedRid` in `modifyCalendarEvent`).
    Before, all three used DTSTART: with the first date excluded, the read printed a date with no
    occurrence, the documented path (name the start_iso the read shows) was refused by `occurrenceNamedBy`,
    an edit naming the first visible occurrence was read as one from a later date on, and an edit with no `recurrence_id` on the first
    visible date was asked "just that date, or every later one?". The series moves by the named
    occurrence's change from its slot (coordinator ruling, option A): `resolveEditTimes` reads the slot in
    the item's frame (`intoFrameOf`) and `seriesStartFor` moves the new start back by the clock gap from
    DTSTART to that slot (whole days by the date digits for an all-day start), so UNTIL, COUNT and RDATEs keep
    their dates; as every new start does (ADR-031), every excluded date comes back, the first one included.
    Writing the named occurrence's new start straight into DTSTART moved UNTIL/RDATE by the whole gap and
    kept COUNT counting the excluded date: one extra occurrence at the end. The card's `to` is the named
    occurrence at its slot as written (`resolved.named`). A DTSTART that is not on the rule's own days (a rule naming other weekdays) is still an occurrence:
    `CalRecurrenceInfo.calculateDates` always adds it. The test calendar (`seriesOccurrences`) leaves it out. A first occurrence moved on its own is now shown at its own times; an end alone with no
    `recurrence_id` is still a new length for the whole series (`writeSeriesTimes` + `applyNewLength`),
    measured from the start the read shows. Accepted limit: a first occurrence made all-day (or timed) on its own
    in a series of the other kind refuses an end alone with no `recurrence_id` (`NAMED_OTHER_KIND_ERROR`, nothing
    written; before, the length was measured from DTSTART's slot). Pinned by `test/calendarSeriesFirstExcluded.test.js`.
  - **What a new start does to the series' dates:** Thunderbird's `onStartDateChange` moves EXDATE/RDATE, UNTIL and the
    RECURRENCE-IDs by the start's change in UTC (when the zone changes, `moveDatesToNewZone` puts them back by the clock, 065).
    The date never changes (`seriesTimeRefusal`, 065), so the days a rule names stay as they are.
  - **Refused, writing nothing (`newStartError`):** a time change of a rule with BYHOUR/BYMINUTE/BYSECOND, and a change
    between all-day and timed (`kindChangeError`) when the series still carries a non-rule item once the new start has reset its
    changed occurrences and excluded dates, i.e. an added date (RDATE) or a date the same edit excludes, or a rule with UNTIL
    ("change it in the calendar app"): Thunderbird would leave those dates in the other kind, off their occurrences. A DATE
    EXDATE removes a timed occurrence by its day (bug 734245), as the harness's `seriesOccurrences` does.
  - **Every occurrence gets the new time,** whichever is named, and another day is refused
    ([a new time for every occurrence](065-which-occurrences-of-a-repeating-event-a-call-means.md)).
    series' start to the given date and kept the rule's days and the changed occurrences' times, so a move named
    from a later occurrence dropped the earlier ones and shifted UNTIL, EXDATEs and exceptions for attendees.
  - Daylight saving (open): when the shift itself crosses a change, the UTC amount leaves the moved
    EXDATEs/RDATEs/RECURRENCE-IDs an hour off the wall-clock occurrences (Thunderbird's own behaviour).
- **Since protocol 2.0.2 (#465)** the assistant names no scope: it gives `which_ones`, and what follows here about
  `edit_scope` is the bridge's ([which occurrences a call means](065-which-occurrences-of-a-repeating-event-a-call-means.md)).
- **Edit scope (#274):** only `this_only` (explicit, or a `recurrence_id` with no `edit_scope`) edits one
  occurrence. `edit_scope` `all` edits the series and ignores `recurrence_id` (except for a time change, above): the bridge's lookup in
  `modifyCalendarEvent` reads `recurrence_id` (through `occurrenceNamedBy`) only for `this_only`. Before #274 the lookup always resolved the
  occurrence, so an `all` edit with a `recurrence_id` changed (or created) that one exception while the card and the
  result said the whole series.
- **An "All events" edit writes each field it names over every occurrence (#351), as Google Calendar's "All
  events" edit does.** On `edit_scope` `all`, `applyEditToChangedOccurrences` (bridge, in `modifyCalendarEvent`
  after the rule is written and before the check's return, so the check and the write run it alike) gives every
  changed occurrence of the series each non-time field the edit names: title, location, description (in every
  form: `X-ALT-DESC`, `X-MOZ-HTML` and `X-MOZ-ALT-DESC` go, as on the series) and busy/free. Guests are not made
  there: `applyGuestChangeToSeries` already changes every changed occurrence's own list (051). A field the edit
  does not name keeps each occurrence's own value; the step writes no time (start, end and all-day are the
  time rules', above, unchanged), and an excluded occurrence stays excluded. The plain occurrences
  take the fields from the series itself.
  `this_only` changes one occurrence.
  - **A field the edit only restates is no change** (2026-11-11; Google Calendar leaves an occurrence's own
    value alone when the field is not changed in its form, and that form, opened from an occurrence, holds the
    occurrence's own values). ONE comparison, `restatedFields` in `chat/tools/calendar_event_edit.js`: a named
    title, place, notes or busy/free equal to what `getCalendarEventDetails` reads. Those details hold the
    series' fields, or, when the read names an occurrence (`recurrence_id`, which the tool passes on `this_only`),
    that occurrence's own (`editableFieldsOf(named.occurrence)`; start, end and kind stay the series'). The
    notes are read as `queryCalendarItems` reads them (DESCRIPTION). The confirmation card
    (`formatChangesForDisplay`) shows no line for those fields and shows the real old value of the others, and
    the tool drops them from the edit before the check, with the same details
    the card then shows, so the card, the check and the write see one edit: an occurrence changed on its own
    keeps its own value of a restated field. When the details cannot be read, such an edit is
    refused before the card ("could not read this event"). Since 2026-11-11 the tool prunes on every scope and
    reads the details with the `recurrence_id` on `this_only` too, and `getCalendarEventDetails` prints the named
    occurrence's own start, end and kind (a series without one: its first occurrence as Thunderbird builds it), so
    the card's header and old values are the occurrence's (#369, fixed). Superseded: `this_only` was not pruned and
    its card compared with the series, not the occurrence (#369).
  - **`""` removes the location or the notes, on every scope (#383).** The edit names a field when it gives a
    string for it, `""` included; omitting it keeps the field (the schema's "Omit to keep existing"). That is the
    bridge's own presence test (`typeof patch.x === "string"`; Thunderbird's `setProperty` deletes an empty value,
    and the notes' HTML copies go as for any new notes), the iOS tool's on the same schema, and `contacts_edit`'s.
    The add-on above the bridge applies the same rule in all three places that decide presence, so the card, the
    check and the write see one edit: `normalizeArgs` keeps an empty `location`/`description`; `restatedFields`
    compares it with the stored value read as a string (`""` over an empty field is restated, so no line and no
    write; over "Room A" it is a change); and the card shows the line with the new value as `(cleared)`, the iOS
    card's word ("Room A → **(cleared)**"). Superseded: `normalizeArgs` tested truthiness, so `""` was dropped
    before the check, the card showed no line (or "no changes detected"), nothing was written, and the edit was
    still reported as made. The title has the same truthiness test and is a separate question (#384).
    Pinned by `test/calendarEditClearsField.test.js` (incl. the guards: `""` over an empty place or empty notes on
    an `all` edit is restated, so an occurrence with its own keeps it).
  - **Thunderbird 159 reads HTML notes only from DESCRIPTION's ALTREP, never from X-ALT-DESC** (checked by
    scanning its `omni.ja`: no "X-ALT-DESC" anywhere). The bridge still deletes X-ALT-DESC, X-MOZ-HTML and
    X-MOZ-ALT-DESC when notes are cleared or replaced without HTML, because other CalDAV clients may show them.
    Notes held only as X-ALT-DESC read as empty through `getCalendarEventDetails` (it reads DESCRIPTION), so a
    `""` over them is restated and the copy stays (rare; such notes come from an external client).
  - Superseded: on an `all` edit a changed occurrence kept its own title, place, notes and busy/free, so an
  occurrence renamed or moved once never took a later rename of the series (only a first occurrence named on a
  time change took the edit's fields); (first #351 version) a restated field was written over every changed occurrence while the card
  showed no line for it; and (second #351 version) the details carried no notes, so
  restated notes overwrote every changed occurrence's own and the card showed the old notes as "(empty)".
  Pinned through the real bridge and its read path by `test/calendarAllEventsFieldEdit.test.js` (every
  occurrence reads each named field, every other field and both times as before, the same occurrences shown;
  the HTML copies; restated title, place, notes and
  busy/free from the tool's `run` through the card; the refusal when the event cannot be read; `this_only` setting an occurrence back to the series'
  place; a control for `this_only`).
- **The model is told about these series edits from protocol 1.11.4** (2026-11-11, #382). The backend serves
  the calendar edit text and agent prompt that describe them (an occurrence named by its start as
  `calendar_event_read` shows it, an edit of every occurrence named at its first one, a new start resetting the
  series, an end alone changing only the length) from protocol 1.11.4; below it the model is told an occurrence
  named on "all" is ignored. TB-212 keeps `SETTINGS.protocolVersion` at 1.11.4 or later.

## Deleting by scope (#373)

**Since protocol 2.0.2 (#465)** the tool takes `which_ones`, asks before every occurrence is deleted and refuses a delete
from one date on ([which occurrences a call means](065-which-occurrences-of-a-repeating-event-a-call-means.md)). The scopes below are the bridge's.

- `deleteCalendarEvent` takes `delete_scope` ('this_only', 'all') and `recurrence_id` for a repeating event. **No default
  scope:** a repeating event with none is refused, and an unknown value is refused by name (`DELETE_SCOPES`); 'this_only'
  without `recurrence_id`, and a `recurrence_id` the tool cannot read, are refused. An event that does not repeat is deleted
  whatever the scope says.
- 'this_only' excludes the occurrence on a clone of the series (`asAllDayItem`, `addExdateToItem`), as the series
  edit's excluded dates do; the stored item is never changed in place.
- **Check before the card:** the tool reads the details with the `recurrence_id` (the card's Start is the named
  occurrence), then calls `deleteCalendarEvent` with `check_only: true`, which runs every refusal
  and returns before the invitation step and the write. The check and the confirmed write pass the same arguments
  (`deleteCallArgs`: event id, scope, recurrence_id; no calendar, so the first calendar holding the id, as
  the card's read). The card, the bubble after the write and the tool result each name the scope. A check that throws or
  answers nothing fails the call (`exec_fail`) before the card; it never leaves the converse waiting.

## How it is pinned

- `test/calendarRecurrenceFormat.test.js` runs under TZ=America/Vancouver, with the real bridge in `node:vm` via `test/helpers/calendarBridgeHarness.js`. The harness's `fakeRecurrenceInfo` and `recurrenceItem` model RRULE/RDATE/EXDATE items by `icalProperty.propertyName` (RDATE/EXDATE with their `date`), changed occurrences (`exceptions`), and a LIVE `getRecurrenceItems` list; `fixedZone` and `FLOATING_ZONE` model a zone other than the user's and floating time; the calendar has `addItem` and creatable events, so the real create runs. The rule tests write a rule through the create tool (`newSeries`), the only tool that writes one.
- The read and round-trip tests assert OCCURRENCES, not strings: `lastDayAdmitted` expands a daily series the way ical.js does, independently of the bridge, for four start kinds (user's zone, another zone east of UTC, floating, all-day) and bounds from every writer. A test that compares the fields read back with the fields written stays green when both sides use the same wrong frame.
- The harness models what Thunderbird does with a rule: `fakeRecurrenceRule` re-serializes its value as
  CalRecurrenceRule does (`canonicalRule`), a cloned event clones its recurrence info (each item and changed
  occurrence), and appending to a recurrence info without a base item throws as `appendRecurrenceItem` does. A rule
  expands through Thunderbird's own ical.js (`getOccurrences`: the start's digits stepped, read in the start's frame,
  UNTIL compared as CalDateTime does); setting a master's start runs `onStartDateChange` and setting its id
  `onIdChange`; changed occurrences are keyed by `getRidKey`. `seriesOccurrences` expands a whole series (rules,
  RDATEs less EXDATEs, changed occurrences at their own time) as CalRecurrenceInfo does.
- `seriesOccurrences` drops a changed occurrence whose RECURRENCE-ID an EXDATE names, as `calculateDates` does;
  excluded-date tests assert the occurrence is gone, so an EXDATE at a moved occurrence's start (not its id) fails.
  `test/calendarOccurrenceRoundTrip.test.js` feeds a changed occurrence's printed start, through the edit tool's
  normalizer, into `exdates_add` for each start kind.
- The harness models CalItemBase: `fakeAttendee` (CalAttendee with `clone`), attendees, organizer, alarms, categories and
  attachments cloned with the event, property parameters, `setProperty` of an empty value deleting the property, and
  `descriptionText` as DESCRIPTION dropping its `ALTREP`.
- MONTHLY folds are pinned by occurrence too: `monthlyDays` enumerates RFC 5545 days independently of the bridge, and
  a rule read and written back must name the same days over 24 months, or restating it must be refused.
- `test/calendarTools.test.js` covers the refusal wiring before the card, and that a valid rule reaches the card
  with every field.
- Deleting by scope (#373): `test/calendarSeriesDeleteScopeWest.test.js`/`East` (cases in
  `test/helpers/seriesDeleteCases.js`, the flow helper `remove()` in `seriesEditFlow.js`), the user west and east
  of UTC with series in both zones, every date relative to today: exactly the scope goes (occurrences by slot before
  and after), nothing added or lengthened, earlier occurrences keep every value, card = write (Start = the read
  tool's start, the scope line, the relay, the result), every refusal before the card, this only at the first
  occurrence removing just it, an event that does not repeat, a
  check that throws or answers nothing (`exec_fail`, nothing written), moved occurrences (the bubble names no
  date), all-day in plain and zoned dates, the last occurrence, COUNT series, the next clock change. Stored series are made read-only (`readOnlySeries` in the harness: the recurrence
  info's mutators throw, a clone is mutable), so a write to the stored item instead of a copy fails.
- The delete card's lines (#355): `test/calendarSeriesDeleteCard.test.js`, through the real bridge and delete states
  (series by id and by an occurrence row, added dates alone, `other` rules, UNTIL agreeing with `calendar_event_read`,
  one-off control), and the `recurrenceInWords` table in `test/calendarRecurrenceFormat.test.js` (every position
  word and suffix, all month names).
- **One check before the card (#339):** the edit tool calls `modifyCalendarEvent` with `check_only: true` for every
  edit and fails the call with the bridge's refusal. The bridge returns from the check at its
  first write, in `modifyCalendarEvent` just before the save. So every refusal is made by the check (before #339 two came after it, so the card was shown for an
  edit the write then refused). Everything above works on clones. The tool keeps only its own argument checks (a
  date it cannot read, `event_id`, a repeat rule, which occurrences are meant, note 065), the
  question when no occurrence is named on another date, and its refusal when it cannot read the event to route.
  Deleted copies: "edit_scope needs recurrence_id" (in the tool and in the edit flow; the bridge's message took the
  tool's wording, which names how to find it). `getCalendarEventDetails` no longer returns
  `recurrenceIdError`. An event_id that names no event gets `EDIT_EVENT_NOT_FOUND_ERROR`, which
  tells the assistant to look the event up again (calendar_search or calendar_read) and not to retry the same id:
  before #339 an edit giving no times got that guidance from the list state's read, and the bridge's own text was
  a terse "event not found". The census of its refusals is
  `test/calendarEditRefusedBeforeCard.test.js`.
- `test/calendarRecurrenceNative.test.js` runs the bridge against Thunderbird's own date and recurrence code
  (`test/fixtures/mozilla/Ical.sys.mjs` and `CalDateTime.sys.mjs`, unmodified copies of comm-central 226a299e,
  Thunderbird 161.0a1, pinned by revision and SHA-256 in that directory's README and checked by the test), because
  the fakes convert zones with JavaScript dates, which always keep the instant and never land in a skipped hour.
  In a zone changing at 02:00 and one changing at midnight, around both changes, for starts including the hour
  before each change: a series ended one second before an occurrence and a last day the tools write each
  read back as the last occurrence's day and restate to the same native occurrences, or read with UNTIL in `other`;
  the same for bounds other apps store; a rule repeating at other times of day (BYHOUR, HOURLY, BYMINUTE,
  BYSECOND) shows its last occurrence's day or keeps UNTIL in `other`; and a BYSETPOS rule reads with BYSETPOS in
  `other`. One revision only:
  version differences in recurrence expansion are why BYSETPOS is not folded. A written last day just before a
  spring change at midnight, for a start in the first hour, keeps one more occurrence (#280, writer; left out of that
  sweep). A monthly and a yearly rule with a stored UNTIL read their last day and restate to the same occurrences.
- Bridge accessor calls (`boundFromIcs`, `occurrenceInstantOn`, `untilForRRule` → `getTimezoneService`;
  `asShown`, `asAllDayDate`, `intoFrameOf`, `restates` → `getTimezoneService`; `writeRuleItem` → `getIcsService`) are listed in the exhaustive census in `test/calendarServiceAcquisition.test.js`.
- Series time edits (2026-11-11, ADR-031) on Thunderbird's own date code (`test/helpers/nativeCalendarDates.js`,
  the CalDuration fixture) and an independent 2099 offset table (`test/helpers/zoneOffsetTable.js`, checked
  against Intl): `calendarSeriesTimePrimitives` (sweeps of `afterElapsed`, `atInstantInFrameOf`, `intoFrameOf`,
  `shownNaiveIso`, `applyNewLength`), `calendarSeriesTimesWest`/`East` (every occurrence ends at the end given,
  the named one read back, the card equal to the read, Thunderbird's own length, restated printed times no
  change, floating digits kept), `calendarSeriesTimeRefusals`, `calendarSeriesReset`, `calendarEditNoChange`
  (the no-change path, the check failing, the check's declared names), `calendarEditCardOccurrence` (#369) and
  the source fence `calendarSeriesTimeFence` (no `getInTimezone`, `.compare(` or `sameTime(` in the owned
  functions; `nativeTime`, `subtractDate(`, `addDuration(` only where listed). The flow helper
  `test/helpers/seriesEditFlow.js` runs an edit through the tool, the card and the read tools.
