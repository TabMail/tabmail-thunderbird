# The refill of the search data goes on after a quit

2026-12-26 (#659).

The search data (embeddings, `messages_vec` and `memory_vec` in the helper) is filled in after the model was missing while
emails were indexed, or after a schema change. `initFtsEngine` (`fts/engine.js`) decides at each start, `rebuildEmbeddings`
(`fts/nativeEngine.js`) asks the helper batch by batch.

- **Two ways it stopped for good.** The checkpoint was stored only after ten batches, 5,000 emails, and what else
  starts a refill is a schema change or no search data at all: a quit before that left the first emails done and the rest without, at every later start.
  And one request covered 500 emails, while a request to the helper is given up after `nativeRpcTimeoutMs` (60 s): a computer
  that needs more than 0.12 s for an email never got the answer. In real Thunderbird 500 of 3,000 emails had search data, and
  stayed so.
- **A request is small** (`embeddingRebuildBatchSize`): the helper answers only once every row in it is done. A write, such as
  new mail being indexed, waits for the request under way; reads and searches have the helper's other thread.
- **The checkpoint is stored after the start and after each batch.** Never before `rebuildEmbeddingsStart` has succeeded: it
  deletes all search data, and a resumed refill skips it.
- **A checkpoint counts only for the rows and the schema it was made for.** It carries `schemaVersion`; one of another version,
  or without one, starts the refill over, so an update's own refill still resumes.
- **A clear puts the checkpoint back to the first email, and never removes it.** `clear` (also the first step of a full
  reindex) takes the emails alone, and new ones get the same rowids. The refill's start has also emptied the chat memory's
  search data, and nothing but the checkpoint says that it is still missing: `vecDocs` counts emails.
- The `rebuildEmbeddings` command resumes too. No button sends it.
- An email indexed while the refill is stopped gets its search data with it, when the model is there. A refill
  stopped in the emails does such an email again, which costs time and changes nothing.
