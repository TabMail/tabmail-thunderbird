# ADR-038: The Assistant Asks Before It Saves

**Date:** 2026-12-23
**Status:** Accepted

**Context:** Emails, calendar events and templates already waited for the user's yes on a confirmation card. Contacts,
the knowledge base, scheduled tasks and settings were saved as soon as the assistant called the tool.

**Decision:**
- These save only once the user has confirmed a card: `contacts_add`, `contacts_edit`, `kb_add`, `kb_del`, `task_add`,
  `task_edit`, `task_del`; `change_setting` when it turns ON web search, scheduled tasks or autocomplete; and
  `email_move_to_inbox` from the second email of a user turn on.
- Without a card: the first email a turn moves to the inbox, a template turned on or off, reminders, every other setting,
  and turning any setting off.
- `kb_add` of an entry that is already there asks nothing: at most, its line takes the hidden values it lacks.
- The card shows what will be saved, whole: the entry as it will be stored, with its hidden values readable; the stored line
  that a removal takes, not the assistant's words for it; each contact field before and after.
- What the card showed is what is saved. A line or contact that changed while the card was open is left alone. A contact
  keeps everything else it holds as it is (middle names, titles, which address is work or home, phone numbers).
- A contact's text is changed, and read for the card, by Thunderbird's own contact code (the `tmContact` piece), never by
  line rewriting of ours. Where that code is missing or refuses, the tool refuses and nothing is saved.
- With nobody to ask (a scheduled task, a prepared reply, no chat) the tool refuses. Stop ends the card: a later yes saves
  nothing, and a tool still looking something up at Stop opens none.
- One card for all of them (`askBeforeSaving` in `chat/modules/saveConfirm.js`, states `save_confirm_list` and
  `save_confirm_exec` in `chat/fsm/saveConfirm.js`). A new tool that saves something uses it.
- Actions the user takes in the app's own pages (the Tasks tab's Delete, the settings page) are not asked about again.

**Rationale:** A saved fact, task or setting shapes every later answer, so the user sees it first. The card and the
suggested "yes" are the ones the chat already has.

**Consequences:**
- One more step for each saved fact.
- The two states need the backend's prompts for them. A backend without them answers every reply to the card with a decline,
  so nothing is saved: the backend goes first.
- The iOS app asks for the same things (ADR-IOS-024).
- `test/saveConfirm.test.js` pins the card; each tool's test pins that nothing is saved before the yes and that the card
  shows what is saved.
