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
- **A request is small** (`embeddingRowsPerRequest`): the helper answers only once every row in it is done. During a refill
  a write, such as new mail being indexed, waits for the request under way; reads and searches have the helper's other
  thread. While emails are being indexed, new mail waits for the whole call, as for any change of what is indexed.
- **The checkpoint is stored after the start and after each batch.** Never before `rebuildEmbeddingsStart` has succeeded: it
  deletes all search data, and a resumed refill skips it.
- **A checkpoint counts only for the rows and the schema it was made for.** It carries `schemaVersion`; one of another version,
  or without one, starts the refill over, so an update's own refill still resumes.
- **A clear puts the checkpoint back to the first email, and never removes it.** `clear` (also the first step of a full
  reindex) takes the emails alone, and new ones get the same rowids. The refill's start has also emptied the chat memory's
  search data, and nothing but the checkpoint says that it is still missing: `vecDocs` counts emails.
- **Emails being indexed go in requests of the same size** (#661, `nativeFtsSearch.indexBatch`), as the helper makes their search
  data in the same request. The first scan reads `chat_ftsBatchSize` emails at a time (250, a setting) and sent them as one
  request: above 0.24 s for an email each request timed out, the helper finished it anyway, and the scan went on only after
  its 5-minute wait, about 2,500 emails an hour. The split is in the adapter, so every caller has it and a stored setting
  stays as it is. A request that fails ends the call; the ones before it are stored, and the next scan skips them.
  `wire.withFolderIds` is true only when every request of the call carried the folder ids.
- **Rows that are removed and added again go request by request** (`readdRows`): only the rows of the next request are
  removed. The helper still does a request the add-on gave up on, but the ones after it are never sent, so rows removed
  for those would stay out of the index.
- **Only some emails without search data** (tabmail-native-fts#104): indexed in a session without the model and followed by new
  mail, or left by a refill of add-on 1.12.7 or older. `docs` is above `vecDocs`, and nothing above starts a refill. The start then asks
  for those alone (`fillMissingEmbeddings`, `onlyMissing`), with a helper that has `rebuildOnlyMissingV1`; an older one would
  do every email again. It never sends the clearing start and stores no checkpoint: a stopped one leaves fewer missing. Once
  per start, also when the engine is set up twice, as an email that can never have search data is asked for each time. A gap in the
  chat memory's search data is not seen by these counts. It never marks the schema version as done: when the helper updates
  itself during a start, the version is checked before the new helper is there, and with another schema version the whole
  refill is due at the next start.
- The `rebuildEmbeddings` command resumes too. No button sends it.
- An email indexed while the refill is stopped gets its search data with it, when the model is there. A refill
  stopped in the emails does such an email again, which costs time and changes nothing.
