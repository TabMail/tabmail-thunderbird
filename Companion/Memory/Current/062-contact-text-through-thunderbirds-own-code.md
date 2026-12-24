# A contact's text is read and changed only by Thunderbird's own code

`contacts_add` and `contacts_edit` go through `changedContact` (`chat/modules/contacts.js`) to the `tmContact` piece
(`chat/experiments/tmContact`), which uses Thunderbird's `VCardProperties`. The confirmation card shows what the piece reads
from the text that will be saved, so the two cannot differ. Do not rewrite vCard lines in the add-on: escapes (`,` `;` `\`),
lists, groups (`item1.EMAIL`), quoted parameters, folding and the differences between vCard 3.0 and 4.0 each broke a
hand-written version. Everything that shows or looks up contacts (`contacts_search`, the recipients' names, the delete question,
contact mentions) reads them through `readContacts` in the same file, for the same reason. The address book API gives a
manifest V3 add-on only the `vCard` text, never `properties`.

Facts, measured on Thunderbird 140.17.0 and 162.0:

- **`contacts.get` can answer an old text on Thunderbird 140.** For a contact created since Thunderbird started, in an address
  book whose contacts nothing has listed yet, it keeps answering the text from before the last `contacts.update`; a change made
  from that text undoes the one before. `contacts.list(bookId)` is always current, and it loads the book, after which `get` is
  current too. So `contacts_edit` reads the list once, before the card, and looks up only the contact before saving. Never
  drop the first read: the second is safe only after it. Thunderbird 162 answers `get` correctly.
- **`contacts.list` holds the main thread in one piece**, with 3,000 contacts Thunderbird added itself for 0.05 to 0.2 s on
  140 and 162 alike. **On 140 it is much slower for contacts an add-on created or changed:** `contacts.create` and
  `contacts.update` also store every character of the vCard text as a property of its own ("0", "1", "2" and so on), and that
  stays after a restart. A book of 3,000 contacts made with `contacts.create` took 0.8 to 1.2 s, and up to 2.2 s on a busy
  Mac. One save leaves about 100 such properties on a small contact and about 70,000 on one with a 50 KB photo, whose save after
  the yes then takes 0.5 to 0.9 s on 140. 162 stores none. So fill a test book with Thunderbird's own code
  (`VCardUtils.vCardToAbCard` and `addCard`), not with `contacts.create`, before timing anything.
- **The preferred address of vCard 3.0 is `TYPE=PREF`.** 162 turns it into `params.pref` on reading and back on writing; 140
  leaves it among the types and itself takes the first address listed as the preferred one. `tmContact` follows the running
  Thunderbird for which address is first, and leaves one address marked after a change.
- An untouched read and write is not byte-equal: a group is written in capitals and quotes that are not needed go. Compare
  contacts by their entries, not their text.
- A `NICKNAME` with several values comes as an array; so can a part of `N`.
- Thunderbird hands a field left out of a call to the piece as null, and refuses a call with a field `schema.json` does not
  name. `test/helpers/contactText.js` does the same.

Tests: `test/contactText.test.js` runs both tools through the real piece on copies of Thunderbird's own code of both versions
(`test/fixtures/mozilla`), and takes each method the piece uses away once. The copies do not follow Thunderbird: a changed
class in a new version shows in the release smoke's `install` step, so the smoke's own Thunderbird must be updated to it first.

To measure in real Thunderbird: topic 052's method, with the add-on folder installed by `AddonManager.installTemporaryAddon`
and a page of the add-on opened in a `contentTab`; a proxy pref to a closed port keeps the throwaway profile offline.
