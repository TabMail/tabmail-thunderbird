# A helper reply over 1 MiB disconnects the native FTS helper

Recorded 2026-10-19. Found in the tier-1 review of the no-query `memory_search` listing.

- **The cap.** Gecko caps each message from a native app to the extension at 1 MiB
  (`MAX_READ = 1024 * 1024`, the default of the pref
  `webextensions.native-messaging.max-input-message-bytes`, in `NativeMessaging.sys.mjs`; MDN Native
  messaging: "The maximum size of a single message from the application is 1 MB"). Thunderbird 140
  to 158 do not change the pref, and the add-on does not either.
- **What an over-cap reply does.** `NativeApp._startRead` throws, and `_cleanup` disconnects the port,
  closes the helper's stdin and kills it after 3 s. In the add-on, `onDisconnect` marks the helper
  missing (the recheck alarm, the install prompt), rejects every pending RPC with "Native helper
  disconnected" (searches, index writes, reconciliation pages), and the next RPC reconnects (the update
  check, `init`, the embedding-model load) unless the 60 s reconnect cooldown refuses it first.
- **Who is exposed.** The helper sends a whole result as one message (`native_messaging::write_json`,
  no chunking). Memory rows carry their full `content` (stored at full length by design), so a memory
  reply grows with the rows asked for. native-fts ADR-NF-006 already designs its folder membership
  summary under this cap.
