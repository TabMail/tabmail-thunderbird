/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { endedParts, forgetUnreadable, heldTiers } from "./aiRequestLimits.js";
import { buildByokPayload, TIERS } from "./byokStorage.js";
import { SETTINGS } from "./config.js";
import { isInboxFolder } from "./folderUtils.js";
import { beginAutomaticWork, finishAutomaticWork, getActionForUniqueKey } from "./actionCache.js";
import { processMessage } from "./messageProcessor.js";
import {
  getUniqueMessageKey,
  getUniqueMessageKeyCandidates,
  log,
  resolveUniqueMessageKey,
} from "./utils.js";

// Lazy-loaded to avoid circular imports — only needed for tagCleanup operation type.
let _performLeaveInboxTagCleanup = null;

const QUEUE_STORAGE_KEY = "agent_processmessage_pending";
const RETRY_ALARM = "agent-process-message-retry";
const MIN_RETRY_ALARM_MS = 60_000;

// EVICTION POLICY: Items are ONLY removed from the queue when:
//   For processMessage (AI pipeline):
//     1. processMessage succeeds (ok=true), and no part ended with an answer that can't be read (#658)
//     2. The message is confirmed no longer in the inbox (moved/archived/deleted), at its next try or by
//        `dropWaitingMessages`
//     3. The uniqueKey is malformed (data integrity issue)
//     4. The message is confirmed deleted from the whole account via broad
//        headerMessageId query (after maxResolveAttempts resolve failures). A DELETED
//        message never resolves to a header, so reason #2 (which needs a header to read
//        the folder) can never observe it leaving — #4 closes that gap and prevents the
//        "HeaderResolver ALL STAGES FAILED → will retry" loop from running forever.
//     5. The recovered message now has a different unique key (obsolete work).
//   For tagCleanupOnLeaveInbox:
//     1. performLeaveInboxTagCleanup succeeds (ok=true, tags stripped)
//     2. The message is back in inbox (user undid the move, cleanup unnecessary)
//     3. The message is confirmed deleted via broad headerMessageId query (after N resolve failures)
//     4. The uniqueKey is malformed (data integrity issue)
// We NEVER drop an item on a resolve failure or processing retry ALONE — a transient miss
// (offline, IMAP sync lag, LLM timeout) must not cause data loss. We drop only on POSITIVE
// confirmation: a broad headerMessageId query that SUCCEEDS and returns empty. A thrown/failed
// query is treated as transient and retried.
let _pending = new Map(); // Map<uniqueKey, { uniqueKey, timestamp, opts, metadata, attempts, lastErrorAtMs, waitsFor }>
let _persistTimer = null;
let _kickTimer = null;
let _alarmSync = Promise.resolve();
let _retryAlarmArmed = false;
let _isProcessing = false;
const _inFlight = new Map(); // uniqueKey -> startedAtMs — items with _processOneItem still running
let _inited = false;
let _restorePromise = null;

function _cfg() {
  return SETTINGS?.agentQueues?.processMessage || {};
}

function _num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function _kickDelayMs() {
  return _num(_cfg().kickDelayMs, 0);
}

function _watchIntervalMs() {
  return _num(_cfg().watchIntervalMs, 0);
}

function _persistDebounceMs() {
  return _num(_cfg().persistDebounceMs, 0);
}

function _batchSize() {
  return Math.max(1, Math.ceil(_num(_cfg().batchSize, 1)));
}

function _retryDelayMs() {
  return _num(_cfg().retryDelayMs, _watchIntervalMs());
}

function _itemTimeoutMs() {
  return _num(_cfg().itemTimeoutMs, 120000); // 2 minutes per item
}

function _clearTimer(refName) {
  try {
    if (refName === "persist" && _persistTimer) {
      clearTimeout(_persistTimer);
      _persistTimer = null;
    }
    if (refName === "kick" && _kickTimer) {
      clearTimeout(_kickTimer);
      _kickTimer = null;
    }
  } catch (_) {}
}

function _durableQueueMetadata(metadata) {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return {};
  // Thunderbird MailFolder.id is minted for the current session. The durable
  // recovery evidence is the exact raw accountId/folderPath tuple captured
  // beside the raw unique key; never retain or re-persist a session id.
  const { folderId: _discardedSessionFolderId, ...durable } = metadata;
  return durable;
}

