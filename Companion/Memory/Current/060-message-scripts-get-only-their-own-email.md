# What is made for one email reaches only that email (2026-12-23, #599)

A tab keeps its id from one email to the next, and a summary or a thread can take seconds to make. What was sent to the
tab by id alone could therefore show above the next email.

`agent/modules/displayedMessage.js::sendToDisplayedMessage(tabId, messageId, payload)` asks Thunderbird what the tab
shows right before it sends, and sends nothing when that is not exactly this one message. `summary.js` (loading text,
summary, notices; each retry asks again) and `threadConversation.js` (earlier emails of the thread) send through it.

- `messageDisplay.getDisplayedMessages` waits while a message is still loading, then names the one that is shown.
- `getDisplayedMessage` (one message) exists only for Manifest V2 add-ons.
- `tm-gate-summary-disabled` is sent by tab alone: it only opens the display gate and shows nothing.
- The summary of an email the user left is still made and stored, and shows at once when they come back.
