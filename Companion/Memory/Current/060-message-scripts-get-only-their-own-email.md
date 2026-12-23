# What is made for one email reaches only that email (2026-12-23, #599)

A tab keeps its id from one email to the next, and a summary or a thread can take seconds to make. What was sent to the
tab by id alone could therefore show above the next email.

`agent/modules/displayedMessage.js::sendToDisplayedMessage(tabId, messageId, payload)` asks Thunderbird what the tab
shows right before it sends, and sends nothing when this message is not in it. `summary.js` (loading text,
summary, notices; each retry asks again) and `threadConversation.js` (earlier emails of the thread) send through it.

- `messageDisplay.getDisplayedMessages` waits while a message is still loading. In the main window it then names the
  selected rows: with the arrow keys the page follows them a quarter of a second later, so a summary landing in that
  time can show above the other email until its page changes.
- The list can hold more than this message while it stays on screen: a reply that arrives makes its row a collapsed
  thread. So the check is "is it in the list", not "is it the only one". With several selected no email is shown.
- `getDisplayedMessage` (one message) exists only for Manifest V2 add-ons.
- `tm-gate-summary-disabled` is sent by tab alone: it only opens the display gate and shows nothing.
- A summary that is being made when the user leaves the email is still stored, and shows at once when they come back.