async function _persistNow() {
  try {
    const arr = Array.from(_pending.values()).map((it) => ({
      uniqueKey: it.uniqueKey,
      timestamp: it.timestamp,
      opts: it.opts || {},
      metadata: _durableQueueMetadata(it.metadata),
      attempts: it.attempts || 0,
      lastErrorAtMs: it.lastErrorAtMs || 0,
      waitsFor: it.waitsFor,
    }));
    await browser.storage.local.set({ [QUEUE_STORAGE_KEY]: arr });
    log(`[TMDBG PMQ] Persisted processMessage queue: pending=${arr.length}`);
  } catch (e) {
    log(`[TMDBG PMQ] Failed to persist queue: ${e}`, "error");
  }
}

function _schedulePersist() {
  const ms = _persistDebounceMs();
  if (ms <= 0) {
    // If debounce is disabled, still persist asynchronously but without a timer.
    _persistNow().catch(() => {});
    return;
  }
  if (_persistTimer) clearTimeout(_persistTimer);
  _persistTimer = setTimeout(() => {
    _persistTimer = null;
    _persistNow().catch(() => {});
  }, ms);
}

async function _restoreFromStorage() {
  try {
    const stored = await browser.storage.local.get(QUEUE_STORAGE_KEY);
    const arr = stored?.[QUEUE_STORAGE_KEY] || [];
    if (!Array.isArray(arr) || arr.length === 0) {
      log("[TMDBG PMQ] No persisted processMessage queue items found");
      return;
    }

    let restored = 0;
    let skipped = 0;
    let sanitizedQueue = false;
    for (const it of arr) {
      const key = it?.uniqueKey ? String(it.uniqueKey) : "";
      if (!key) continue;
      // Forced recompute authority is session-local: its cancellation token
      // cannot survive serialization. Never replay it over a newer action.
      if (it?.opts?.forceRecompute === true) {
        skipped++;
        sanitizedQueue = true;
        continue;
      }
      if (_pending.has(key)) {
        skipped++;
        continue;
      }
      const metadata = _durableQueueMetadata(it?.metadata);
      if (Object.prototype.hasOwnProperty.call(it?.metadata || {}, "folderId")) {
        sanitizedQueue = true;
      }
      _pending.set(key, {
        uniqueKey: key,
        timestamp: Number(it?.timestamp) || Date.now(),
        opts: it?.opts || {},
        metadata,
        attempts: Number(it?.attempts) || 0,
        lastErrorAtMs: Number(it?.lastErrorAtMs) || 0,
        waitsFor: it.waitsFor,
      });
      restored++;
    }
    log(`[TMDBG PMQ] Restored ${restored} queued processMessage items from storage (skipped=${skipped})`);
    if (sanitizedQueue) await _persistNow();
  } catch (e) {
    log(`[TMDBG PMQ] Failed to restore queue from storage: ${e}`, "error");
    throw e;
  }
}

function _ensureRestored() {
  if (!_restorePromise) {
    _restorePromise = _restoreFromStorage().catch((e) => {
      _restorePromise = null;
      throw e;
    });
  }
  return _restorePromise;
}

async function _clearPersisted() {
  try {
    await browser.storage.local.remove(QUEUE_STORAGE_KEY);
    log("[TMDBG PMQ] Cleared persisted processMessage queue");
  } catch (e) {
    log(`[TMDBG PMQ] Failed to clear persisted queue: ${e}`, "warn");
  }
}

function _syncRetryAlarm() {
  if (!browser.alarms) {
    if (_pending.size > 0) log("[TMDBG PMQ] Retry alarm unavailable; pending work waits for another event", "warn");
    return Promise.resolve();
  }
  // Serialize create/clear so a drain reaching empty cannot clear an alarm
  // requested by an overlapping enqueue. Read the current queue at execution.
  _alarmSync = _alarmSync.catch(() => {}).then(async () => {
    if (_pending.size === 0 || _retryDelayMs() <= 0) {
      await browser.alarms.clear(RETRY_ALARM);
      _retryAlarmArmed = false;
      return;
    }
    if (await browser.alarms.get(RETRY_ALARM)) {
      _retryAlarmArmed = true;
      return;
    }
    const periodInMinutes = Math.max(_retryDelayMs(), MIN_RETRY_ALARM_MS) / 60_000;
    await browser.alarms.create(RETRY_ALARM, { periodInMinutes });
    _retryAlarmArmed = true;
  });
  return _alarmSync;
}

