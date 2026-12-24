# Thunderbird calendar and contact code used by tests

Unmodified copies of files Thunderbird ships, so tests can check the
calendar bridge and the contact piece against the date, length and recurrence code Thunderbird
actually runs, instead of against a fake of it. All are under the Mozilla
Public License 2.0, like this repository.

| File | Source (comm-central revision 226a299e) | SHA-256 |
|---|---|---|
| `Ical.sys.mjs` | `calendar/base/modules/Ical.sys.mjs` | `968a58922da7b61cbc57655f9772bd70d2977237f7f9621c1ef3e2922c87173e` |
| `CalDateTime.sys.mjs` | `calendar/base/src/CalDateTime.sys.mjs` | `d37e2a6644317141b17ba8839e4fc1f1bbb822ea8389a997a9241b2eb7b2010d` |
| `CalDuration.sys.mjs` | `calendar/base/src/CalDuration.sys.mjs` | `db8c9afb17c48e742cc8f3037ff0eaac96619b3d35856097f22ee7dd02a46d8b` |

The contact code, for `test/contactText.test.js`, in the two versions it differs in (both run on the `Ical.sys.mjs` above,
which is newer than 140's own; the piece was also run in Thunderbird 140.17.0 itself):

| File | Source | SHA-256 |
|---|---|---|
| `VCardUtils.sys.mjs` | `mailnews/addrbook/modules/VCardUtils.sys.mjs`, comm-central revision b5ef61a8, as Thunderbird 162.0 ships it | `ca7ce61125b0d0a1272d202ad0cd5b2dadf6b7b6786f9ee6321a9123146f40f8` |
| `VCardUtils-esr140.sys.mjs` | the same file, comm-esr140 revision 259d410e369e (hg.mozilla.org), as Thunderbird 140.17.0 ships it | `da73079f16baa00cc6fe539af25853ee3cc8278c88a1c611463aa96d45a9771e` |

Fetched from `https://raw.githubusercontent.com/mozilla/releases-comm-central/<revision>/<path>`.
The calendar files' revision is Thunderbird 161.0a1, newer than the versions the add-on
supports; the tests check the bridge against this one revision only. Recurrence
expansion differs between versions (BYSETPOS was rewritten in 159), which is why
the bridge does not translate rule parts whose expansion changed.

Used by `test/calendarRecurrenceNative.test.js`, whose first test checks the
hashes above, and through `test/helpers/nativeCalendarDates.js` by the series
time tests. They are test inputs only and are never loaded by the add-on.
