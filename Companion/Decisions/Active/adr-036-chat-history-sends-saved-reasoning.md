# ADR-036: Chat History Always Sends the Saved Reasoning Back

**Date:** 2026-12-21
**Status:** Accepted

**Context:** The model returns its reasoning (`thinking`) with an answer. The chat stores it under the answer's turn id
(`saveThinking`), and `turnsToLLMMessages` loads it and attaches it to that answer in later requests. Whether later
requests should carry it had been left open.

**Decision:**
- Every assistant turn sent to the model carries its saved reasoning. The add-on never drops, trims or withholds it.
- If the reasoning needs any change before it reaches the model (its size, its form, its content), the backend makes
  it.
- A turn left out of the context as a whole (`sendableTurn`) takes its reasoning with it.
- The iOS app follows the same rule (`ChatStore.turnsToMessages`).

**Rationale:** The model's own earlier reasoning is critical to its performance in a longer chat. The backend already
shapes the model's input for every client, so a change made there is made once and applies to all of them.

**Consequences:**
- Requests are larger by the reasoning text.
- `persistentChatStore.test.js` ("turnsToLLMMessages includes thinking from IDB for assistant turns") pins it. A change
  that makes that test fail is a design change, not a cleanup.
