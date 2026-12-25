# The calendar assistant no longer cuts a repeating series in two (removed 2026-12-25, #465)

Until protocol 2.0.2 the assistant could change or delete "this and following" occurrences and give an existing event a new
repeat rule. The bridge did it by ending the stored series before the named occurrence and writing a second series for the
rest. That is refused now
([which occurrences a call means](../Current/065-which-occurrences-of-a-repeating-event-a-call-means.md)), and the code is
gone: `splitRecurringEvent`, `earlierPartBefore`, `splitRule`, `setRuleOnItem`, `shiftSeriesWithStart`, `ruleShiftedByDays`,
the scope `this_and_following`, a `recurrence` on an edit, and the attendee answers asked again on the new series.

The blocks below are the passages of [the recurrence note](../Current/050-calendar-recurrence-one-format.md) about it, word for
word as they stood at `d0a5095a`, the last commit with the code. Read them before anyone builds it again: they hold what each
review and each calendar app taught about cutting a series.

## Writing a rule on an existing event

<!-- BEGIN PRESERVED BLOCK -->
- **`{}` clears the rule (edit only):** `recurrenceInfo` becomes null. It used to default to WEEKLY. On create it is refused. `null` in an edit is the same as omitting the field.
- **Plain-date `until`** is the end of that day:
  - an all-day series gets a bare DATE;
  - a floating event gets `T235959`;
  - otherwise it is 23:59:59 in the event's zone, rendered as UTC.

  So the named day's occurrence stays in the series, and reading the stored value gives the same day back.
- **One writer of a rule value, `writeRuleItem`,** which writes a value into one rule item in place (so the rule
  keeps its position; the first is the one the fields describe). `setRuleOnItem` (an edit, through
  `applyRecurrenceToItem`, and a new rule for a split's following part) creates one rule through it and replaces
  only the RRULE items in the item's own `recurrenceInfo` (iterating a copy: `getRecurrenceItems` is live, and
  deleting while iterating skips the next item), creating a `recurrenceInfo` only when there is none. On an edit,
  EXDATE/RDATE items and changed occurrences stay with the series; they used to be dropped by a fresh
  `recurrenceInfo`. The split rewrites each rule item through `writeRuleItem` (below).
<!-- END PRESERVED BLOCK -->

## Splitting a series

