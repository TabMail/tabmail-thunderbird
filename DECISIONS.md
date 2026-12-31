# TabMail Thunderbird Add-on - Architectural Decisions

> **Check this file before proposing alternatives.** For cross-cutting decisions, see `../DECISIONS.md`.

---

## ADR-002: Manifest V3 Only

**Context:** Thunderbird supports MV2 and MV3. MV2 is being deprecated.

**Decision:** MV3 exclusively. No MV2 fallbacks.

**Rationale:** Future-proof, better security model, aligns with browser extension ecosystem direction.

**Consequences:**
- Cannot use MV2-only APIs
- Service worker patterns required (no persistent background pages)
- More restrictive messaging patterns

---

## ADR-006: Palette System for All Colors

**Context:** UI must support dark and light themes consistently.

**Decision:** All colors come from `theme/palette/palette.data.json`. No hardcoded colors. No fallback colors.

**Rationale:** Single source of truth. Theming issues become immediately visible instead of silently degraded.

**Consequences:**
- Must update palette file to add any new color
- Broken themes fail visibly (intentional)
- Consistent look across all components

---

## ADR-007: No Async runtime.onMessage Handlers

**Context:** WebExtension `runtime.onMessage` supports async handlers in browsers, but Thunderbird's implementation differs.

**Decision:** Never use async handlers for `runtime.onMessage` in the Thunderbird add-on.

**Rationale:** Async handlers break other message listeners in Thunderbird, causing dropped messages and race conditions.

**Consequences:**
- Must use synchronous return patterns or explicit `sendResponse` callbacks
- More verbose message handler code
- Reliable message delivery

---

## ADR-008: No Inline Code Strings

**Context:** Code could be embedded as strings or kept in separate files.

**Decision:** Always use separate `.js` files. Never inline code as strings.

**Rationale:** Proper syntax highlighting, linting, formatting, version control diffs, and editor support.

**Consequences:**
- More files (trivial downside)
- Better developer experience across the board

---

## ADR-013: Tools That Accept Timestamps Must Be Timezone-Aware

