# Which occurrences of a repeating event a call means

Recorded 2026-12-25 (#465, protocol 2.0.2). The iPhone app has the same rules (`CalendarWhichOnes`,
`CalendarSeriesQuestion`, `CalendarSeriesRefusal`), so the two apps ask and refuse in the same words.

`calendar_event_edit` and `calendar_event_delete` take `which_ones`: what the user's words say about which occurrences
they mean, `one`, `from_a_date_on`, `every_one` or `not_said`. `occurrencesMeant` (`chat/modules/calendarSeries.js`) is the
one place that turns it into the bridge's scope (`edit_scope`, `delete_scope`). The assistant sorts words; it names no
scope, and one it gives is ignored.

- **One occurrence** goes to its card, with no question in the chat.
- **Every occurrence needs the user's answer first,** also when the assistant says that they already gave it, because past
  ones change too. The first call is held back with the question for the user ("Just this one, or all of them, past ones
  too?"). A later call passes when the chat holds, in this order: the user's turn the assistant was told to ask in, an
  answer of the assistant with a question mark, and a message of the user. The app does not read what the user answered:
  the assistant sorts that again, and the card shows it.
- **One answer is for one series and one card.** `cardShownFor` uses it up.
- **Nothing is stored for it.** The series asked about is kept beside the turn object (a `WeakMap` on
  `ctx.persistedTurns`), so a restart, a retried turn or one dropped from the history means that the user is asked again.
- **From a date on is refused,** for a change and for a delete: it would split the series, which calendar servers and other
  people's calendars don't take well. The refusal carries the user's way to do it in Thunderbird, with the day before
  and the day itself, weekdays included. From the first occurrence on is every occurrence.
- **A repeat rule on an existing event is refused,** on any event. The words fit the event: only a series has "Edit all
  occurrences" in Thunderbird.
- **Dates taken out of a series** (`exdates_add` alone) name themselves: no question. The card names each date, because it
  is the only place where the user sees them, and says that the rest of the series stays.
- **The add-on says it itself:** when a call is held back or refused, it writes "Nothing was changed yet." or "Nothing was
  changed." into the chat, whatever the assistant then says.
- An event that does not repeat has no occurrences: `which_ones` and `recurrence_id` mean nothing there.

**Weekdays come from the add-on.** `calendar_event_read` prints `start_weekday`, `end_weekday` and `until_weekday` beside the
dates, on lines of their own because the `*_iso` values are given back to the tools as they are. Without them the
assistant worked out the weekday itself and began a new weekly series a week late. It still did in some runs with the
weekdays there, so for a series with an end the tool also prints `next_date_after_series_end` and its weekday: the date the
series would have had next (`nextAfterEndOf` in the bridge: the same rule without its end, expanded by Thunderbird). It is on
the user's clock, as every date the tool prints, so for a series kept in another zone it can differ from `until`'s frame. It is
left out where Thunderbird would expand for long, a daily series to the year 9999 about 23 seconds: an end more than 100
years after the start, or a rule finer than a day. It is also left out for a rule with both a count and an end date.

**Older add-ons:** the backend serves `which_ones` from protocol 2.0.2 only, so an installed add-on keeps its own rules.

**An event's notes** are printed by both reads, by `event_id` and by start: a new series that takes over from an ended one
gets them, and an edit that replaces the notes can keep what is there.

## A new time for every occurrence

`seriesTimeRefusal` (bridge) decides before anything is changed; the iPhone's `CalendarSeriesScope` has the same rules.

- **Any occurrence can be named,** and stands for all of them: the new time is given on its own date, and every occurrence,
  past ones too, gets that time by the clock. With none named it is the series' first.
- **The card shows the occurrence named,** with the times it has now, and the scope "Every occurrence, past ones too".
- **Another day is refused,** with the words for a repeat rule: a series is moved to another day in Thunderbird. With none
  named, the assistant is told to ask whether just that one is meant.
- Known limit, as on the iPhone: the date is read in the series' own zone, so a series kept in UTC is refused as another day
  when an hour's move crosses midnight there. Nothing is written.
- **An occurrence moved on its own can't be named** for a new start: it is not at the series' time, so the card would show a
  change that is not the series'. A new end alone can: it is a length. With none named, the start is for the first one's
  place in the series, whatever time that one was moved to. One in another zone at the series' moment can be named: its
  times are the ones the edit and the card go by, but whether a zone given is new is asked of the series.
- **Nor can one the series has at another time of day:** a date added with its own time, or a rule with several hours (other
  programs write both). The change is a difference there, not the time on the card.
- **A time zone given with a new start is stored,** for a series, one occurrence and a single event, as on the iPhone, and
  the card names both zones. Without one, the event keeps its own. A zone without a new start changes nothing; an
  `end_iso` alone is only read in it.
- **A zone in which the occurrence falls on another date is refused for a series,** as its days would be other ones there.
  The refusal says how to give it that time in its own zone, and that it then shifts in the other one when only one of
  them changes its clocks.
- **The last day, excluded and added dates follow by the clock** when a series changes its zone (`moveDatesToNewZone`):
  Thunderbird moves them by the start's change in UTC, an hour off where the zones change their clocks on other days, which
  would lose the last occurrence or bring an excluded one back.

## A new series

The create card says the repeat in words (`recurrenceInWords`), as the delete card does, and shows every guest. A last day
before the start is refused before the card with both dates (`endBeforeStartError`): it would not repeat (Thunderbird always
counts the start as an occurrence, and only that one would be left), and the last day of the old series is easily taken over
with the rest of its rule. A rule with both a count and a last day stops at the earlier one, so the card names both.
Accepted limit: a last day after the start but before the rule's first own day also leaves only the start, and reaches the card.

The bridge can still split a series (`splitRecurringEvent`, and "this and following" on edit and delete); no tool reaches it.

Tests: `test/calendarSeriesQuestion.test.js` (the rules, through both tools, the cards and the bridge),
`test/calendarCreateAllDayEnd.test.js` (a new series that ends before it starts),
`test/calendarSeriesNewTime.test.js` (a new time for every occurrence, and time zones),
`test/helpers/readWeekdayCases.js` (weekdays and the date after the end, west and east of UTC). The older calendar tests name the bridge's scopes;
`test/helpers/bridgeWords.js` turns those into the assistant's words with the user's answer already in the chat.
