# ADR-036: Chat History Always Sends the Saved Reasoning Back

**Date:** 2026-12-21
**Status:** Accepted

**Context:** The model returns its reasoning (`thinking`) with an answer. The chat stores it under the answer's turn id
(`saveThinking`), and `turnsToLLMMessages` loads it and attaches it to that answer in later requests. Whether later
requests should carry it had been left open.

**Decision:**
- Every assistant turn sent to the model carries its saved reasoning. The add-on never drops, trims or withholds it.
- The add-on changes it in one way only: private values in it are hidden before it is sent, as they are in a stored
  answer. It is stored as stored AI text, `{ text, values }` (`thinking_encoded`: each hidden value as its id, with the
  entries beside it), and sent as an encoded text. Reasoning that cannot be shown is stored and sent all the same. Only an
  id cut off at the very end of a cut-off text is left out, as in an answer.
- Any other change it needs before it reaches the model (its size, its form), the backend makes.
- Reasoning saved as a plain string by an earlier version is still sent, filtered as new text.
- A provider's signature is never stored: signed reasoning travels with it only in a turn's own conversation state,
  which goes back as it came.
- A turn left out of the context as a whole (`sendableTurn`) takes its reasoning with it.
- The iOS app follows the same rule (`ChatStore.turnsToMessages`).

**Rationale:** The model's own earlier reasoning is critical to its performance in a longer chat. The backend already
shapes the model's input for every client, so a change made there is made once and applies to all of them.

**Consequences:**
- Requests are larger by the reasoning text.
- A value whose cue stood only in an email of the earlier turn stays hidden in the reasoning of a later request, where no cue
  is beside it (`chatPrivacyTurn.test.js`).
- `persistentChatStore.test.js` ("turnsToLLMMessages includes thinking from IDB for assistant turns") pins it. A change
  that makes that test fail is a design change, not a cleanup.