// Imported by agent/background.js before startup awaits. A named stock alarm
// wakes a suspended background; an in-memory timer cannot.
browser.alarms?.onAlarm.addListener((alarm) => {
  if (alarm?.name !== RETRY_ALARM) return;
  return _ensureRestored().then(async () => {
    await drainProcessMessageQueue();
    await _syncRetryAlarm();
  }).catch((e) => log(`[TMDBG PMQ] Retry alarm drain error: ${e}`, "warn"));
});

browser.accounts?.onDeleted?.addListener((accountId) => dropWaitingMessages((key) => key.startsWith(`${accountId}:`)));

/** The emails whose key `isGone` accepts were deleted, left their folder or lost their account. One that is left alone
 * (`waitsFor`) has no next try to notice that, so it leaves the queue here; any other is checked at its next try. One
 * that goes during its first try and is then left alone stays until the next start, at no cost. */
export async function dropWaitingMessages(isGone) {
  await _ensureRestored();
  const gone = [..._pending.values()].filter((item) => item.waitsFor && isGone(item.uniqueKey));
  if (gone.length === 0) return;
  gone.forEach(_dropPendingItem);
  _schedulePersist();
  await _syncRetryAlarm();
}

function _scheduleKick() {
  const delayMs = _kickDelayMs();
  if (delayMs < 0) return;
  // Only schedule if no kick is already pending (debounce)
  if (_kickTimer) return;
  _kickTimer = setTimeout(() => {
    _kickTimer = null;
    drainProcessMessageQueue().catch(() => {});
  }, delayMs);
}

/**
 * Initialize persistent processMessage queue:
 * - restores pending items from storage.local
 * - arms a named alarm while durable work is pending
 */
export async function initProcessMessageQueue() {
  if (_inited) return;

  log("[TMDBG PMQ] initProcessMessageQueue()");
  await _ensureRestored();
  if (_inited) return;
  _inited = true;
  await _syncRetryAlarm();

  if (_pending.size > 0) {
    log(`[TMDBG PMQ] Pending items on init: ${_pending.size} (kicking drain)`);
    _scheduleKick();
  }
}

/**
 * Enqueue a message for later (retryable) processing.
 * Uses the stable uniqueKey (accountId:folderPath:headerMessageId) so the queue can survive restarts.
 */
export async function enqueueProcessMessage(messageHeader, opts = {}) {
  try {
    if (!messageHeader) return { ok: false, error: "missing messageHeader" };

    // A stock event can arrive before init() restores pending work. Never
    // persist an early item over the previous background's durable queue.
    await _ensureRestored();

    const uniqueKey = await getUniqueMessageKey(messageHeader);
    if (!uniqueKey) {
      log(`[TMDBG PMQ] enqueueProcessMessage: failed to derive uniqueKey for weId=${messageHeader?.id}`, "warn");
      return { ok: false, error: "uniqueKey-failed" };
    }

    // An email whose action did not wait and is gone since, such as one kept too long, starts anew.
    const waits = _pending.get(uniqueKey)?.waitsFor;
    const actionGone = !!waits && !waits.some(wait => wait === "background" || wait.startsWith("system_prompt_action."))
      && !(await getActionForUniqueKey(uniqueKey));
    // Before the first try: one that fails before its request leaves the next to the queue, which would obey the note.
    if (opts.forceRecompute === true) await forgetUnreadable(uniqueKey);

    const now = Date.now();
    const prev = _pending.get(uniqueKey);
    const newWork = opts.forceRecompute === true || actionGone;
    if (newWork) finishAutomaticWork(prev?.token);
    const merged = {
      uniqueKey,
      timestamp: newWork ? now : prev?.timestamp || now,
      token: newWork ? beginAutomaticWork(uniqueKey) : prev?.token,
      opts: { ...(prev?.opts || {}), ...(opts || {}), ...(newWork ? { operationType: "processMessage" } : {}) },
      metadata: {
        ..._durableQueueMetadata(prev?.metadata),
        subject: messageHeader?.subject,
        accountId: messageHeader?.folder?.accountId || prev?.metadata?.accountId,
        folderName: messageHeader?.folder?.name,
        folderPath: messageHeader?.folder?.path || prev?.metadata?.folderPath,
      },
      attempts: newWork ? 0 : Number(prev?.attempts) || 0,
      lastErrorAtMs: newWork ? 0 : Number(prev?.lastErrorAtMs) || 0,
      waitsFor: newWork ? undefined : prev?.waitsFor,
    };
    _pending.set(uniqueKey, merged);

    log(
      `[TMDBG PMQ] Enqueued processMessage: key=${uniqueKey} weId=${messageHeader?.id} pending=${_pending.size}`
    );

    _schedulePersist();
    await _syncRetryAlarm();
    _scheduleKick();
    return { ok: true, uniqueKey };
  } catch (e) {
    log(`[TMDBG PMQ] enqueueProcessMessage failed: ${e}`, "error");
    return { ok: false, error: String(e) };
  }
}