<!-- BEGIN PRESERVED BLOCK -->
- **Split ("this and following") keeps the series (#265).** The two parts together make exactly the occurrences the
  series made. Both are built before anything is written:
  - **Split point: `occurrenceNamedBy`, the one resolver for every edit that names an occurrence** (a split, and an
    edit of one occurrence, #285). `recurrence_id` is the occurrence's `start_iso` as the read tools print it: in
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
    `recurrence_id` an edit or split returns, the moved occurrence's slot). `calendar_event_edit` and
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
    The series divides at the occurrence's RECURRENCE-ID (its slot), read in the series' own zone (a RECURRENCE-ID
    can be stored in another, e.g. UTC, and the following part's rule expands in its start's zone), so a changed
    occurrence splits where it belongs and the following part starts in the series' zone. When the edit has more
    than one calendar to look in, the first that holds the event decides; a refusal there is the answer. A split at or before the first
    occurrence is refused (edit the whole series). Superseded: `occurrenceIdInSeries` read
    `recurrence_id` in the series' own zone, which is not what the read tools print for a series in another zone,
    and an RDATE scan stood in for the existence check, which a new rule waived.
  - **Each rule (`splitRule`):** a rule whose UNTIL is before the split stays on the earlier part unchanged and is
    not carried on; a COUNT rule whose count is used up before the split likewise. Otherwise the earlier part's copy
    is capped (UNTIL/COUNT dropped, `UNTIL` = split minus one second, or the day before for an all-day series, from
    the DATE's own digits, `dayDigitsFrom`/`dayDateFrom`: a DATE's epoch time depends on its zone, 034; in the
    start's value type, RFC 5545 3.3.10: UTC `…Z` for a zoned start, a floating `…THHMMSS` with no Z for a floating
    one, #392. Thunderbird showed the same occurrences with the old UTC cap, since it reads a floating value at
    offset 0, but apps that read floating times in the viewer's zone did not) and
    the following part's copy keeps UNTIL, with COUNT reduced to the occurrences still to come (`getOccurrences`
    from the start up to the split). A rule is expanded from its event's start, so a carried rule must make an
    occurrence at the split (`aligned`, checked with `getOccurrences` over [split, just after]); otherwise the split
    is refused, since the following part would not keep its dates. A new rule for the following part (`recurrence`)
    replaces the carried rules, so their alignment does not matter; the split point is an occurrence either way. A
    rule's UNTIL is compared with the split by `compare`, never by epoch time: an all-day UNTIL names a date, and
    west of UTC a DATE's day starts after the UTC midnight that date names, so an epoch comparison dropped a last
    occurrence on the split day.
  - **Both parts are written as plain dates (#329):** an all-day series' parts have every DATE relabelled
    with no zone (`asAllDayItem`, 034) before the cap is written, so the earlier part's bare-date UNTIL (the
    day before the split) keeps that day in Thunderbird's expansion. ical.js compares a rule's UNTIL by instant
    (`Time.compare`, `toUnixTime`: an occurrence in its start's zone, a DATE at midnight there; a bare-date or
    floating UNTIL at offset 0), so a start that kept a zone west of UTC fell after a bare-date UNTIL of its
    own day. Superseded: until #329 the earlier part's occurrences over the two days before the split were
    compared with the series' by RECURRENCE-ID and a mismatch refused the split ("the part before ... would
    not keep every occurrence ..."), which refused every daily split of a zoned all-day series west of UTC.
    The comparison is deleted, not kept as a guard: its only trigger was a zoned all-day start; a timed cap is
    the split minus one second by instant, and a plain all-day cap keeps its day.
  - **Dates and changed occurrences:** EXDATEs, RDATEs and changed occurrences before the split stay on the earlier
    part; those from the split on move to the following part (an RDATE is not bounded by UNTIL, so one left on the
    earlier part would still happen). The following part's recurrence info is a clone of the series' (Thunderbird's
    `CalRecurrenceInfo.clone` clones items and exceptions) with `item` set to the new event, which makes it the
    changed occurrences' parent; the calendar's id assignment renames them (`onIdChange`).
  - **Thunderbird has no "this and following" primitive** (`MODIFY_FOLLOWING` throws `NS_ERROR_NOT_IMPLEMENTED`),
    so the bridge builds the two parts itself.
  - **A time change since 2026-11-11 (ADR-031)** applies to the following part only, after its recurrence is
    attached, through the same code as a whole series (*Whole-series time change* below): `resolveEditTimes`
    reads the edit against the occurrence the split names, as Thunderbird builds it; a new start resets the part's
    changed occurrences and excluded dates (the earlier part keeps its own), then the edit's own excluded dates
    are added, then `writeSeriesTimes` writes the part's start and the end `afterElapsed(start, W)`; an end alone
    gives the part and each changed occurrence it carries the new wall-clock length `W` (`applyNewLength`). The
    part starts at the split as `writeSeriesTimes(newEv, splitDt, seriesLength(cappedClone))` (an all-day part as a
    plain date), so an all-day series stored with zoned dates keeps its days across a clock change (#330, #368);
    its rules' date-time UNTIL is read in the series' stored zone (`asAllDayItem(newEv, master.startDate)`).
    Superseded: the paragraph that follows, from "so Thunderbird's".
  - **A time change** (before 2026-11-11) (`start_iso`/`end_iso`/`all_day`) applies to the following part only, after its recurrence is
    attached, so Thunderbird's `onStartDateChange` moves its EXDATEs, RDATEs, each non-COUNT rule's UNTIL and the
    changed occurrences' RECURRENCE-IDs by the same amount, as an edit of a whole series does; since #287 the
    following part then moves as a whole series does (`shiftSeriesWithStart`, *Whole-series time change* below:
    its changed occurrences still at their slots and its rule's days go with it, which closes #328, where a part
    moved to another day kept naming the old days; one given its own time keeps it). Superseded: the changed
    occurrences kept their own times; then (first #287 version) every changed occurrence moved. The new times are read in the user's zone (or the edit's `timezone`; one Thunderbird does not know is refused by name, nothing written, for create and every edit scope: `toCalIDateTime` throws it outside its own null-returning try, #314; before, it was read in the user's zone) and
    written in the series' frame (`toCalIDateTimeInFrameOf`, for every edit through `applyDurationPreservation`;
    as Google Calendar does, a start alone keeps the length and an end alone changes only the end, the start kept
    being the item's own: the event's, one occurrence's current start, the split's slot; until #350 an end alone
    moved the start back by the stored length, which moved a whole series' occurrences and the occurrence a
    split starts at):
    a zoned series' own zone at the same instant, a floating series at the user's clock digits, kept floating (the
    inverse of `asShown`), as Thunderbird's event dialog keeps an event's zone. Read straight in the user's zone,
    a new start moved the series into it: its rule expanded there (a Thursday east of UTC can be a Wednesday in
    the user's zone), and `onStartDateChange`'s offset between a floating and a zoned start was the user's UTC
    offset plus the change, so excluded, added and changed dates no longer met the occurrences (#301). An all-day
    value (an edit to all day included) is the date as read with no zone (`asAllDayDate`, #303, note 034); an
    edit from all day to timed is written as read. An edit that leaves `all_day` out keeps the item's kind, all-day
    or timed (the edit tool's "Leave empty to keep existing"; #309, note 034); one that gives an all-day item a time
    of day without `all_day`, or whose all-day end would fall on or before its start, is refused before anything is
    written, asking the user (`editTimesError`, formerly `allDayEditError`, in the split too; note 034); so is a start
    and an end of different kinds (a side the edit leaves out keeps its kind; #318) and a timed end before the start
    (an end at the start is written, a zero-length event as Google makes one; the refusal explains that an end alone keeps
    the start only when no start was given, and a split's names the slot its part starts at). The same check runs on the
    occurrence the edit names (`applyEditToNamedOccurrence`). **A change of kind needs both times (#288, #349,
    2026-11-11):** an `all_day` other than the stored kind (the event's, the occurrence's on `this_only`, the
    series' on `all` and on a split) without both `start_iso` and `end_iso` is refused before the card with nothing
    written, on every scope, by `kindChangeTimesError` (checked first in `editTimesErrorOf` for one event, one occurrence and a series given no time, and once in
    `resolveEditTimes`, before `timesLeft`, against the occurrence read against, for series and split time edits); the message names both fields and says an all-day `end_iso` is the
    day after the last day. The dates are not derived from the stored ones (a timed event made all-day can span
    other days; one made timed needs the time of day and length the user wants). The `changes` answer of the check
    no longer has an `all_day` term: a change of kind is in `times`. A change of the series' kind named at an
    occurrence changed on its own (on `all` at the first occurrence, or a split) is read against the series' plain
    occurrence there (`slot`), the same swap `resolveEditTimes` makes for the series' own start: read against an
    occurrence already of the kind asked, that occurrence's own dates restated and were dropped, and the edit was
    answered "Nothing changed" while every other occurrence kept its kind. The swap never fires when the edit changes
    the NAMED occurrence's kind (`changesNamedKind`): then the edit is read against that occurrence, so its old times
    are the card's (an occurrence moved in time and made the other kind shows its own 14:00, not the slot's 10:00,
    as #369 requires). The kind is checked ONCE, before `timesLeft`, against the occurrence read against
    (`kindChangeTimesError(!!ref.startDate.isDate, patch)`): any change of kind needs both times (2026-11-12). So at an occurrence made the other kind on its own, `all_day` of the series' kind is a
    change of that occurrence's kind: given alone or with a start alone (the series' time or another) it is refused
    for both times; with both times (the series' own, or another end) it is made from that occurrence on, the card
    and the write agree. Before (2026-11-12 review), the series'-own-start swap read such an edit against the slot:
    the series' own times restated and it answered "Nothing changed", a start alone did too, and another end showed
    "All-day event: yes -> no" on the card while the write left that occurrence all-day. On `all` with no time the
    series path does not read the named occurrence. Superseded: `all_day` alone changed nothing
    while the card showed "All-day: no → yes" and the edit reported success, and from an occurrence on it split the
    series into two identical parts; a change to timed with a start only kept the all-day length as a 24-hour timed
    event (one-off and `this_only`), and on a series it got the mixed-kinds refusal. Pinned by
    `test/calendarAllDayAloneWest.test.js` and `test/calendarAllDayAloneEast.test.js` (cases in
    `test/helpers/allDayAloneCases.js`).
  - **`exdates_add`** go to the part their RECURRENCE-ID falls in (see *Excluded dates* below), added before the
    time change so they move with the part.
  - **A split at an occurrence that was changed on its own** (X), since 2026-11-11 (ADR-031): X is named by its own
    printed start. A new start resets X and every changed occurrence of the part (Google's "this and following"),
    so the part starts at the new time with no changed occurrence; X's own start restated, or the series' own start at X, is no change (X keeps its time, `timesLeft` and the rule in
    `resolveEditTimes`), unless the edit changes X's kind: it is then read against X, made with both times and refused
    with fewer (#288, #349); an end alone is a length
    `W` measured from X's own start: X ends at the end given and the part starts at its slot and lasts `W` (an end
    before X's start gets the usual "the event would end before it starts" text; the "keeps its own start" and
    "their usual time" prefixes are gone); every field the edit names is written over X and the part's other
    changed occurrences (`applyEditToChangedOccurrences`). Superseded (2026-11-10 to 2026-11-11): the text below.
  - **A split at an occurrence that was changed on its own** (X) is made in one write (2026-11-10): "from X on, new
    time" applies the time to X and everything after it, and X keeps its rename. X is carried
    into the following part with its own fields, then takes the edit there (`applyEditToNamedOccurrence`): with
    a new start, the part's start and end; with an end alone, the part's end, keeping its own start (the part
    starts at the slot, and the card names X by its own start and states its original time, `recurrenceIdSlot`
    from `getCalendarEventDetails`; an end before X's start is refused); every field the edit names (title, location, description, busy/free);
    its own changes the edit does not name are kept. A guest change is not made there: the bridge's one guest merge
    makes it on every item the split covers, X included (051). Every changed occurrence of the part whose own
    start, end or place the split changes (X, ones at their slots moved with the part) has its own attendees
    asked again, each found as stored by moving its RECURRENCE-ID back by the part's start change; one that keeps
    its own time and place keeps its answers. Superseded (#265): such an edit was refused (`SPLIT_FIELDS_OF_AN_OCCURRENCE`),
    naming a two-step route (X alone with `this_only`, then the following ones from the next occurrence), which
    left a partial result if the second step never came. `recurrence: {}` at X is still refused (below).
  - **The following part is a copy of the series (#291),** made as Thunderbird copies an event (`calendar-clipboard.js`
    paste: `item.clone()` and a new id; nothing else is stripped): `master.clone()` with its id cleared, which the calendar
    fills on `addItem` (`onIdChange` then renames its changed occurrences); its recurrence info is replaced by the
    series' from the split on. It keeps every property and parameter, reminder, category, attachment and
    relation, the organizer, and each attendee with every parameter. Until #291 it was a blank `calIEvent` given only
    the title, times, location, plain description, busy/free, attendee addresses and organizer, so everything else was
    lost on every split since the split first shipped. Provider identity lives outside the item (CalDAV href/etag in
    the calendar's metadata, keyed by the id), so a new id is enough. The edit's fields change only what they name:
    `""` removes a location; a new description is written through `descriptionText` (Thunderbird's setter drops the
    HTML version, the `ALTREP` parameter) and removes `X-ALT-DESC`, `X-MOZ-HTML` and `X-MOZ-ALT-DESC`, as an edit does.
    A guest change (`add_attendees`, `remove_attendees`) is applied to the new series and to each changed
    occurrence carried into it, each on its own list, by the one merge every edit uses (`applyGuestChange`, #332, #333,
    [051-calendar-attendee-list-edits-keep-entries.md](051-calendar-attendee-list-edits-keep-entries.md)); a guest-only
    split at a changed occurrence is therefore made. Until then a flat list (`patch.attendees`) was written through
    `setAttendeeList` (#297) and a changed attendee list at a changed occurrence was refused. The organizer is the series' (copied with it, every parameter kept): the edit's
    `organizer_email`, which the edit tool fills with the calendar's own address whenever it has a `calendar_id`, is
    not passed to the split, as an edit of a whole series never sets one. Superseded: the split used to write it as
    the organizer, which dropped the organizer's parameters (`SENT-BY`, `SCHEDULE-*`) and, on a meeting someone else
    organizes, named the user as its organizer.
    **Superseded 2026-11-12 by [054](054-calendar-own-organizer-when-guests.md) (#423):** `organizer_email` is never
    used; both parts of a split with guests and no organizer take the calendar's own address (`organizerId`); an
    existing organizer is still kept with every parameter.
  - **Attendee answers on the following part: one rule shared with iOS (Thunderbird parity).** Kept, unless the split
    reschedules the following occurrences: start, end or duration, all-day vs timed, a zone change (even at the same
    instant: the later occurrences then follow the new zone's daylight saving time, and Thunderbird's
    `prepareSequence` hashes DTSTART with its TZID, so it counts as a change), a new rule other than the one carried
    on, or location. Then every attendee but the
    organizer (same address as ORGANIZER) gets `PARTSTAT=NEEDS-ACTION` and `RSVP=TRUE`, other parameters kept. A value
    the edit only restates is no change (compared with the split occurrence's slot: `sameTime` on start and end, by zone and instant, the
    new rule's values against `splitRule`'s carried values, the location string); a new rule differing from the
    carried one only in form counts as a change, the safe direction (asking again only asks; a kept `ACCEPTED` on a
    moved meeting claims an answer nobody gave). Not a reschedule: title, description, busy/free, `exdates_add`
    (removing occurrences asks nobody anything new). The earlier part is untouched. Sources: Thunderbird never resets
    the STORED copy on a save (no PARTSTAT write in the editor, `CalTransactionManager` or `prepareSequence`);
    `cal.itip.prepareSequence` bumps SEQUENCE on a change to DTSTART, DTEND, DURATION, DUE, RDATE, RRULE, EXDATE,
    STATUS or LOCATION, and `CalItipMessageSender.buildOutgoingMessages` then sends every attendee at `NEEDS-ACTION`
    with `RSVP=TRUE`; RFC 6638 3.2.8 has a scheduling server reset every attendee but the organizer on a reschedule.
    The client does it here because the following part is a NEW resource, which a server's reset (for a changed one)
    never reaches. Core Thunderbird has no this-and-following edit to compare with (`promptOccurrenceModification`'s
    MODIFY_FOLLOWING throws NS_ERROR_NOT_IMPLEMENTED). This is the one place a rule is compared, and only to decide
    whether answers are asked again (see *No rule comparison* below). Superseded: the first version kept the answers for
    a start relabelled into another zone at the same instant, which on a series kept in a zone with other daylight
    saving dates kept `ACCEPTED` for occurrences an hour from the times answered.
  - **Refused, writing nothing:** an EXRULE (a negative rule, comm-central 161+) the split cannot keep; a rule
    whose end or count cannot be read; a series that repeats by added dates alone (no rule to divide); an `exdates_add` value that names no occurrence; a rule item that cannot be rewritten (an immutable item throws); a time
    change between all-day and timed when the following part carries an RDATE or the edit's own EXDATE (a new start
    has reset its changed occurrences and excluded dates first, since 2026-11-11; before, those were refused too), or
    (without a new rule) a rule with UNTIL (RFC 5545 needs them in the start's value type, and moving the start
    keeps theirs; the same `kindChangeError` as a whole-series edit, below); and `recurrence: {}` at an occurrence that was changed on its own (the one event left would
    lose its changes).
  - The capped rule is not read back and compared with the one written: Thunderbird re-serializes a rule in its own
    part order (FREQ, COUNT, INTERVAL above 1, the BY-parts, UNTIL, then WKST unless MO), so such a comparison
    refused every split of a rule with a week start.
<!-- END PRESERVED BLOCK -->

## Restating a rule

<!-- BEGIN PRESERVED BLOCK -->
- **Restated rules with `other` parts are refused,** for every edit scope: an edit that restates the rule of a
  series whose stored rule has `other` parts is refused before the card by `otherPartsRefusal`, because restating
  would drop those parts. The stored rule is fetched with the edit's `calendar_id`; when it cannot be read, a
  restatement is refused too. `{}` (stop repeating) is allowed.
<!-- END PRESERVED BLOCK -->

## Moving a series to another day

<!-- BEGIN PRESERVED BLOCK -->
  - **Named from the first occurrence** (a `recurrence_id` whose occurrence's RECURRENCE-ID is the series' start,
    `isFirstOccurrence`, even if it was moved on its own; or no `recurrence_id` and the new start, or for an end
    alone the new end, on the series' own date as the read tools show it, `shownEventTimesIso` in
    `calendar_event_read.js`): a plain shift of every occurrence. Thunderbird's `onStartDateChange` moves
    EXDATE/RDATE, UNTIL and the RECURRENCE-IDs by the start's change in UTC; `shiftSeriesWithStart` (bridge,
    after `editTimesError`) handles the changed occurrences as calendar apps keep the user's edits
    (2026-11-10): one still at its slot (its own start, moved by that UTC amount, lands on its
    moved RECURRENCE-ID; changed only in title, notes, place, guests or length) moves by the same amount and keeps
    its changes, its own length included (a field the edit names is then written over every changed occurrence,
    #351, *An "All events" edit* below); one given its own start keeps its own start and end, only its RECURRENCE-ID moved (so it still
    replaces its slot and shows once). An end alone moves no start, so it changes no changed occurrence (#350
    kept this rule as it was), and excluded dates stay excluded. A first occurrence the edit names by `recurrence_id` takes the edit (its
    times and named fields, `applyEditToNamedOccurrence`: a new start gives it the series' start and end, an end
    alone the series' end with its own start kept), even when given its own time; with no `recurrence_id`
    none is named. Superseded: (first #287 version) every changed occurrence moved by the shift, one given its own
    time included (a 9:00 series moved to 10:00 took one moved to 11:00 to 12:00, a time nobody chose); (before
    #287) the changed occurrences kept their times while their RECURRENCE-IDs moved. And on a move to another day (days counted from the date digits in the old start's zone)
    the rule's plain BYDAY weekdays and positive BYMONTHDAY days (`ruleShiftedByDays`); a WEEKLY rule with
    INTERVAL > 1 also moves its WKST (default MO), as ical.js groups the days into weeks from it. Refused,
    writing nothing, wherever ical.js would expand the shifted rule to other dates than the old ones moved: an
    ordinal or signed BYDAY, BYSETPOS, BYYEARDAY, BYWEEKNO, a BYMONTHDAY outside 1..28 before or after the move
    (`DAYS_IN_SHORTEST_MONTH`), a MONTHLY rule on its start's day moved off 1..28 or into another month, a
    YEARLY one on its start's day on a leap day or moved across the end of February, plain BYDAY with BYMONTH
    or (MONTHLY/YEARLY) INTERVAL > 1, BYMONTH on a DAILY or WEEKLY rule, a BYMONTH the move leaves, an EXRULE,
    a time change of a rule with BYHOUR/BYMINUTE/BYSECOND, and a new rule (with `freq`) given with a move to another day (make the move, then
    the rule, in two edits). A change between all-day and timed (`kindChangeError`, one check for the series
    and the split's following part, made before the same-start return, since `compare` takes only the date of a
    DATE) is refused, on its own day as on another, when the series still carries a non-rule item once the new start has
    reset its changed occurrences and excluded dates (`resetChangedOccurrences`): an added date (RDATE) or a date the
    same edit excludes (`exdates_add`) ("change it in the calendar app"), or, without a new rule, a rule with UNTIL
    (same refusal; the edit tool lets no new rule through, topic 065). Thunderbird's
    `onStartDateChange` does compute a UTC amount between a DATE (its digits at UTC midnight) and a time, and
    moves those dates by it in their own value type, so they leave their occurrences: changed occurrences are
    duplicated, excluded dates come back (also so on main, before #287). A DATE EXDATE removes a timed
    occurrence by its day (the first 8 characters of the occurrence's own date in its zone, a changed one by its
    RECURRENCE-ID, bug 734245), as the harness's `seriesOccurrences`
    now does. Superseded: (first version) the changed occurrences kept their times on such a move while their
    RECURRENCE-IDs moved; (second) a same-day change was let through and a day move refused only with changed
    occurrences, advising "make the move first", which led into the same-day breakage.
  - **Since protocol 2.0.2 (#465)** the edit tool gives a new time to every occurrence, whichever is named, and refuses
    another day ([a new time for every occurrence](065-which-occurrences-of-a-repeating-event-a-call-means.md)). Superseded:
    a time change named from a later occurrence was rewritten to `this_and_following` (`routeSeriesTimeChange`), and one
    from the first moved the rule's days with it; the bridge's split still does both.
  - A `recurrence_id` without `edit_scope` stays `this_only`. Superseded (before #287): an `all` move set the
<!-- END PRESERVED BLOCK -->

## Deleting from an occurrence on

<!-- BEGIN PRESERVED BLOCK -->
- `calendar_event_delete` takes `delete_scope` ('this_only', 'this_and_following', 'all') and `recurrence_id` for a
  repeating event, as the edit takes `edit_scope`. **No default scope:** a repeating event with none is refused before
  the card with the question "Just this one, this and following, or all of them?"; an unknown value is refused by
  name (the edit's `normalizeArgs` drops one silently); an occurrence scope without `recurrence_id`, and a
  `recurrence_id` the tool cannot read, are refused. An event that does not repeat is deleted as before, whatever
  the scope says.
- **One builder for the split and the delete:** `earlierPartBefore(master, rid)` in the bridge is the split's earlier
  part (every rule capped before the slot by `splitRule`, added and excluded dates and changed occurrences from the
  slot on dropped, all-day dates written plain by `asAllDayItem`). `splitRecurringEvent` writes it and adds the
  following part; the delete's 'this_and_following' writes it in place of the series (`modifyItem`), so the named
  occurrence and every later one go and nothing is added or lengthened. The EXRULE and unreadable COUNT/UNTIL
  refusals come with it; the split's no-rule and alignment refusals stay in the split (they concern the following
  part), so a series of added dates alone can be cut.
- **The cut is at the slot** (the RECURRENCE-ID): an occurrence moved on its own is named where it is now
  (`occurrenceNamedBy`) and the series is cut at its original time; a later-slot occurrence moved before the cut's
  day goes, an earlier-slot one moved past it stays (Google and iOS cut the same way). The card then also says
  "(from <start>, originally <slot>)", from `getCalendarEventDetails`' `recurrenceIdSlot`.
- **First occurrence = all:** 'this_and_following' at the first occurrence (`recurrenceIdIsFirst`) is routed to 'all'
  by the tool before the card, so the card says every occurrence goes and the item is deleted. The bridge refuses it
  if it ever arrives.
- 'this_only' excludes the occurrence on a clone of the series (`asAllDayItem`, `addExdateToItem`), as the series
  edit's excluded dates do; the stored item is never changed in place.
- **Check before the card:** the tool reads the details with the `recurrence_id` (the card's Start is the named
  occurrence), routes the scope, then calls `deleteCalendarEvent` with `check_only: true`, which runs every refusal
  and returns before the invitation step and the write. The check and the confirmed write pass the same arguments
  (`deleteCallArgs`: event id, routed scope, recurrence_id; no calendar, so the first calendar holding the id, as
  the card's read). The card, the bubble after the write and the tool result each name the scope. The bubble names
  no date ("This and every later occurrence deleted; earlier ones stay"): the cut is at the slot, which for an
  occurrence moved on its own is not where it is now, and the card already states both. A check that throws or
  answers nothing fails the call (`exec_fail`) before the card; it never leaves the converse waiting. The bridge's
  old `confirm` argument and its window.confirm branch are gone (the only caller always confirmed via the card).
- A this-and-following split or delete named at a time after a COUNT series' last occurrence names no occurrence,
  so it is refused and the series is unchanged: neither can lengthen a series (#272).
- The cap's value type (#392) lives in the shared builder, so a floating timed series' cut gets a floating UNTIL
  (no Z) on the delete as on the split. Thunderbird drops the named occurrence with either form (it reads both at
  offset 0); a Z cap misled apps that read floating times on the viewer's clock, which east of UTC kept it.
  Superseded: "not handled here, a separate fix in the cap", whose premise (Thunderbird keeps it west of UTC) was
  wrong.
<!-- END PRESERVED BLOCK -->

## Lines the live notes had about it

Each line below stood in the note named, and was reworded or taken out there when the code went. As they were, so
some begin or end mid-sentence.

### Note 050

<!-- BEGIN PRESERVED BLOCK -->
- **The rule is read from `recurrenceInfo` only** (`ruleValuesOfItem` / `rruleOfItem`, used by both read tools and
  by the split): the fields describe its first rule item. **Thunderbird 140-160 expands EVERY rule item** (no

  is refused and `{}` clears them all. A split of such a series divides every rule at the split (#265, below).

  occurrence time, e.g. every split cap (split minus one second) read one day late.

  in the skipped spring interval reads that much late with the instant kept (a split cap on the change day, for a start

- **Validation at the tool boundary only:** `recurrenceArgError` runs in `calendar_event_create` and `calendar_event_edit` before the confirmation card. It refuses an invalid field with `recurrence.<field> has an invalid value "<value>": <allowed>`. The checks:
  - `freq` is in the enum and is required unless the object is `{}` on an edit; on create `{}` is refused too
    (there is no rule to clear, so it would make a one-off event out of a request to repeat), and create's messages
    suggest neither `{}` nor leaving recurrence out to keep a rule (create's `other` refusal says to create the
    series in the calendar app; edit's says to omit recurrence to keep the stored rule);

  A non-object `recurrence` (e.g. the RRULE string the read tools printed before) is refused by create and edit
  alike; create used to drop it silently and make a single event.

  refused before anything is written, for every scope. On the whole series and on a split the EXDATEs are added

- **Since protocol 2.0.2 (#465) the edit tool refuses every repeat rule** on an existing event ([which occurrences a call
  means](065-which-occurrences-of-a-repeating-event-a-call-means.md)), so the edit half of the next point and of `recurrenceArgError` above is
  no longer reached from the tool.

  an edit of a repeating event with `start_iso`/`end_iso` whose scope resolves to `all`, unless it stops the
  repeat (`recurrence: {}`).

    `exdates_add` are added after it; stopping the repeat resets nothing), then `writeSeriesTimes` writes the start

    hour, refused), then `shiftSeriesWithStart` moves the rule's days on a move to another day. An end alone

    RECURRENCE-ID" (`recurrenceIdIsFirst`, so the edit's `all` routing and the delete's "this and following from the first = all" routing; the `all` refusal in `modifyCalendarEvent`; the split refusal; the delete's `this_and_following` refusal);

    an edit naming the first visible occurrence was routed to a split that left an earlier part with no
    occurrence (later `all` edits never reached it), and an edit with no `recurrence_id` on the first

    occurrence at its slot as written (`resolved.named`). A split names its part's own start, so its gap is
    0. A DTSTART that is not on the rule's own days (a rule naming other weekdays) is still an occurrence:

    written; before, the length was measured from DTSTART's slot). Known corner: a first occurrence moved ahead of an earlier slot
    is "first" by start, so a split at it is refused though an earlier part would keep one occurrence (a
    refusal, nothing written). Pinned by `test/calendarSeriesFirstExcluded.test.js` and two rows of
    `test/calendarRecurrenceFormat.test.js` (a split at the first occurrence after a start that is none).

  result said the whole series. A `recurrence` (a rule, or `{}`) on a `this_only` edit is refused before the card
  in `_runEditCalendarEvent`, as Thunderbird never expands a rule written onto an occurrence; the edit used to report
  success while the series kept its rule.

  take the fields from the series itself. A split (`this_and_following`) does the same over its following
  part, in `splitRecurringEvent` after the occurrence it starts at takes the edit and before the attendee
  answers are decided: every changed occurrence carried into the part takes each field the split names, so a
  new place asks that occurrence's attendees again (the split's rule, above); the earlier part's keep their own.

    series' fields, or, when the read names an occurrence (`recurrence_id`, which the tool passes on a split),

    on `all` and `this_and_following` the tool drops them from the edit before the check, with the same details

    keeps its own value of a restated field. A split at an occurrence changed on its own compares with that
    occurrence: "from Wednesday on, back in Room A" when Wednesday to Friday were each moved to Room B is a
    change, written to Wednesday and every carried occurrence (their attendees asked again; the plain ones
    keep their answers, as the place equals the series'). When the details cannot be read, such an edit is

  time change took the edit's fields); a split's carried changed occurrences kept theirs too, except the one it
  starts at; (first #351 version) a restated field was written over every changed occurrence while the card
  showed no line for it; and (second #351 version) the comparison read the series' values on a split too, so
  "back in Room A" at an occurrence moved to Room B changed nothing, and the details carried no notes, so

  the split's carried occurrences and their answers; the HTML copies; restated title, place, notes and
  busy/free from the tool's `run` through the card; a split at an occurrence with its own place and its own
  notes; the refusal when the event cannot be read; `this_only` setting an occurrence back to the series'

- **No rule comparison.** Neither client compares a restated rule with the stored one above the provider boundary. TB writes the rule through to Thunderbird's calendar. (The split's attendee rule, above, compares in the bridge only to decide whether answers are asked again; it never refuses or skips a write.)

from one date on ([which occurrences a call means](065-which-occurrences-of-a-repeating-event-a-call-means.md)). The scopes, the cut and the routing
below are the bridge's, or how the tool was before.

- `test/calendarRecurrenceFormat.test.js` runs under TZ=America/Vancouver, with the real bridge in `node:vm` via `test/helpers/calendarBridgeHarness.js`. The harness's `fakeRecurrenceInfo` and `recurrenceItem` model RRULE/RDATE/EXDATE items by `icalProperty.propertyName` (RDATE/EXDATE with their `date`), changed occurrences (`exceptions`), and a LIVE `getRecurrenceItems` list; `fixedZone` and `FLOATING_ZONE` model a zone other than the user's and floating time; the calendar has `addItem` and creatable events, so the real create and split run.

- Split tests assert OCCURRENCES: for each start kind and for an unbounded, a COUNT and an UNTIL rule with EXDATEs,
  RDATEs and changed occurrences on both sides of the split, the two parts' occurrences together equal the series'.
  The same loop pins the earlier part's UNTIL in its start's value type for every kind, floating included (no Z).

- `test/calendarSplitKeepsProperties.test.js` pins the following part as a copy of the series (#291): every property
  and parameter, reminder, category, attachment, the organizer and each attendee entry; the edit's fields change only
  what they name; the series' organizer stays whatever `organizer_email` the edit tool fills in (through `modifyCalendarEvent`, also at a changed occurrence with only excluded dates); a changed attendee list; and (superseded 2026-11-12 by 054, #423: `organizer_email` is never used; a series with guests and no organizer gets the calendar's own address, pinned in `test/calendarOwnOrganizer.test.js`)
  the attendee-answer rule, kept for each non-rescheduling field and a restated value (all-day and floating series
  included, and a start restated in the user's zone, which is written in the series' own zone or kept floating, so no
  later occurrence moves, checked with `seriesOccurrences`), asked again of all but the organizer for each
  rescheduling one, a start given the same digits in the user's zone (another instant) included. The harness models CalItemBase for it: `fakeAttendee` (CalAttendee with `clone`), attendees,

  tool's start, the scope line, the relay, the result), every refusal before the card, routing (first = all for
  this and following, while this only at the first occurrence removes just it; an event that does not repeat), a

  date), all-day in plain and zoned dates, the last occurrence, COUNT series, a split and a delete after a COUNT
  series' end (refused, unchanged; #272), a floating timed series' cut (no Z on the UNTIL, the named occurrence
  gone; #392), the next clock change. Stored series are made read-only (`readOnlySeries` in the harness: the recurrence
  info's mutators throw, a clone is mutable), so a write to the stored item instead of a copy fails. The split's
  earlier part is pinned value by value in `test/calendarRecurrenceFormat.test.js` ("split: the earlier part, value
  by value, and the refusals").

  edit, after its routing, and fails the call with the bridge's refusal. The bridge returns from the check at its
  first write, in both paths: in `modifyCalendarEvent` just before the save (until #298, just before the excluded
  dates of one occurrence went to its series, a write that path no longer makes), in `splitRecurringEvent` just before the earlier part is written. So
  every refusal is made by the check, the split's new-rule write failure and its refusal to stop repeating at an
  occurrence changed on its own included (before #339 these two came after the check, so the card was shown for an

  tool's wording, which names how to find it), and the tool's "new repeat rule with a move to another day", which
  compared the date text in the user's zone and so refused a move that is the same day in the series' own zone
  (the bridge counts days in the series' zone, `NEW_RULE_MOVE`). `getCalendarEventDetails` no longer returns
  `recurrenceIdError`. An event_id that names no event gets `EDIT_EVENT_NOT_FOUND_ERROR` from both paths, which

  a terse "event not found". The census of the two functions' refusals is

  before each change: a bound a split writes (an occurrence minus one second) and a last day the tools write each

  (2026-11-11: `toCalIDateTimeInFrameOf`, `shownNaiveIso`, `shiftSeriesWithStart` and the split no longer call it).
<!-- END PRESERVED BLOCK -->

### Note 034

<!-- BEGIN PRESERVED BLOCK -->
(`dayDigitsFrom`, `dayDateFrom`), and comparisons use `compare`, never the epoch, whatever zone

  series, one occurrence, the following part of a split) gets a floating DATE. An all-day edit is one

  applied, in `modifyCalendarEvent` and in the split's following part), and the message tells the

  write and returns without writing (the split too), so the rule is not copied into the tool.

- `applyRecurrenceToItem`, which relabels an all-day item's start and end before it writes a rule,
  so a rule-only edit or a split's new rule on a series stored with a zoned start keeps the day its
  bare-date UNTIL names. Relabelling a DATE moves none of the series' dates: Thunderbird's

start lost its last day, and a split of it was refused. A floating DATE's instant is its digits at

title-only edit), `applyRecurrenceToItem` (any rule written), and both parts of a split (the earlier
part before its cap is written, the following part once its recurrence is attached, before the time
change). `addExdateToItem` writes an all-day RECURRENCE-ID as a plain date. A one-occurrence edit

date-time UNTIL keeps its last day, above), and the split tests
compare the parts with the same series written with plain dates. The split's refusal of an earlier
part that would lose a day before the split (a look-back comparison of RECURRENCE-IDs) is deleted:
a zoned all-day start was its only trigger, and none reaches it now. Superseded (#303 to #329): values copied from a stored series kept its zone (the split's
following part when the edit restated no dates, `splitDt`, and EXDATEs, `addExdateToItem` cloning
the RECURRENCE-ID); stored zoned series were left as they were, only an edit that restated their dates
or wrote a rule rewrote the start and end floating, and the split's refusal guarded the rest. The harness moves dates as Thunderbird does for this: its

days only (ical.js `Time.adjust`). Pinned by `test/calendarAllDayHasNoZone.test.js`,
`test/calendarRecurrenceFormat.test.js` (split invariant over zoned east/west and plain all-day kinds)

  `isValidPlainDate` and the bridge's `dayDigitsFrom` use; a local getter names the previous day

  Scope line names an all-day occurrence (`recurrence_id`, `recurrenceIdSlot`) by its date, taking
<!-- END PRESERVED BLOCK -->

### Note 051

<!-- BEGIN PRESERVED BLOCK -->
  - `all`: the series and every occurrence changed on its own (`applyGuestChangeToSeries`);
  - `this_and_following`: the new series and every changed occurrence carried into it. The earlier part
    keeps its guests. A split at a changed occurrence is made, guests and every other field the edit names
    included (#287): that occurrence takes the edit and keeps its own changes the edit does not name.

- The experiment's `schema.json` declares `add_attendees` / `remove_attendees` on `modifyCalendarEvent` and
  on the split's patch; a flat `attendees` list is declared only for `createCalendarEvent`. A guest item's

The split's following part kept entries since #291; #297 moved that step into the shared helper.

edit of an occurrence with its own guests overwrote them with the series' list (#332), and a whole-series or
this-and-following change never reached the changed occurrences (#333). Both functions are gone.

- The split's own rule for asking attendees again when it reschedules the following part:
  [050-calendar-recurrence-one-format.md](050-calendar-recurrence-one-format.md).
- Tests: `test/calendarAttendeeChangeKeepsEntries.test.js` checks the rule for all three edit kinds and for
<!-- END PRESERVED BLOCK -->

### Note 054

<!-- BEGIN PRESERVED BLOCK -->
  the notice on create, every edit scope (a split counts both parts) and delete this_only / this_and_following.

- split: on the new series AND the earlier part, before the ask-again step, so the organizer (same address as
  an attendee entry) is not reset to NEEDS-ACTION.
- delete `this_only` / `this_and_following`: on the series written in place (`replacement`), after `check_only`.

`guest_notice` is declared in the experiment's `schema.json` returns of createCalendarEvent, modifyCalendarEvent
and splitRecurringEvent (the schema check the guest-change tests run caught it undeclared, 2026-11-12). A
<!-- END PRESERVED BLOCK -->

### Note 065

<!-- BEGIN PRESERVED BLOCK -->
The bridge can still split a series (`splitRecurringEvent`, and "this and following" on edit and delete); no tool reaches it.
<!-- END PRESERVED BLOCK -->
