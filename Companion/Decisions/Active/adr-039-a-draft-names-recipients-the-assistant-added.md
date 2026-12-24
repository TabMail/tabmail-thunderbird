# ADR-039: A Draft Names the Recipients the Assistant Added

**Date:** 2026-12-23
**Status:** Accepted. The iPhone app's ADR-IOS-130 in Thunderbird; builds on ADR-033 (addresses).

**Context:** The assistant can put a recipient in a draft that the user did not ask for. An added address is easy to miss
before Send.

**Decision:**
1. The draft's window says who was added: "Added to Cc: records@example.net", one line per field, in a bubble below the
   text with "Close". It shows whole addresses, never the name the draft gives them, at most
   `SETTINGS.addedRecipients.addressesShown` per line and then "and 2 more" with "Show all". Characters that show nothing or
   turn the text around are left out.
2. The rule is the iPhone app's (`agent/modules/addedRecipients.js`): each field before and after, by address; an address
   counts as asked for when the user's own words for this draft hold it whole, or hold the first or last name of exactly
   one contact that has it. Both apps run the same bytes of `test/added-recipients-cases.json` and pin their SHA-256.
3. An edit starts from the draft there was, a new email and a forward from nobody. A reply starts, in each field the
   assistant's list overwrites, from the reply-all list the add-on builds, and in the others from what Thunderbird's reply
   window holds: a reply to the user's own email keeps the To and Bcc Thunderbird fills in, and the user chose those.
4. The user's own words are the messages they typed in the chat window (`chat/modules/ownWords.js`) and the instructions of the
   draft's edits. Every draft of a turn has the words that led to it; the first message after it starts over, but an answer
   to a card goes on with its request. A suggestion taken with Tab never counts. A contact picked with @ stands for its
   addresses; an email picked with @ names nobody.
5. Contacts come from the address books the user fills (`agent/modules/userContacts.js`): not "Collected Addresses", not a
   book that asks a server on every search. A contact the assistant saved in this session asks for nothing, but still makes
   a name fit two people. When a book can't be read, the line shows.
6. A new email or a forward with exactly one recipient, in To, has no line when To shows the address: Thunderbird writes
   "Name <address>" there. The line shows when name and address together are longer than
   `SETTINGS.addedRecipients.fullyShownCharacters`, or the name holds an "@" or a character that shows nothing. Thunderbird
   lets a long recipient run out of the window, and the address is at its end.
7. Addresses the account always copies (Thunderbird's own "Cc/Bcc these email addresses") are the user's, so they are not
   counted in the field that setting of the sending account fills. In another field, or from another account, they are.
8. The line stays through later edits until the draft no longer holds that recipient in that field, or the user closes it.
   Close takes only what the bubble showed.
9. Nothing is refused, and nothing is written to disk or sent: the draft and Send work as before. What a draft names, and
   the words for it, are in `storage.session` until its window closes, because the background can sleep while a draft is open.

**The bubble is drawn in the window, not in the email.** `tmComposeRecipients` puts it below the editor. Anything put in the
email's own document is part of a draft that is saved or autosaved while it shows, and a bubble docked over the text hides
the last line of a long email.

**Consequences:**
- A saved draft opened again shows no line.
- After Thunderbird restarts, a message sent again doesn't count as the user's own words, so a line can show for someone
  they did name.
- A name that is also a common word ("Will", "May") is found when the user means the word, so no line shows for that contact.
- Someone who is in two of the user's address books counts as two contacts, so a line shows although the user typed the name.
- In a window narrower than about 450 pixels a recipient of up to 40 wide letters can still be cut off without a line.
- `tmComposeRecipients` gains `read`, `showLines` and two events, which carry only the draft's tab id.
- Sending straight from the chat is switched off here; whoever switches it on names the added recipients in that preview too.

**Alternatives rejected:** Thunderbird's own notification bar (Escape in the text closes it); a question before Send (Send is
the user's own act on a draft they can read).