function _candidateFromPersistedEnqueueIdentity(it, uniqueKey) {
  const accountId = String(it?.metadata?.accountId || "");
  const folderPath = String(it?.metadata?.folderPath || "");
  if (!accountId || !folderPath) return null;
  const prefix = `${accountId}:${folderPath}:`;
  if (!uniqueKey.startsWith(prefix)) return null;
  const headerID = uniqueKey.slice(prefix.length);
  if (!headerID) return null;
  return {
    weFolder: {
      accountId,
      path: folderPath,
    },
    headerID,
  };
}

async function _queryMessageInAccount(headerMessageId, accountId) {
  if (!headerMessageId || !accountId) throw new Error("broad_query_identity_missing");
  let page = await browser.messages.query({ headerMessageId });
  let found = null;
  const continuationIds = new Set();
  while (page) {
    if (!Array.isArray(page.messages)) throw new Error("broad_query_page_invalid");
    for (const message of page.messages) {
      if (!found && message?.folder?.accountId === accountId) found = message;
    }
    if (!page.id) break;
    if (continuationIds.has(page.id)
        || typeof browser.messages.continueList !== "function") {
      throw new Error("broad_query_continuation_invalid");
    }
    continuationIds.add(page.id);
    page = await browser.messages.continueList(page.id);
  }
  return found;
}

// A new explicit recompute must survive completion of an older in-flight attempt.
function _updatePendingItem(item, next) {
  if (_pending.get(item.uniqueKey)?.token !== item.token) {
    finishAutomaticWork(item.token);
    return;
  }
  _pending.set(item.uniqueKey, next);
}
function _dropPendingItem(item) {
  finishAutomaticWork(item.token);
  if (_pending.get(item.uniqueKey)?.token === item.token) _pending.delete(item.uniqueKey);
}

/** Whether the queue starts this item's AI work on its own: everything but the first try of a recompute the user asked for. */
function _isAutomatic(item) {
  return !(item?.opts?.isPriority && !item.attempts);
}

/** Whether held requests, or answers that could not be read, are what kept this try from finishing: no summary or action
 * is missing for another reason, such as an email that could not be read. A reply that failed by itself does not count:
 * without a hold it is asked for once. */
const _onlyHeld = ({ heldOn, ended, unreadable }, { summaryOk, actionOk } = {}) =>
  heldOn.length + unreadable.size > 0 && !ended && ((summaryOk && actionOk) || heldOn.includes("background"));

/** Whether this item waits for the user's own keys, `held` being the tiers whose key was rejected or waits for its
 * provider. `waitsFor`: the tiers whose hold alone kept its last try from finishing, and the parts of the email that an
 * unreadable answer ended (`endedParts`, also in `held`); until then it may need both. Such an
 * item is left alone: a rejection can last for days, and the items it holds would be read again every minute and fill the
 * batch. With Device Sync connected it goes on, since another device may have the answer, but sends nothing. */
function _aiHeld(item, held) {
  if (item.opts?.operationType === "tagCleanupOnLeaveInbox" || !_isAutomatic(item)) return false;
  return (item.waitsFor ?? TIERS.map(({ wire }) => wire)).every((tier) => held.includes(tier));
}

/**
 * Process a single queued item. Returns result for aggregation.
 * The result includes `operationType` so the drain loop can gate post-processing hooks.
 */