- **The rule.** Size every helper request that returns full rows so its reply stays well under 1 MiB.
  The no-query `memory_search` listing is fetched a few turns at a time
  (`CHAT_SETTINGS.memoryListFetchRows`, 5, independent of the 20-turn page): each request asks for
  the newest turns no newer than the last one listed (`to` = its `dateMs`, inclusive, in ms), skips
  those already listed at that millisecond by `memId`, and takes one extra turn to know whether more
  follow. Pinned by `test/memoryListingTransport.test.js` (TB-069), which runs the production
  settings against a fake helper that refuses an over-cap reply, including 300 whole sessions of
  100 KB listed six pages deep. *(Superseded 2026-10-20: the first fix fetched at most
  `memoryListMaxResults` (100) rows in one reply; a row-count bound is not a byte bound, so it was
  replaced by the paged fetch on the owner's "shouldn't we be doing pagination?")*
- **Previews (owner, 2026-10-20: "Helper previews").** A reply of 6 whole turns still passed the cap
  when they averaged ~170 KB, and a query search asked for 2000 whole rows. native-fts `memorySearch`
  now takes `previewChars` (ADR-NF-012): each result's `content` and `snippet` come back cut to that
  many characters; stored rows stay whole and `memory_read` still returns the whole exchange.
  `memory_search` asks for the 400 characters it shows (`CHAT_SETTINGS.memoryPreviewChars`), on the
  listing and on a search, through `fts/engine.js` and `nativeEngine.js`.
- **Query cap (owner, 2026-10-20: "Top 100 matches").** A search fetches its 100 best matches
  (`CHAT_SETTINGS.memorySearchMaxResults`) in one request, 5 pages of 20, in place of the email
  search's prefetch (2000). Ranked results cannot use the date cursor, so a search is not paged
  through the helper. 100 previews of 400 characters (content and snippet) stay far under 1 MiB.
- **A listing ends there too (2026-10-21, review).** The listing stops at
  `memorySearchMaxResults` turns, as a search does, so `page_index` far past the end lists at most
  100 turns (20 requests) and answers with the last page, not the whole memory one request at a
  time. Once it has ended it gives `totalPages` and `totalItems`.
- **Older helper.** A helper without `previewChars` ignores it and returns whole rows, as before;
  Thunderbird updates its helper itself on connect (no `MIN_HOST_VERSION` change). Until that update,
  a reply of very long rows can still pass the cap.
  With a helper from before the dated-search and listing fixes (native-fts ADR-NF-012 amendment,
  2026-10-21) two more effects hold until it updates: a dated query of 100 can lose in-range
  matches (that helper keeps its best 100 before dropping those outside the dates; at 2000 its
  vector search failed and it fell back to keyword-only, which kept them), and every listing request
  reads the whole memory's content (1.5 to 4 s per request at 1 GB). **Release order:** native-fts
  with that amendment ships before, or with, this Thunderbird change.
  **Superseded 2026-10-24 (release review): an older helper is refused, not trusted to update.**
  The 1.9.3 release review measured both effects on helper 0.11.8: a dated search returned 0 of 6
  matches inside the dates, and a listing of six whole sessions came back as one 1.25 MB message
  that disconnected the helper. An update can fail (no network), and helper main reported the same
  version, 0.11.8. So native-fts advertises `memoryPreviewV1` and `memoryFilterBeforeLimitV1`
  (ADR-NF-018), and `nativeMemorySearch.search` refuses a request with `previewChars` on a helper
  without the first, and a dated search with a query on one without the second, decided against the
  connection that would receive it (`nativeRPC` parameter factory). Nothing is sent; the caller gets
  `{ error: MEMORY_SEARCH_NEEDS_HELPER_UPDATE }`, which names Check for Updates. Every caller sends
  `previewChars`, so on an older helper the chat's memory tools and Chat History search say to update
  rather than search. Pinned by `test/memorySizeLimit.test.js` (refusal, nothing sent, the
  receiving helper decides) and `test/chatHistoryNativeCap.test.js` (the page shows the error).
- **Pinned** by `test/memoryListingTransport.test.js` (production settings; the fake cuts to
  `previewChars` and refuses an over-cap reply; listings up to 200 sessions of 200 KB, searches of
  3000 matching 1 KB exchanges and 200 matching 200 KB sessions; against an older helper that
  returns whole rows, listings of 3000 exchanges of 1 KB and 300 sessions of 100 KB and a search of
  3000 matching 1 KB exchanges), `test/chatTools.test.js` (the request shape, the listing ending at
  `memorySearchMaxResults`), `test/nativeOptimizeContract.test.js` (the background command) and
  `test/memorySizeLimit.test.js` (the native wire).
- **Chat History tab (2026-10-21, issue #147).** Its search and its "delete old" listing asked for
  whole rows too (`limit: 200` and `q: ""` `limit: 500`); "delete old" also saw only the newest 500
  entries, so nothing past them was ever deleted. Both now ask for previews. #152 first kept the
  search showing each entry whole (1-character previews, then each shown entry read by `memoryRead`
  at its millisecond, `toleranceMs: 0`, picked by `memId`, with a `pageToken` for late page reads);
  the owner then chose Voice's preview display (2026-10-21), so the search shows 400 characters
  (`SETTINGS.memoryManagement.chatHistorySearchPreviewChars`; code points, as the helper counts)
  laid out as Voice shows an entry: what was asked (`[USER]: …`, 2 lines, `.history-search-result-request`)
  then what the agent did (`[AGENT]: …`, 3 lines, de-emphasized, `.history-search-result-reply`),
  labels removed, search words highlighted in both; a greeting or nudge (`[AGENT]: …` alone) is all
  reply, a row written before v1.2.9 (reply labelled `[ASSISTANT]`) splits the same way, a preview cut
  before the reply is all request with a note in the reply's place ("The rest is not shown: the request
  is too long to preview.", worded to hold for a long request never answered too; owner 2026-10-21: a
  request of more than about 380 characters leaves the reply no room, accepted; the ellipsis goes on the
  last part shown after the split, so a cut just past the reply label gets the note, not a lone "…"), and a multi-turn session row shows its later turns' labels in the
  reply, as Voice does (fixtures built from `indexChatTurn` output and a session row as the memory migration stores it; `exchangeOf`, `-webkit-line-clamp`; the clamped
  parts carry no padding, as Gecko paints the next line in a clamped box's padding). It asks the helper for one character more,
  so an entry that goes on (ellipsis) is told from one of exactly 400; the page cuts too, since an
  older helper answers whole entries. Paging is
  synchronous; a search that finishes after a later search or a reload does not render
  (`searchToken`), and a page change while the search request is pending pages the results shown.
  The full exchange is no longer readable on the tab, and highlighting reaches only the preview.
  "Delete old" asks for 1-character previews (`chatHistoryDeletePreviewChars`) and lists only the
  entries older than the cutoff (`to` = cutoff - 1 ms), `chatHistoryDeleteFetchRows` (500) a
  request, and removes each page as it comes; each request starts at the last date listed and skips
  the ids already listed there, so it ends even if a removal removes nothing. Pinned by
  `test/chatHistoryNativeCap.test.js` (TB-193).
- **Chat History lists and removes (2026-11-06, issues #153 and #154).** The tab opens on memory's
  newest entries, as Voice's Settings > Memory does: the same request as a search with `q: ""`
  (`fetchMemoryEntries`: `memorySearchMaxResults` 100, `ignoreDate`, the same 401-character
  previews), so it stays under the cap the way the search does; Voice lists 200, this tab keeps the
  one number it uses everywhere. Clearing the search box (spaces count as cleared) goes back to the
  list without Enter. Each entry has a Remove button: `memoryRemoveBatch` with its one `memId`, no
  confirmation (as Voice), only the memory entry removed (the chat's own turns are untouched).
  **One line, in the order asked (2026-11-07 rebuild).** Listings, searches and removals run one at
  a time through `inLine`, a promise chain: each starts once the one before it has finished, however
  it finished (a `.catch` on the chain logs an unexpected throw and says it in the status line, so
  the line always moves on). None puts another in line, and the wait is bounded: each request ends
  within its one deadline (`nativeEngine.js` `nativeRPC`, `nativeRpcTimeoutMs`, 60 s), which covers
  the wait for a helper that is still starting and the helper's answer together (issue #244, every
  helper request, not only this tab's); a request whose deadline ends while it waits is never sent.
  So a later request
  always reads memory after an earlier one's change, and the list ends on the last one asked; there
  is no superseded answer to filter or drop. A listing's reads (stats, turns, the size limit, the
  entries) all run inside its own turn. A failed read of the stats or of the turns shows its numbers
  as unavailable, with the entries still listed (#241); a failed read of the size limit or of the entries is the
  listing's answer.
  `showAnswer({query, entries, error})` is the only place the list's contents and what it says are
  set: a listing's or search's answer replaces the entries, page 1, the mode and the query; a failed
  listing says why in the list's place ("Couldn't list past conversations: …", nothing it replaced
  shown again on a later render); a failed search leaves what is shown and says why in the status
  line (the tab opens on a listing and a search waits behind it, so something is always shown); a
  reply that is anything but a list is a failure (no listener answers while the background starts
  or reloads), decided once in `fetchMemoryEntries`, the one request both the listing and a search
  send, so neither shows it as none kept or no matches (#225); "No
  conversations kept yet." or `No results found for "<query>".` comes only from an answer that had
  none (`answeredNone`); removing every entry shown says "Removed every conversation shown.", for a
  listing and a search alike, and does not list again (memory can hold more than the 100 shown;
  Refresh, a search or the History tab asks again). The search box is emptied when a listing is
  asked for, not when it answers, so words typed while it waits stay. A removal's button is
  disabled and reads "Removing…" from the press until its whole turn ends, the stats read after it
  included, also when that turn throws (the `removing` set, cleared in a `finally`, kept across
  re-renders and page changes; a second press sends nothing). Only the helper's `{ ok: true }`
  confirms it: an error, a throw, or no reply at all (no listener answers while the background starts
  or reloads) is a failure, said in the status line, and the entry and its button stay. The page's
  other memory writes read their reply by the same rule, decided once in `memoryWriteFailure`
  (#248): Delete Old stops at an unconfirmed removal without counting it, Clear All says it failed and why,
  and a size-limit trim says applying it failed (the limit stays saved; an `unsupported` answer
  from a helper without the trim is read first). Clear All, confirmed or not, never removes the
  one-time migrations' flags (`memory_fts_migration_v1_done`, `memory_fts_migrated_sessions`,
  `chat_turns_migration_v1`, `chat_turns_migration_v2`, `chat_refs_migration_v1`): it used to
  remove them after any reply without an error (no reply included), so the next chat-window open ran the chat store's v2
  migration again, whose memoryClear removed every conversation kept since the Clear All. With
  memory and the legacy queue already empty, the migrations have nothing left to do. A confirmed
  removal takes the entry out of what is shown at once (page kept, clamped by render), then the stats
  are read again; a stats read that fails after it is said too, and the usage shows unavailable, as
  on load. (The candidate before the rebuild let requests overlap and ordered their answers with a
  token, a filter of removals confirmed since each request, and an answered-yet flag; review kept
  finding states those missed, among them a failed size-limit read bringing back the
  entries a listing replaced. It was rebuilt from main on the line above rather than patched. An
  even earlier candidate listed again automatically after removals; that emptied the search box
  under the user's typing and was deleted.)
  Pinned by `test/chatHistoryNativeCap.test.js` and `test/chatHistoryListState.test.js`; the History
  tab, its Refresh button, and a blank Search or Enter list through the real `prompts.js` in
  `test/chatHistoryPageCallers.test.js` and the page tests.
  Residual: one entry over 1 MiB on its own still passes the cap when `memory_read` reads it whole: **owner-accepted 2026-10-21** ("requires a single
  turn being over 1MB which is very unlikely"; revisit if it happens). An older helper is refused
  (see the 2026-10-24 entry above): the tab's listing and search say to update the search helper.
- **The chat's `memory_read` (2026-10-21, issue #151).** It asked the helper's `memoryRead` for
  every entry within ±`tolerance_minutes` (10 by default), and the helper answered up to 50 of them
  whole, oldest first, so a few long sessions near the timestamp passed the cap with none over 1 MiB.
  It now lists the window newest first with the shortest preview
  (`CHAT_SETTINGS.memoryReadListRows` 20 a request, `memoryReadListPreviewChars` 1; the date-cursor
  and `memId` dedupe of the other listings), stops once `max_turns` entries at or before the
  timestamp are listed (every later one is listed by then, and no centered slice reaches further
  back), takes the `max_turns` centered on the nearest entry (at most `memoryReadMaxTurns`, 50, the
  old read's own cap), and reads each whole by `memoryRead` at its millisecond (`toleranceMs` 0,
  one request per millisecond, picked by `memId`; one removed since the listing is left out). A
  dense window now centers on the timestamp too: the old read answered only the window's oldest 50.
  A `max_turns` that is not a number gets 20 (it used to lift every bound). Each read at one
  millisecond needs the helper to choose rows from `memory_meta` first: the shipped
  `memory_read_by_timestamp` joined from `memory_fts` and so scanned the whole memory per read
  (about 0.13 s at 1 GB, 20 reads 2.6 s), fixed by the native-fts change that picks the
  read's rows from `memory_meta` first (native-fts #34, ADR-NF-012 item 3);
  that helper release goes before, or with, this change. Pinned by `test/memoryReadNativeCap.test.js`
  (TB-194). Residuals: one entry over 1 MiB, or many
  long ones written at one millisecond, still pass the cap when read whole (the helper reads by
  date, not id; the second **owner-accepted 2026-10-22** as a known limitation, issue #157); an older helper ignores `previewChars` and lists whole entries, 20 a request (it
  read up to 50 before).
- **Not on other clients.** Voice reads the helper's replies over its own pipe with no such cap, and
  iOS reads its own database.
