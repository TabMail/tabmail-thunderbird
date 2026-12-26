# 059 — What one AI request sends again, and when automatic requests wait

2026-12-23 (#476, #468, #552), 2026-12-25 (#646), 2026-12-26 (#653, #658).

## Rounds and tries (`sendChatCompletions`, `agent/modules/llm.js`)

- A request is a loop of rounds. Each round (`sendRound`) is one send and has its own tries (`retryWithBackoff`): a
  dropped connection in round two sends round two again, never round one, whose tools already ran.
- A round that carries finished rounds (`conversation_state`) and still cannot be sent never throws and never becomes
  null: it returns `connection_lost` with `resume_conversation_state`. After the rate limit it also carries `rate_limited` and the text the chat shows. The chat asks a null answer again from round one,
  so a null here would run the tools twice. The user's Stop and "turn off all AI" still throw as themselves.
- `requestSettings()` is read once per request (web search and the user's keys) and used by every round and try. A
  scheduled task's run reads it once for all its turns. Not in it: "turn off all AI" (topic 055), and the server's
  address, which goes with the signed-in session (switching it signs out first).

## The limits (`agent/modules/aiRequestLimits.js`, the iPhone app's `AIRequestLimits`)

Automatic = what the message queue sends, except the first try of a recompute the user asked for. Every other request
is the user's: always sent, and it shows its own error.

- **The user's key was rejected** (`byok_key_rejected`): no automatic request that runs on it is sent, until the
  provider, model or key changes, a good answer comes with that key, or a connectivity test passes. The other tier's
  requests go on (#653): a rejected Heavy key pauses the prepared replies alone, a rejected Light key the summaries and
  tags alone, and the settings page says which. In real Thunderbird either one stopped all of it before.
- **The user's key is limited by its provider, or out of credit** (`byok_rate_limited`, HTTP 200): no automatic request is
  started with it for as long as the provider asks (`retry_after_seconds`), or, when it names no time, `ownKeyFirstWaitSeconds`
  doubled each time up to `ownKeyMaxWaitSeconds`. Then one goes first (`takeKeyTurn`); the others follow at the queue's
  next try, once the provider has answered with that key. In real Thunderbird, three new emails asked 36 times in half a
  second before this, with a ten-minute wait named.
  - The wait belongs to the key, not to the request: the backend picks the tier by the prompt (`byok_tier`), so a prepared
    reply runs on the interactive key, a summary and an action on the background one. Every request carries both, so
    "any key it carries" would hold summaries for a limit on the chat key. A new automatic prompt on the interactive
    tier has to be named in `aiRequestLimits.js`.
  - Only an answer without an error ends it: the backend names no code when it got no answer from the provider itself.
    An answer to a request sent before the wait began does not end it either. The backend leaves out a wait of an hour or more.
- **What the queue holds** (`_aiHeld`), for a rejected and a limited key alike: with both tiers held, every AI item but the
  first try of a recompute the user asked for (a tag clean-up still runs). With one, an item runs once and makes what it can, then is left alone until that hold ends
  (`waitsFor`, kept with the item in the stored queue and when the email is queued again, unless its action did not wait
  and is gone since: then it starts anew). Without that, emails waiting
  for a rejected key, which can last for days, would be read again every minute and, being the oldest, fill the batch
  before new ones, and what is asked for again each time (a recompute's action) would be paid for each minute. So a reply that failed by itself waits for the background key too; a summary or an action that
  failed by itself is tried again. With Device Sync connected the items still run, because another device may have the
  answer; nothing is sent for them. An email whose reply alone is held counts as processed for the proactive check-in,
  or its new reminder would wait for the key too.
- **429:** a request waits the whole time the backend asks, `rateLimitMaxWaitSeconds` in all, then ends with a message.
  An automatic request whose first round gets a 429 ends at once and sends nothing until the time is over; it waits
  holding no worker slot. In a later round it waits in place, so its finished tools are kept.
- **An answer came but can't be read** (#658): empty without an error, or not the object the prompt asks for. In real
  Thunderbird such a summary or action was asked for 60 times an hour without an end, across restarts too, and an email with all
  three 240 times. It now ends that part of that email (`noteUnreadable`): no automatic request asks for it (`endedUnreadable`)
  until the next start, another provider, model or key for that part, AI turned on again, or the user's own request
  (opening, a recompute). Kept per email (its unique key, as the caches), prompt, and provider, model and key.
  - The email stays in the queue and is left alone while the note stands (`waitsFor`, `endedParts`), with Device Sync
    connected too: it is not read again and takes no place in the batch. Only the queue can bring the part back, since
    every scan skips an email that has its action. In real Thunderbird an email dropped with only its summary unreadable
    was not asked for again after a restart.
  - An email left alone (`waitsFor`) has no next try that would notice it is gone, so the move, delete and
    account-removed listeners take it out (`dropWaitingMessages`).
  - A recompute forgets the notes when it is queued (`forgetUnreadable`), not at its first request: a try that fails
    before that leaves the next one to the queue, which would obey the note. A recompute that ends with an unreadable
    part waits as ordinary work, so its action is not made again.
  - An error, a limit, a rejected key, a lost connection or a privacy stop is no answer and never counts as one; the
    backend names a rejected key with a code and no error, so the code is looked at too.
  - `job.unreadable` holds the parts of one job: an action asks for the summary again, and must not send a second one.
- The state is in `storage.session`: in memory only, shared by the add-on's pages, kept while the background sleeps. A
  rejected key is one entry per provider, model and key, named by a SHA-256 digest. The key itself is never in it.

**`job.held`:** `createReply` writing nothing counts as a finished reply, so a refused request alone would lose the
reply. The queue passes one `{automatic, held, ended, heldOn, unreadable}` object per job, the user's recomputes too, through the generators to
`sendChat`, which sets `held` whenever one of the limits stops a request, in a later round too; `processMessage` is then
not ok and the queue keeps the job. A 429 also sets `ended`: the job sends nothing more. A rejected or limited key
doesn't, since the job's other requests may run on the other key; a request it stops, sent or not, names its tier in
`heldOn`. A new generator the queue runs must pass `job` on.

## Tests

`test/aiRequestLimits.test.js` runs the real queue, processor, generators and request code and counts what the server is
asked; `test/aiRequestRounds.test.js` the rounds and the settings. Two requests loading the same mocked module at once
can get the real one (Vitest), which is why the first uses the real sign-in module with a stored session, and
stand-ins without a factory for the three modules that emails worked on at once load.