async function _processOneItem(it, aiHeld) {
  const key = String(it?.uniqueKey || "");
  if (!key) return { status: "skip" };

  const operationType = it?.opts?.operationType || "processMessage";
  if (operationType === "processMessage") it.token ??= beginAutomaticWork(key);

  const firstBoundary = key.indexOf(":");
  if (firstBoundary <= 0
      || key.indexOf(":", firstBoundary + 1) < 0
      || key.endsWith(":")) {
    log(`[TMDBG PMQ] Structurally invalid uniqueKey - dropping: ${key}`, "warn");
    _dropPendingItem(it);
    return { status: "dropped", operationType };
  }

  // Resolve uniqueKey -> weID -> MessageHeader
  // Never drop on resolve failure — could be transient IMAP/Gmail sync.
  let weId = null;
  let fallbackCandidate = null;
  try {
    const resolved = await resolveUniqueMessageKey(key);
    weId = resolved?.weID || null;
    if (!resolved) {
      const accountId = key.slice(0, firstBoundary);
      const folders = await browser.folders.query({ accountId });
      const candidates = getUniqueMessageKeyCandidates(key, folders);
      // Only a single structured interpretation may feed the later broad
      // moved/deleted check. Multiple live folder prefixes remain retryable.
      if (candidates.length === 1) fallbackCandidate = candidates[0];
      const persistedCandidate = _candidateFromPersistedEnqueueIdentity(it, key);
      if (persistedCandidate) {
        if (fallbackCandidate
            && (fallbackCandidate.headerID !== persistedCandidate.headerID
              || fallbackCandidate.weFolder?.accountId !== persistedCandidate.weFolder.accountId)) {
          fallbackCandidate = null;
        } else {
          // Enqueue metadata is captured from the authoritative MessageHeader
          // beside this exact raw key. It remains usable after its folder is
          // renamed/deleted, unlike a fresh folder inventory.
          fallbackCandidate = persistedCandidate;
        }
      }
    }
  } catch (eResolve) {
    log(`[TMDBG PMQ] structured message resolution threw for key=${key}: ${eResolve}`, "warn");
  }

  let header = null;
  if (weId) {
    try {
      header = await browser.messages.get(weId);
    } catch (eGet) {
      log(`[TMDBG PMQ] browser.messages.get failed for weId=${weId} key=${key}: ${eGet}`, "warn");
    }
  }

  // ── tagCleanupOnLeaveInbox path ──────────────────────────────────
  if (operationType === "tagCleanupOnLeaveInbox") {
    const attempts = (Number(it?.attempts) || 0) + 1;

    // Verify-then-drop: when resolve keeps failing, do a broad headerMessageId query
    // to confirm whether the message still exists anywhere in the account.
    if (!header) {
      const verifyAfter = _num(_cfg().cleanupVerifyAfterAttempts, 3);
      if (attempts >= verifyAfter && fallbackCandidate) {
        try {
          const headerMessageId = fallbackCandidate.headerID;
          const found = await _queryMessageInAccount(
            headerMessageId,
            fallbackCandidate.weFolder.accountId,
          );
          if (found) {
            header = found;
            log(`[TMDBG PMQ] tagCleanup: resolved via broad query key=${key} foundId=${found.id}`);
          } else {
            log(`[TMDBG PMQ] tagCleanup: message confirmed deleted (broad query empty) - dropping: key=${key}`);
            _dropPendingItem(it);
            return { status: "dropped", operationType };
          }
        } catch (eQuery) {
          log(`[TMDBG PMQ] tagCleanup: broad verify query failed key=${key}: ${eQuery}`, "warn");
        }
      }
      if (!header) {
        log(`[TMDBG PMQ] tagCleanup: resolve failed key=${key} attempt=${attempts} - will retry`, "warn");
        _updatePendingItem(it, { ...it, attempts, lastErrorAtMs: Date.now() });
        return { status: "retry", operationType };
      }
    }

    // INVERSE inbox check: drop if message is back in inbox (user undid the move)
    const folder = header?.folder;
    if (folder && isInboxFolder(folder)) {
      log(`[TMDBG PMQ] tagCleanup: back in inbox - dropping: weId=${header.id} key=${key}`);
      _dropPendingItem(it);
      return { status: "dropped", operationType };
    }

    // Execute cleanup
    _updatePendingItem(it, { ...it, attempts });
    try {
      if (!_performLeaveInboxTagCleanup) {
        const mod = await import("./onMoved.js");
        _performLeaveInboxTagCleanup = mod.performLeaveInboxTagCleanup;
      }
      log(`[TMDBG PMQ] tagCleanup: executing weId=${header.id} key=${key} attempt=${attempts}`);
      const res = await _performLeaveInboxTagCleanup(header);
      if (res?.ok) {
        _dropPendingItem(it);
        log(`[TMDBG PMQ] tagCleanup OK: weId=${header.id} key=${key}`);
        return { status: "processed", operationType };
      }
      _updatePendingItem(it, { ..._pending.get(key), lastErrorAtMs: Date.now() });
      log(`[TMDBG PMQ] tagCleanup incomplete: weId=${header.id} key=${key} attempt=${attempts} reason=${res?.reason || "unknown"}`, "warn");
      return { status: "retry", operationType };
    } catch (eCleanup) {
      _updatePendingItem(it, { ..._pending.get(key), lastErrorAtMs: Date.now() });
      log(`[TMDBG PMQ] tagCleanup threw: weId=${header.id} key=${key} err=${eCleanup}`, "warn");
      return { status: "retry", operationType };
    }
  }

  // ── Default: processMessage path (AI pipeline) ──────────────────
  // Verify-then-drop on resolve failure. A message DELETED from the inbox (not merely
  // moved/archived) never resolves to a weId/header, so the in-inbox check below can
  // never observe it leaving — without this it retries forever (the wild-caught
  // "HeaderResolver ALL STAGES FAILED → will retry" loop). Mirror the
  // tagCleanupOnLeaveInbox path: after maxResolveAttempts consecutive resolve failures,
  // do a broad headerMessageId query to confirm the message is gone from the ENTIRE
  // account. Only drop when the query SUCCEEDS and returns empty (confirmed deleted);
  // a thrown query is transient → keep retrying. An empty broad query is positive
  // confirmation of deletion, NOT a transient resolve miss, so this honors the
  // "never drop on resolve failure alone" guarantee.
  if (!header) {
    const attempts = (Number(it?.attempts) || 0) + 1;
    const verifyAfter = _num(_cfg().maxResolveAttempts, 5);

    if (attempts >= verifyAfter && fallbackCandidate) {
      try {
        const found = await _queryMessageInAccount(
          fallbackCandidate.headerID,
          fallbackCandidate.weFolder.accountId,
        );
        if (found) {
          // Resolve glitch — the message exists after all. Recover and process it.
          header = found;
          weId = found.id;
          log(`[TMDBG PMQ] Resolved via broad query after ${attempts} resolve failures: key=${key} foundId=${found.id}`);
        } else {
          log(`[TMDBG PMQ] Message confirmed deleted (broad query empty after ${attempts} resolve failures) - dropping: key=${key}`);
          _dropPendingItem(it);
          return { status: "dropped", operationType };
        }
      } catch (eQuery) {
        log(`[TMDBG PMQ] Broad verify query threw key=${key}: ${eQuery} - treating as transient, will retry`, "warn");
      }
    }

    if (!header) {
      log(`[TMDBG PMQ] Could not resolve message for key=${key} attempt=${attempts} weId=${weId ?? "none"} - will retry`, "warn");
      _updatePendingItem(it, { ...it, attempts, lastErrorAtMs: Date.now() });
      return { status: "retry", operationType };
    }
  }

  // Check if message is still in inbox BEFORE processing
  // If message left inbox (moved, archived, deleted), drop it immediately
  const folder = header?.folder;
  if (!folder || !isInboxFolder(folder)) {
    log(
      `[TMDBG PMQ] Message no longer in inbox - dropping before processing: weId=${header.id} key=${key} folder="${folder?.name || "none"}" path="${folder?.path || ""}" type="${folder?.type || ""}"`,
      "warn"
    );
    _dropPendingItem(it);
    return { status: "dropped", operationType };
  }

  // Recovered work belongs to its original identity; do not replay it at a new key.
  if (await getUniqueMessageKey(header) !== key) {
    _dropPendingItem(it);
    return { status: "dropped", operationType };
  }

  // Attempt processing; only remove from queue when processMessage reports ok=true.
  const job = { automatic: _isAutomatic(it), held: false, ended: aiHeld, heldOn: [], unreadable: new Set() };
  const attemptNo = (Number(it?.attempts) || 0) + 1;
  _updatePendingItem(it, { ...it, attempts: attemptNo });
  try {
    log(`[TMDBG PMQ] Attempting processMessage: weId=${header.id} key=${key} attempt=${attemptNo}`);
    const res = await processMessage(header, { ...it?.opts, token: it.token, job });
    const ok = !!res?.ok;
    const ended = [...job.unreadable].map(prompt => `${prompt}.${key}`); // as `endedParts` names them
    if (ok && ended.length === 0) {
      _dropPendingItem(it);
      log(`[TMDBG PMQ] processMessage OK: weId=${header.id} key=${key} removedFromQueue=true`);
      return { status: "processed", operationType };
    } else if (res?.reason === "message-not-found") {
      _dropPendingItem(it);
      log(`[TMDBG PMQ] Message gone during processing - dropping: weId=${header.id} key=${key}`);
      return { status: "dropped", operationType };
    } else {
      _updatePendingItem(it, {
        ..._pending.get(key),
        lastErrorAtMs: Date.now(),
        ...(_onlyHeld(job, res) && { waitsFor: [...job.heldOn, ...ended] }),
        // Only the queue still knows what the next start or a changed AI setting asks for again; a recompute itself is over.
        ...(ok && { opts: { ..._pending.get(key)?.opts, forceRecompute: false } }),
      });
      log(
        `[TMDBG PMQ] processMessage incomplete: weId=${header.id} key=${key} attempt=${attemptNo} res=${JSON.stringify(res || {})}`,
        "warn"
      );
      return { status: "retry", operationType, onlyRestWaits: (ok || job.held) && res?.summaryOk && res.actionOk };
    }
  } catch (eProc) {
    _updatePendingItem(it, {
      ..._pending.get(key),
      lastErrorAtMs: Date.now(),
    });
    log(`[TMDBG PMQ] processMessage threw: weId=${header.id} key=${key} attempt=${attemptNo} err=${eProc}`, "warn");
    return { status: "retry", operationType };
  }
}