- **[Full ADR](Companion/Decisions/Active/adr-013-timezone-aware-timestamp-tools.md)** — naive ISO 8601 stays the LLM ↔ tool wire format (`new Date()` parsing of naive strings is inconsistent across engines); every timestamp-taking tool resolves `Intl.DateTimeFormat().resolvedOptions().timeZone`, SHOULD accept an optional IANA `timezone` param, and MUST return the `timezone` used. Reference impls: `calendar_search.js`, `proactive_schedule_alarm.js`. Amendment 2026-11-13 (#387): a time in the hour the clocks repeat is printed with its UTC offset, `... (UTC-4)`, and the calendar edit and delete tools take it back as that one moment (`chat/modules/repeatedHour.js`; bridge twins `shownIso`/`parseShownIso`).

---

## ADR-015: Deterministic Proactive Reachout (Replace Headless LLM)

- **[Full ADR](Companion/Decisions/Active/adr-015-deterministic-proactive-reachout.md)** — replaces the headless-LLM check-in with two deterministic JS triggers (new reminder within N days; `browser.alarms` X minutes before due) + template messages + `reached_out` per-reminder/per-trigger dedup. Dedicated `reminder_add`/`reminder_del`; `change_setting` replaces `proactive_toggle_checkin`; old tools removed at v1.1.0; settings under `notifications.*`.

---

## ADR-016: iOS Is Canonical for Tag-Teach and KB-Refinement Flows

- **[Full ADR](Companion/Decisions/Active/adr-016-ios-canonical-tag-teach-kb-refinement.md)** — the ONE deliberate exception to "TB is the reference implementation" (ADR-IOS-008), for these two flows only. Three TB alignments: a post-`sendChat` re-read guard in `autoUpdateUserPrompt.js` (device sync / config-page edits bypass the per-flow semaphore); `periodicKbUpdate()` moved from per-assistant-turn to `_insertSessionBreak()`; `_kbUpdateImpl()` direct-replace → `mergeFlatField(base, local, remote)`. Amended by #531: `kbUpdate` and the window-close message deleted, `periodicKbUpdate(turns, meta)` on the turns before the break and the window's own metadata, a failed request keeps the cursor.

---

## ADR-014: Header Chip Is a Passive Painter; Click Targets the Chip's Own Message

- **[Full ADR](Companion/Decisions/Active/adr-014-header-chip-passive-painter.md)** — sibling experiment `tmMessageHeaderChip`, never writes action state; the chip carries its own `data-tm-we-msg-id` and clicks call `performTaggedAction({id: weMsgId})` directly, **bypassing** selection-based `triggerTagActionKey` (selection drifts between paint and click; standalone `messageWindow.xhtml` has no `mailTabs` selection). `await _writeActionToHdr` BEFORE the refresh or the painter reads the OLD mork prop (parent-process IPC).

---

## ADR-015: Multi-Message-View Chip Is a Sibling Experiment, Not Bundled into ADR-014

- **[Full ADR](Companion/Decisions/Active/adr-015b-multi-message-view-chip.md)** — sibling `tmMultiMessageChip` with its own `tm-multi-action-chip` marker class; per-row hdr via `gMessageSummary._msgNodes` reverse-map + `<li>.dataset.messageId`. The transient-doc lifecycle CANNOT be solved by attaching only in `attachToWindow` — `_attachAndPaintDoc` called from `_repaintAll` too is the load-bearing fix. `_refreshHeaderChip` renamed `_refreshChips`, fans out via `Promise.all`.

---

## ADR-016: Reconcile Window Bounded by Persistent Watermark, Not FTS-Newest Date

- **[Full ADR](Companion/Decisions/Active/adr-016b-reconcile-window-persistent-watermark.md)** — **SUPERSEDED 2026-10-05 (watermark/cursor helpers deleted; ADR-022 proofs).** FTS-newest is a *forward-looking* freshness signal being used as a *backward-looking* verification watermark, so the window collapsed to ~1 day however long TB was offline. `fts_reconcile_watermark = {version, fromMs, completedAtMs}` means "at `completedAtMs`, FTS was verified consistent with IMAP for all messages dated ≥ `fromMs`". **No sanity floor** (any cap silently leaves older drops uncorrected); heartbeat advances `completedAtMs` only and refuses to MINT a watermark.

---

## ADR-017: FTS Stale-Entry Removal Requires Verify-Then-Remove; Startup Maintenance Tick Deferred Behind Sync Quiet Period

- **[Full ADR](Companion/Decisions/Active/adr-017-fts-verify-then-remove-and-deferred-startup-tick.md)** — a single empty folder-scoped `messages.query` is indistinguishable from a mid-sync snapshot, so it only nominates a CANDIDATE; `recheckMessageInFolder` (folder-scoped by WebExtension folder id when the path and id are known, 2026-10-05) re-checks with a fresh GLOBAL `messages.query({headerMessageId})` — found → keep, succeeded-but-absent → remove, **threw → keep (never remove on uncertainty)**. `_scheduleStartupTickWhenQuiet` polls to 60 s sync-quiet + reconcile-not-pending, 10-min cap. Enumerates exactly which failures block the watermark advance vs which are per-entry carve-outs (`error_skipped`, `recheck_error`). 2026-10-03: `recheckMessageInFolder` finalises its `MessageList` on every exit (abortList + drain to the terminal page; the `"present"` path used to leave the global query running). 2026-10-03 (PR 2b): `_tryFallbackDeletion` deleted — a scoped miss on a removal event consumes the event and keeps same-Message-ID siblings; stale siblings are left to reconciliation (the folder's rolling walk in exact mode). 2026-10-04 (PR 3b): decision 2 retired — `_scheduleStartupTickWhenQuiet`, `isReconcilePending`, `getLastSyncEventMs`, `_reconcileCleanupStaleEntries` and the dead maintenance alarm chain deleted (no production caller).

---

## ADR-018: Body Extraction for FTS/Snippets Is HTML-First with an HTML-Document Guard on the text/plain Fallback

- **[Full ADR](Companion/Decisions/Active/adr-018-body-extraction-html-first.md)** — a `multipart/alternative` whose text/plain part held the full HTML document rendered raw `<!DOCTYPE html>` in card snippets and polluted native FTS. `extractPlainText()` now prefers `text/html` → `stripHtml()`, with the text/plain fallback guarded by a **document-start-only** marker test (a generic "looks like HTML" heuristic corrupts legitimate plain text containing `<`). `snippet_v3:` → `snippet_v4:` is the designed invalidation mechanism.

---

## ADR-LICENSE: Relicensed to MPL 2.0 (PolyForm Noncommercial → MPL 2.0)

- **[Full ADR](Companion/Decisions/Active/adr-license-mpl-2.0-relicense.md)** — relicensed in place (no history rewrite), per-file MPL headers, shipped as **v1.6.0**; `tabmail-native-fts` relicensed in lockstep (0.9.0) and iOS at the same time. The hosted backend, prompt content and signing identities stay proprietary; "TabMail" name and logo remain trademarks (forks must rebrand); contributions require DCO `git commit -s`.

---

## ADR-019: Popup Billing/Usage Nudge — Tier-Branched, Driven by Cached `/whoami` (TB port of ADR-IOS-044)

- **[Full ADR](Companion/Decisions/Active/adr-019-popup-billing-usage-nudge.md)** — pure `decideBillingBanner({planTier, queueMode, quotaPercentage, hasOwnApiKeys})` in a leaf module, a direct port of iOS `UsageThrottleStore.banner`: Basic+throttled → `"upgrade"`, BYOK+no-key → `"byok"`, **Pro / unknown / no-subscription → null**. NO new network call (reuses the popup's `/whoami`); `"billing"` warning key relayed through `storage.local.tabmailBillingBanner` like `consent`/`server`.

---

## ADR-020: Add-Side Reconcile Keyed on Per-Folder msgKey/UID Cursors, Not Date Windows

- **[Full ADR](Companion/Decisions/Active/adr-020-add-side-reconcile-per-folder-cursors.md)** — **SUPERSEDED 2026-10-05 (watermark/cursor helpers deleted; ADR-022 proofs).** local arrival order and the Date header are decorrelated, so **no date-keyed window of any width expresses "new to our local msgDB since we last looked"** (ADR-IOS-042 doctrine applied to TB). Phase 1b `_runCursorScan` + `fts_folder_cursors` (`accountId:folderPath` → `{uidValidity, highestKeySeen}`); advance only on full per-folder success; first run seeds without enumeration; UIDVALIDITY reset → capped full scan; non-IMAP accounts excluded. Widening the window and buffering events in the experiment were both rejected, with reasons.

---

## ADR-021: Remove-Side Reconcile via Evidence-Triggered Per-Folder Count Invariant (No Date Windows, No Periodic Jobs)

- **[Full ADR](Companion/Decisions/Active/adr-021-remove-side-reconcile-count-invariant.md)** — historical count-invariant design; **superseded by ADR-022** because cached counts and equal-cardinality swaps cannot prove set equality.

## ADR-022: Cooperative UID/FTS Membership Reconciliation Replaces Count Inference and Automatic Scans

- **[Full ADR](Companion/Decisions/Active/adr-022-startup-uid-fts-membership-fingerprints.md)** — bounded lazy pages feed UTF-8-byte/SQLite-`BINARY` digests; unchanged verified IMAP folders first use UID-only membership plus a fresh native proof, while changed/unknown/non-IMAP folders take the full exact projection. Memo v3 distinguishes before-first from valid key 0 and binds cursors/backoff to exact local+native proof and earned epochs. A writer-preferred coordinator covers manual cleanup and coalesces exclusive mutation attempts into one post-release invalidation of ephemeral reconciliation evidence, which marks reconciliation pending in memory and wakes normal work directly (the private marker retry is deleted, 2026-10-03). Data-sized fingerprints/storage stay outside short fences, and terminal-page/digest boundaries preempt. Fresh canonical inventory prunes removed identities; ⛔ 2026-09-11: empty/partial inventories remove NOTHING for accounts absent from them (cold-start wipe, hotfix 1.7.7); legacy colon-overlap ambiguity fails closed for helpers without ADR-024 capability. One phase-tagged active-folder proof prevents repeated large-folder scans without arbitrary cache cutoffs; drain rejection/abandonment releases it across bounded folder fairness while retaining durable queue work. Strict storage serialization, a volatile per-generation pending flag (the durable `fts_reconcile_pending` marker is removed once at init), ≥50%-idle scheduling, aggregate-only stored telemetry, and a shared `IMAPDeleted|Expunged` proof predicate preserve huge-profile noninterference; bodies remain queue→drain→`SafeGetFull`, native helper ≥0.11.0. Exact-mode terminal verification can reuse the initial native digest only under an unchanged membership epoch and the one-page slice budget. 2026-10-02: native-support evidence is per connection generation (only `Unknown (reader) method` latches; transient probe failures back off and retry); native reconnect and `folders.*`/`accounts.*` topology events wake idle reconciliation and re-verify every folder (a path swap leaves the inventory unchanged). 2026-10-03: legacy orphan basis is one-shot (chunked `countMsgIdRange` partition identity under one mutex-checked epoch, `orphanBasisFoldersPerSlice`; no restart livelock), walk fenced on the inventory epoch with the terminal fingerprint safeguard kept, stored `orphanSweep` cursor deleted, overlap still refuses orphan work; a pressure pause retries the basis count; read-only verified passes write zero storage (volatile round-robin cursor, no unchanged checkpoint rewrite, no unchanged outcome snapshot). 2026-10-03 (PR 2b): NO zero-enumeration certification — a fast gate (token + UIDVALIDITY + HIGHESTMODSEQ + count + range sample) was built and DELETED (owner): Thunderbird stores HIGHESTMODSEQ at SELECT before applying headers, `highWaterKey` moves only on a new maximum, CONDSTORE stays off (Bugzilla 1123094/1124569 ghost headers with polling); every startup walks every exact-mode folder (UID-only tier when msgDB `incarnationToken` (`ensureIncarnationToken`) + UIDVALIDITY match at the opening and closing reads, else full projection; native digest before the one UID scan); walk obligations = `_folderReconDirty` Map<folderKey, markSerial> (discharged only by an attempt started after the mark; known folders only; producers: abandonment, drain failure, topology/exclusive invalidation, unqueued message events, reconnect, rolling tick); reconnect marks every folder at the capable transition; rolling re-walk `walkPeriodMs` 24 h / tick `reverifyIntervalMs` 20 min, every due COMPLETED folder admitted (no cap), bound period + tick + pass + pressure, zero storage; owner-blessed residual = unsignalled in-session msgDB changes and timed-out native writes until the next rolling walk/reconnect/startup; message events detected by serial (incl. the per-folder stale direction); quiet veto only for non-capable helpers; outcome snapshot only on change. 2026-10-03 (PR 3): FOLDER-SCOPED change evidence — native ledger by membership folderId (registered real folders only; `{ msgIds, folderIds }` descriptors), local ledger by folderKey (incl. the per-folder stale direction), unconverted events = wildcard; global signals only for global consumers (pending clear, legacy orphan); closes O3. 2026-10-04: state-pass rows are voided only by their candidate folders' events; assignments re-checked at commit, before removals; removals withheld by events in any folder prefixing the key (listed or not). 2026-10-04: queued intention CAS — every drain writer acting on a captured queue entry (resolve failure, retry reset, successful dequeue, abandonment) is compare-and-set on the captured entry object (every admission stores a new entry; retry metadata is updated in place), so a newer intention — even a same-type one in the same millisecond — is never overwritten or dequeued by an older capture. 2026-10-04: the drain-quiet gate defers only the folder a pending entry names; the raw key prefix decides only for an entry with no folder. 2026-10-04 (PR 3b): no pending flag — session completion is the orphan tail's quiet predicate `_folderReconQuietSince`; `clearPendingUpdates` deleted; pending-queue persistence deleted (`fts_pending_updates` removed at init; restart repair is the startup walk (where folder reconciliation runs; otherwise lost until manual repair); owner); cleanup no longer gates exact folder work.

## ADR-023: Native FTS Signing-Key Cutover Uses One Bridge Release, Then Revokes the Previous Key

- **[Full ADR](Companion/Decisions/Active/adr-023-native-fts-routine-signing-key-cutover.md)** — 2026-11-06: Windows self-update cutoff `NATIVE_FTS_WINDOWS_MIN_SELF_UPDATING_VERSION` (0.12.3, the native-fts #65 release) makes an older Windows helper `unsupported` on the same reinstall path, no new UI; the support check fails closed when hello or the platform lookup fails. v0.11.1 is the old-signed bridge that trusts both public keys; after the bridge and reinstall UI were verified, the pending signer was promoted on 2026-08-13. v0.11.2 removes the previous public key and trusts only the promoted signer. Thunderbird 1.7.2+ marks pre-0.11.1 helpers `unsupported`, stops FTS, and offers a live-detected reinstall that preserves the existing index.

## ADR-024: Opaque Native Folder Membership Resolves Legacy Composite-Key Ambiguity

- **[Full ADR](Companion/Decisions/Active/adr-024-opaque-native-folder-membership.md)** — 2026-11-15 (#276): completion means no RETRYABLE unresolved row; a two-live-owner collision row is a terminal `collision` verdict (kept ownerless, reclassified by a later pass; its two folders' session completion stays held, accepted); an account-less `::id` row is a ghost (removed; the proper row stays or is re-added); `passUnresolved` counts only query errors and refused rows. 2026-11-15: removed account's rows purged on `accounts.onDeleted` (durable `fts_removed_account_purges`, key range under the exclusive lease, verified; stale index batches refused at `indexBatch` for removed accounts; not covered: removals never reported by `onDeleted`; `fts/removedAccountPurge.js`). 2026-11-06: update reconnect armed only on the `updateRequest` success response (a disconnect during a failed update is ordinary, under the cooldown); automatic `updateRequest` at most once per target version per session, recorded in `storage.session` (survives the idle event-page unload, cleared at quit); manual check always sends. 2026-11-07 (REVERTED 2026-11-09, #262: re-ask and wait cap removed, a lost swap race updates at the next start; key back to `ftsNativeUpdateRequestedVersions`): the one exception, an update whose last request answered success but which the reconnected helper still needs (Windows swap lost to the reconnect, native-fts #73), is asked again up to `UPDATE_REASKS_AFTER_SUCCESS` (2) times by the helper the update reconnect starts, each no sooner than `UPDATE_REASK_AFTER_SUCCESS_MS` (6 s) after the success it repeats (the Windows apply copy retries 5.5 s from one fixed temp path), then left for the next start; record `ftsNativeUpdateRequests` `{version: {requests, lastSucceeded, succeededAtMs}}`; a failed answer stops it. generation-bound Phase-A `hello`/update/`init` and post-init operational gates make capable writes connection-atomic; bootstrap ownership is revalidated across delayed update fetches so a stale generation cannot init, disconnect, or poison its replacement. Successful `updateRequest` is the intentional-exit commit point: the old host never initializes or publishes availability, and its disconnect reconnects the new generation regardless of banner timing; failure/no-update remains generation-checked. Owned async failure closes only its captured port, while coalesced exact-promise cleanup keeps synchronous connection failure retryable without clearing a newer generation. Native `folderId` carries an app-owned `tm-folder:v1:` exact escaped `[accountId,folderPath]` identity beside unchanged raw `msgId`, never a Thunderbird session ID. Bounded metadata slices plus a stable global state pass earn session-local exact equality, one native page per scheduler slice with O(1) volatile hash/cursor state. Stale owners are fenced orphans ONLY when their account is present in the fresh inventory — `accounts.list(true)` returns what is LOADED, and a cold partial inventory wiped ~58k rows on 2026-09-10 (hotfix 1.7.7, `unloadedAccountRowsKept`); conflicts/null/unresolved/storage uncertainty fail closed. Batched actual-live folder evidence preserves IPv6/Unicode/NFC-NFD tails, drains/deduplicates pagination, applies all rows in one matched folder, and rejects two-folder ambiguity. Old helpers retain ADR-022 fallback; no native session cache, body fetch, global reindex, v2 codec, or total-work cap. A stale removal invalidates the page digest and may restart earlier native pages on the next slice. 2026-10-02: the state pass and cutover are VOLATILE (no per-page `fts_folder_recon_memo` writes — the ~1.25 GiB storage churn) and connection-bound; the drift-tolerant pass certifies owner property P under live mail, with stale-owner removal fenced on the pre-inventory epoch, cutover bound to a topology serial, and exact/legacy mode captured once per operation. 2026-10-03: total NULL-owner classifier (assign/ghost/unloaded/unresolved; scoped positive conclusive, global recheck only on scoped negative, per-row budget, interrupted terminal page ≠ complete) removes ghosts; unloaded-account rows kept and counted, marker held, `inventory_retry` re-inventories a late account within ≤ 6 h; orphan completion ≡ complete ∧ bound (no epoch clause, ends the `orphan_continue` loop); stale extra row after a late commit accepted until restart (#111); ghost/stale-owner removal is withheld if any message event arrived since classification, and the drain's already-indexed check runs under the membership mutex, so a removal and a re-add never cross. 2026-10-03 (PR 2b): that withholding is the slice's message-event-serial assertion (never a timestamp: events can share a millisecond; private event-serial guard deleted; an event before the removal fence = same-page retry, an event during its mutex wait = in-fence assertion throws before the removal, error-delay retry); exact-mode UID tier requires the msgDB incarnation token; the per-folder stale direction binds its absence verdicts to the same serial (a delivered re-add writes nothing native); scoped assignment queries release open lists. 2026-10-03 (PR 3): assignment fence scoped to its folder; stale-owner fence scoped to the folders whose key range holds a stale key. 2026-10-04: eager metadata scan deleted — the membership-state pass is the only migration stage and cutover proof, assigning ownerless rows per row; the durable `folderMembershipMigration` record is dropped on the next memo write; an unreadable new folder, many failing folders or a busy folder no longer block every folder. 2026-10-04: pressure during classification cuts the state page (classified prefix committed, cursor advanced, then yield) instead of discarding it. 2026-10-04: owner-known writes (an index the helper received with folderIds, an assignment) are attributed to their owners alone — a prefix-named folder's mail no longer restarts its parent's proofs; legacy-shape indexes and key-only removals are still attributed by key. 2026-10-04: the ownerless-row scoped check is the candidate folder's msgDB Message-ID index probe (`probeMessageIds`, hashed; missing/error/uncertain → global recheck), never a folder-scoped `messages.query` (Thunderbird walks the whole folder per query — an O(M²) migration); the page commit checks only the lease, so pressure during it keeps the page and yields after the cursor advances. 2026-10-04 (PR 3b): exact folder work is capability-only; `_folderMembershipCleanupProven` gates only orphan/session completion; alternating pass/folder turns; unresolved replay after `membershipUnresolvedRetryMs`; affected-folder handoff revokes retry authorization before removal and walk-marks before dispatch; KEY-scoped state-pass evidence (native `_membershipTouchedKeys`/`ftsMembershipKeysUnchangedSince`, engine `scope.keys`, local `_folderReconLocalTouchedKeys` at MFN ingress and admission, fence `{keys}`): an own-key change refuses only that row (`membershipStateRowsRefused`), the page continues. 2026-10-05: one native `folderMembershipSummary` per pass (`folderMembershipSummaryV1`) publishes cleanup when no ownerless row and no loaded account's stray row exist; otherwise the walk; shared `_publishFolderMembershipCleanup`.

## ADR-025: The Native FTS Helper Is Told This Profile's Data Directory, Never Left to Guess

- **[Full ADR](Companion/Decisions/Active/adr-025-native-fts-helper-bound-to-this-profile.md)** — without `profilePath` the helper's `find_thunderbird_profile_dir()` opened the most recently modified profile's `fts.db`/`memory.db`, so with two profiles (multi-profile, two Thunderbird instances) reconciliation could remove the other profile's rows and two helpers could write one database. `initNativeFts` now sends `init {profilePath}` from the `tmMsgNotify.getFtsDataDir()` experiment (`PathUtils.profileDir`/browser-extension-data/<addon id>); fail closed (no directory ⇒ no init, status `missing`), no auto-detect fallback. Every supported helper (≥0.11.1) honours the override. Dead `nativeFtsSearch.init()` deleted. Orphaned old index (incl. `memory.db`) in a guessed directory no profile reads is moved into this profile when it has none, else removed, by the helper (ADR-NF-007, next helper release); contamination already in another profile's index stays (owner).

## ADR-026: `web_read` Reads a Page as a User Agent, Without Asking robots.txt

- **[Full ADR](Companion/Decisions/Active/adr-026-web-read-is-a-user-agent-no-robots-txt.md)** — owner 2026-10-07: robots.txt is for crawlers; `web_read` fetches one page the user asked for, as a browser does, so `isPathAllowedByRobots`/`checkRobotsTxt` are deleted (their parser matched only `*` or the full user-agent, not the RFC 9309 product token, and a later group cleared the `*` rules). TabMail stays named in `tmWebFetch`'s User-Agent; the backend URL guard (user-given or tool-result URLs, no private addresses) is unchanged. iOS `WebReadTool`, Voice `web_read` and the backend tool description change together; supersedes Voice #45.

## ADR-027: Chat Memory Has a User-Set Size Limit, Default 1 GB

- **[Full ADR](Companion/Decisions/Active/adr-027-chat-memory-size-limit.md)** — owner 2026-10-17: `memorySizeLimitBytes` (storage.local; choices 100/250/500 MB, 1 GB default, 2/5 GB in `SETTINGS.memoryManagement`) on a usage row (progress bar like the Settings plan-usage bar + select) atop the Chat History tab. `nativeMemorySearch.indexBatch` snapshots it and sends `maxBytes`; changing it sends `memoryTrim` (helper trims oldest within its time budget, no VACUUM; status says when more go with later writes). Gated on hello `capabilities.memorySizeLimitV1` (native-fts ADR-NF-008); older helper: legacy write shape, trim answered `unsupported`, tab says it applies after the helper updates. Shows `usedBytes` (pages in use); "DB Size" stat folded in.

## ADR-028: The Knowledge Base and the Rules Sync as Labelled Bullets

- **[Full ADR](Companion/Decisions/Active/adr-028-device-sync-labelled-bullets.md)** — Device Sync v2: kb/composition/action stored as `bullet_state:<field>` (labelled bullets + `seen` map) with the rendered `user_prompts:user_<field>.md` in the same write; observed-remove merge, smallest-label dedup, catalogued `default:<id>` labels, memory-only writer names. Every access through ONE prompt semaphore (`withPromptStore`, lease, first-come-first-served wait bounded by `acquireWaitMs` then busy, templates too); screens save against the labels they showed (`readView`/`editShown`/`removeShownItem`); AI writers (refines, Compress, Compact) read and write in separate holds with a change counter; received messages in one arrival-order chain (busy re-apply, drop at connection end, waiting bound); reset/merge record history first. Sign-out never reaches the store, waits for nothing, removes nothing. Every session write runs in the background (`storeSession`); an account change, by any path, closes Device Sync before the new session is stored, then connects as the new account, and no connect starts in between (`changeAccount`) (#192). The stored session is the only truth: a token refresh writes only through a compare against the refresh token it started from (`from`) and answers nothing; `getAccessToken` joins or runs one refresh of the session it read (`refreshOnce`), then reads the stored session again and answers its token or null (#201, #203). No generations, epochs or engine lock. Replaces `bulletMerge.js` and the peer-base keys. Shared vectors with iOS and Voice. Amended 2026-12-23: no AI writer reads or rewrites a bullet holding an id whose entry is missing here (`readBeforeAI`, `lacksEntry`), and on connect and Sync Now the device asks for it (DS-ENTRIES-ASK, `outgoing` `asking`).

## ADR-029: The Stored Chat Turns Have One Writer, a Persisted Queue in the Background (SUPERSEDED by ADR-030)

- **[Full ADR](Companion/Decisions/Superseded/adr-029-chat-turns-one-writer-queue.md)** — superseded 2026-11-08 (#263). #252: `chat_turns` is written only by `chat/modules/storedTurnsQueue.js` (`_apply`), the background's persisted FIFO queue (`chat_turns_pending`, `_save`) on the `messageProcessorQueue` pattern: pages send `chat-turns-change` operations (`changeTurns`: clear, remove, keepFrom, update, append; pure `applyTurnsOperation`), never whole arrays; accepted = a queue save holding it succeeded (failed save → refused, never applied); one drain applies only accepted changes and advances only after the checkpoint save succeeds (no older-after-newer replay on restart); a failed apply or a read past `turnsQueue.applyTimeoutMs` (only the read is limited; an issued write is awaited) stays at the head, retried by timer and alarm `tabmail-chat-turns-retry`, new sends never cut the delay; `maxQueued` refusal; restored and drained as soon as the background loads the module (only the background may load it); caller waits at most `applyWaitMs` from send, then `{queued:true}`, `not accepted in time` or `CHANGE_UNCONFIRMED`; Clear All / Delete Old / window / task delivery / Retry all through it. Window copy display-only (`beforeunload` saves meta + id map only); model context = `loadTurns` (stored turns with the queue folded in); budget sums `_chars` (`chat_meta.totalChars` gone). Census test `chatTurnsSingleWriter` (key taint, receiver aliases, re-export/script-tag loaders); seeded fuzzer `storedTurnsQueue.fuzz`. Replaces a Web Lock attempt that lost a change waiting at unload.

## ADR-030: The Stored Chat Turns' One Writer Is an In-Memory Chain

- **[Full ADR](Companion/Decisions/Active/adr-030-chat-turns-in-memory-write-chain.md)** — #263, supersedes ADR-029: `chat/modules/storedTurnsQueue.js` stays the only writer of `chat_turns` (background only; operations clear/remove/keepFrom/update/append via `changeTurns`/`enqueueTurnsChange`, `requireTaken`), but as one in-memory promise chain (read, apply, write, answer `{applied:true,removed}` or `{applied:false,error}`); deleted the persisted queue `chat_turns_pending` (removed once by chat migration v3), retry timer and alarm `tabmail-chat-turns-retry`, `maxQueued`, read limit, `queued`/`CHANGE_UNCONFIRMED` replies, change id, `loadTurns` queue merge, `CHAT_SETTINGS.turnsQueue`, fault suite and fuzzer. A change in flight at quit or background unload is lost and reported failed (same as the FTS pending queue). Amended 2026-11-09 (#256, #257): the writer removes a removed turn's stored thinking (`removeThinking`, `applyTurnsOperation` `gone` incl. budget drops; the window's eviction-time removal deleted); the chat window's id map (`chat_id_map`) keeps only the stored turns' references at every open, so Delete Old / Clear All references and a write-back by a window open during them are released at the next open. Core fix (writer releases ids, window saves deltas) is #283; leftover thinking (pre-change Delete Old, failed append, unload mid-change) is an accepted limitation until Clear All (#284). Amended 2026-12-31 (#681): an open window frees no number, only the open does (`freeUnreferencedIds`, step 3d, after `_trimStoredTurns`); `refCounts`, `registerTurnRefs`, `unregisterTurnRefs`, `cleanupEvictedIds` deleted. Amended 2026-12-31 (#688): a dropped number is never given again (`nextNumericId` only grows, `freeIds` deleted), as saved reasoning can still name it. Amended 2026-12-31: an answer's picture (`_rendered`) and `_refs` are made with the number of an email's or a template's link in place where the stored text holds an id (`withItemNumbers`), and the one-time count at a start leaves a list that is there.

## ADR-031: A Series' Time Edit Has One Decision Point, a Wall-Clock Length and One Zone Conversion

- **[Full ADR](Companion/Decisions/Active/adr-031-series-time-edits-wall-clock-length.md)** — 2026-11-11 (#369, #365, #330, #368, #326, series halves of #352/#317): series time edits go through `resolveEditTimes` (named occurrence as Thunderbird builds it; the series' own start at a moved occurrence is no change; a change of the series' kind named at an occurrence already of that kind reads the slot, a change of the named occurrence's own kind reads it, and a change of kind needs both times, #288/#349), one no-change rule `timesLeft` on every scope, one writer `writeSeriesTimes`; length `W` is wall-clock, stored end `afterElapsed`, changed occurrences of the series' kind take own start + `W` (`applyNewLength`); a new start resets changed occurrences and excluded dates like Google's "All events" (`resetChangedOccurrences`, card note); the only cross-zone primitive is `atInstantInFrameOf` (via `intoFrameOf`, null = refusal), no `getInTimezone` in any function that reads or writes an edit's times (the set fence `calendarSeriesTimeFence` owns); the RECURRENCE-ID conversions and the all-day UNTIL day in `asAllDayItem` remain, a separate known limit (#367); the check returns `changes`/`times`/`resetsChangedOccurrences`, card time lines from `times`, `changes: false` = "Nothing changed". Deleted `applyEditToNamedOccurrence` and keep-my-edits.

## ADR-032: The Search Index Stores an Email's Calendar Invites Raw; email_read Formats Them When It Reads

- **[Full ADR](Companion/Decisions/Active/adr-032-index-stores-raw-invites-format-at-read.md)** — 2026-11-12 (#412): `message_meta.parsedIcsAttachments` holds the raw invite parts (`encodeStoredIcs`: `""` or JSON `{"tabmailStoredIcs":1,"parts":[...]}`, full length), never formatted text; `email_read` formats at read with the ICS parser; an old formatted value (`storedIcsParts` null) is absent, re-derived through `safeGetFull(..., { skipIndex: true })` and written back (`rewriteStoredIcs`, remove + re-add under the fence); empty = no invite, no download; offline = body without the invite, no error, never the old text; native-fts unchanged.

## ADR-033: Every Address Is Read With Thunderbird's Own Parser

- **[Full ADR](Companion/Decisions/Active/adr-033-addresses-read-with-thunderbirds-parser.md)** — 2026-11-25: every From/To/Cc address is Thunderbird's own parse of the raw header: `tmHdr.getAddressFields(messageIds)` (`headerParser.parseEncodedHeaderW` by WebExtension id, many messages per call), read by `senderFilter.readAddressFields` / `readSenderEmail` for the Cc status, To/From suppress, `isInternalSender`, no-reply and reply-all defaults; thread bubbles in one call (`threadConversation.js`); `threadMessages` `formatSender` the same parse on the raw From. MessageHeader `author`/`recipients`/`ccList` strings are never parsed (written back out unquoted for a name that begins and ends with `"`, so not an exact copy). A gone header gives no address. Deleted the hand-written scanner (`_extractAllEmails`, `_fieldParts`, caps) and the prefilter regex copy. Suppress matches only a mailbox's own address (iOS still matches any address in the text). Tests: vendored JSMime (`test/helpers/tbAddressParser.js` `tbMessages`/`withTbAddressFields`, `test/vendor/jsmime/`, tests only, hash pinned); parses the test headers the same as TB 140.0esr and 145. A name holding an address stays one mailbox's name. Same day, § Compose write-back: `tmComposeRecipients.commit` takes adds/removes and writes Thunderbird's parse of the field back with `makeMimeAddress`, as Thunderbird writes pills at Send, so every sent address is a pill (`parseComposeEntry`/`formatForCompose` deleted; `toRecipient` only feeds the model's context); compose API strings stay display form (`emailCompose.js` writes unchanged); Thunderbird's `makeFromDisplayAddress` pill step splits a name with `@` before a comma (160+: `Name: a@b;`); reply-all preview Cc via `readAddressFields`, exact own-address match; tests run vendored `MimeJSComponents.sys.mjs` 145 and 161.

## ADR-034: Releases Are Built Unsigned and Attested in This Repository

- **[Full ADR](Companion/Decisions/Active/adr-034-releases-are-built-unsigned-and-attested-here.md)** — 2026-12-04: release build / `build-unsigned.yml` / tag push / attestation / `gh attestation verify` / `installer/` launcher sources / `check-release-tag.mjs` / `check-release-artifacts.mjs` / `check-xpi-source.mjs` / `release-checks.mjs` / `-unsigned` assets / pre-release: a `vX.Y.Z` tag on `main` matching `manifest.json` builds the XPI (`npm ci --ignore-scripts`, the lockfile's exact `web-ext`, `web-ext-config.mjs`, `check-xpi-contents.mjs`), the macOS universal stubs and add-on helper (exact Xcode build; one `launcher-stub.c`, script name a compile-time define; lowest macOS stated: 10.15 x86_64, 11 arm64) and `TabMail.exe` (`windows-2022` for its older MSVC, version checked), in jobs with no secret, environment or cache; a separate job that installs and builds nothing checks the files against each build job's SHA-256, compares the XPI's entries with the tag's tracked shipped files byte for byte (no duplicate names; own zip reader, Node built-ins + git), attests and publishes the pre-release. `installer/` is left out of the XPI. Packaging scripts and signing stay private; the signing run verifies the attestation first.

---

## ADR-035: Debug Mode Signs In at the Dev Project

- **[Full ADR](Companion/Decisions/Active/adr-035-debug-mode-signs-in-at-the-dev-project.md)** — 2026-12-14: debug mode = `tabmail.dev` servers + the dev sign-in project (`authProject()`, `consentPageUrl()`); switching signs out first and is refused when the session cannot be cleared; a refresh reads the project once before its retries; stored as `debugModeDevProject` (not `debugMode`), so every install starts with debug mode off once.

## ADR-036: Chat History Always Sends the Saved Reasoning Back

- **[Full ADR](Companion/Decisions/Active/adr-036-chat-history-sends-saved-reasoning.md)** — 2026-12-21: saved reasoning / `thinking` / `saveThinking` / `loadThinkingBatch` / `turnsToLLMMessages`: every assistant turn sent to the model carries its reasoning; the client never drops, trims or withholds it; stored encoded with its entries as answers are (`thinking_encoded`), so private values stay hidden when it is sent; any other change is made on the backend; iOS the same (`ChatStore.turnsToMessages`, `thinkingContent`)

## ADR-038: The Assistant Asks Before It Saves

- **[Full ADR](Companion/Decisions/Active/adr-038-the-assistant-asks-before-it-saves.md)** — 2026-12-23: confirmation card / `askBeforeSaving` / `savedOrDeclined` / `save_confirm_list` / `save_confirm_exec`: contacts, knowledge base, scheduled tasks, turning on web search, scheduled tasks or autocomplete, and moving emails to the inbox from the second one on are saved only after the user's yes; the card shows exactly what is saved; refused with nobody to ask; the backend's two states go first; iOS the same (ADR-IOS-024)

## ADR-039: A Draft Names the Recipients the Assistant Added

- **[Full ADR](Companion/Decisions/Active/adr-039-a-draft-names-recipients-the-assistant-added.md)** — 2026-12-23: "Added to Cc: ..." bubble below the text of a draft / `findAddedRecipients` / `draftRecipients.js` / `ownWords.js` / `userContacts.js` / `tmComposeRecipients.showLines`: recipients the user's own words don't ask for are named, nothing is refused; drawn in the compose window because anything in the email's document lands in saved drafts; one short To recipient of a new email has no line (`fullyShownCharacters`); Collected Addresses and contacts the assistant saved don't count; cases shared with iOS (`added-recipients-cases.json`, ADR-IOS-130)

## Template for New Decisions

```markdown
## ADR-XXX: [Title]

**Context:** [What situation led to this decision?]

**Decision:** [What did we decide?]

**Rationale:** [Why?]

**Consequences:**
- [Trade-offs, both positive and negative]
```