/**
 * Drain queued message processing work.
 * Processes items IN PARALLEL for maximum throughput.
 * Keeps items queued when processing is incomplete (e.g. offline/backend failure).
 */
export async function drainProcessMessageQueue() {
  if (_isProcessing) return;
  if (_pending.size === 0) return;

  _isProcessing = true;
  try {
    // Safety valve: clear in-flight entries stuck impossibly long (leaked promises).
    // This does NOT remove from _pending — it just allows a fresh _processOneItem attempt.
    const maxInFlightMs = _itemTimeoutMs() * 5;
    const now = Date.now();
    for (const [key, since] of _inFlight) {
      if (now - since > maxInFlightMs) {
        log(`[TMDBG PMQ] Clearing stale in-flight entry (NOT removing from queue): key=${key} (stuck ${Math.round((now - since) / 1000)}s)`, "warn");
        _inFlight.delete(key);
      }
    }

    const batchSize = _batchSize();
    const byok = await buildByokPayload();
    const ended = await endedParts(byok);
    const tiers = await heldTiers(byok);
    const held = [...tiers, ...ended];
    const connected = tiers.length > 0 && (await import("./deviceSync.js")).isConnected();
    const items = Array.from(_pending.values())
      .filter(it => !_inFlight.has(it.uniqueKey))
      .filter(it => !_aiHeld(it, connected ? ended : held))
      .sort((a, b) => (Number(a?.timestamp) || 0) - (Number(b?.timestamp) || 0))
      .slice(0, batchSize);

    if (items.length === 0) {
      log(`[TMDBG PMQ] All pending items are in-flight (${_inFlight.size}) or held (heldTiers=${tiers}, endedParts=${ended.length}), skipping drain cycle`);
      return;
    }

    log(`[TMDBG PMQ] Draining processMessage queue IN PARALLEL: pending=${_pending.size} inFlight=${_inFlight.size} batchSize=${items.length}`);

    // Process all items in parallel, with per-item timeout to prevent drain deadlock.
    // If any single item hangs (e.g. stalled fetch), the timeout ensures the drain
    // cycle completes and _isProcessing is released.
    // The .finally() on _processOneItem clears the in-flight flag whether it resolves or rejects,
    // preventing duplicate calls from future drain cycles (fixes cascading semaphore deadlock).
    const timeoutMs = _itemTimeoutMs();
    const results = await Promise.all(items.map((it) => {
      const key = String(it?.uniqueKey || "");
      _inFlight.set(key, Date.now());
      const itemPromise = _processOneItem(it, _aiHeld(it, held)).finally(() => _inFlight.delete(key));
      return Promise.race([
        itemPromise,
        new Promise((resolve) =>
          setTimeout(() => {
            log(`[TMDBG PMQ] Item timeout (${timeoutMs}ms) for key=${key} — treating as retry (original still running)`, "warn");
            resolve({ status: "retry" });
          }, timeoutMs)
        ),
      ]);
    }));

    // Aggregate results
    let processed = 0;
    let dropped = 0;
    let needsRetry = false;
    for (const r of results) {
      if (r.status === "processed") processed++;
      else if (r.status === "dropped") dropped++;
      else if (r.status === "retry") needsRetry = true;
    }

    if (_pending.size === 0) {
      await _clearPersisted();
    } else {
      await _persistNow();
    }
    await _syncRetryAlarm();

    log(`[TMDBG PMQ] Drain cycle complete: processed=${processed} dropped=${dropped} remaining=${_pending.size}`);

    const processedAI = results.some(r => (r.status === "processed" || r.onlyRestWaits) && r.operationType !== "tagCleanupOnLeaveInbox");
    if (processedAI) {
      // Check for reminder changes → may trigger proactive check-in
      try {
        const { onInboxUpdated } = await import("./proactiveCheckin.js");
        onInboxUpdated();
      } catch (e) {
        log(`[TMDBG PMQ] Failed to notify proactive checkin: ${e}`, "warn");
      }
    }

    if (_pending.size > 0 && !needsRetry) {
      // All processed items succeeded but more remain - continue immediately.
      // Failed work waits for the named alarm so the background can idle.
      setTimeout(() => drainProcessMessageQueue().catch(() => {}), 0);
    }
  } finally {
    _isProcessing = false;
  }
}

/**
 * Cleanup in-memory timers and persist remaining queue state.
 * The named retry alarm stays armed if work remains after hot reload.
 */
export async function cleanupProcessMessageQueue() {
  log("[TMDBG PMQ] cleanupProcessMessageQueue()");

  // Wait for any ongoing processing to complete (max 5 seconds)
  if (_isProcessing) {
    log("[TMDBG PMQ] Waiting for ongoing processing to complete before cleanup");
    let waitCount = 0;
    while (_isProcessing && waitCount < 50) {
      await new Promise((r) => setTimeout(r, 100));
      waitCount++;
    }
    if (_isProcessing) {
      log("[TMDBG PMQ] Cleanup timeout - forcing cleanup despite ongoing processing", "warn");
    }
  }

  // Clear all timers
  _clearTimer("persist");
  _clearTimer("kick");

  try {
    if (_pending.size > 0) {
      log(`[TMDBG PMQ] Persisting pending items on cleanup: ${_pending.size}`);
      await _persistNow();
    }
  } catch (_) {}
  await _syncRetryAlarm();

  for (const item of _pending.values()) {
    finishAutomaticWork(item.token);
    delete item.token;
  }
  _inFlight.clear();
  _isProcessing = false;
  _inited = false;
}

export function getProcessMessageQueueStatus() {
  return {
    inited: _inited,
    pending: _pending.size,
    inFlight: _inFlight.size,
    isProcessing: _isProcessing,
    hasWatchTimer: false,
    hasRetryTimer: false,
    hasRetryAlarm: _retryAlarmArmed,
    hasPersistTimer: !!_persistTimer,
    hasKickTimer: !!_kickTimer,
    cfg: {
      watchIntervalMs: _watchIntervalMs(),
      kickDelayMs: _kickDelayMs(),
      persistDebounceMs: _persistDebounceMs(),
      retryDelayMs: _retryDelayMs(),
      batchSize: _batchSize(),
    },
  };
}
