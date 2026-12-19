/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { getPrivacyOptOutAllAiEnabled } from "../../chat/modules/privacySettings.js";
import { getAction } from "./actionGenerator.js";
import { SETTINGS } from "./config.js";
import { isInboxFolder } from "./folderUtils.js";
import { isAutoEnabled } from "./deviceSync.js";
import { isInternalSender } from "./senderFilter.js";
import { getShowAiSummariesEnabled } from "./summaryDisplaySettings.js";
import { decodedSummary } from "./storedText.js";
import { getSummary } from "./summaryGenerator.js";
import { getAccessToken } from "./supabaseAuth.js";
import { runThreadAggregation } from "./tagHelper.js";
import { getUniqueMessageKey, log } from "./utils.js";

/**
 * Get the user's configured base font size from TB prefs (cached).
 * Font size is unlikely to change during a session, so cache for 60s
 * to avoid repeated chrome IPC roundtrips on every message display.
 */
let _cachedFontSize = null;
let _cachedFontSizeTs = 0;
const FONT_SIZE_CACHE_TTL_MS = 60000;

async function getBaseFontSizePx() {
  const now = Date.now();
  if (_cachedFontSize !== null && (now - _cachedFontSizeTs) < FONT_SIZE_CACHE_TTL_MS) {
    return _cachedFontSize;
  }
  const defaultFontSize = SETTINGS.summaryBubble?.defaultBaseFontSizePx || 50;
  try {
    if (browser.tmPrefs && browser.tmPrefs.getInt) {
      const unicodePref = await browser.tmPrefs.getInt("font.size.variable.x-unicode");
      if (unicodePref && unicodePref > 0) {
        _cachedFontSize = unicodePref;
        _cachedFontSizeTs = now;
        return unicodePref;
      }
      const westernPref = await browser.tmPrefs.getInt("font.size.variable.x-western");
      if (westernPref && westernPref > 0) {
        _cachedFontSize = westernPref;
        _cachedFontSizeTs = now;
        return westernPref;
      }
    }
  } catch (e) {
    log(`[TMDBG Banner] Failed to read font size pref: ${e}`);
  }
  _cachedFontSize = defaultFontSize;
  _cachedFontSizeTs = now;
  return defaultFontSize;
}

// Track pending "bubble ready" promises per tab, so agent can wait for content script to be ready.
const _pendingBubbleReady = new Map(); // Map<tabId, { resolve, timeout }>

function waitForBubbleReady(tabId, timeoutMs) {
  // If already resolved for this tab, return immediately
  if (_pendingBubbleReady.has(tabId)) {
    const entry = _pendingBubbleReady.get(tabId);
    if (entry.resolved) {
      return Promise.resolve();
    }
    // Already waiting, return same promise
    return entry.promise;
  }

  let resolveFunc;
  const promise = new Promise((resolve) => {
    resolveFunc = resolve;
  });

  const timeout = setTimeout(() => {
    const entry = _pendingBubbleReady.get(tabId);
    if (entry && !entry.resolved) {
      entry.resolved = true;
      entry.resolve();
      log(`[TMDBG Banner] Bubble ready timeout for tab ${tabId} (${timeoutMs}ms)`);
    }
  }, timeoutMs);

  _pendingBubbleReady.set(tabId, { promise, resolve: resolveFunc, timeout, resolved: false });
  return promise;
}

function signalBubbleReady(tabId) {
  const entry = _pendingBubbleReady.get(tabId);
  if (entry && !entry.resolved) {
    entry.resolved = true;
    clearTimeout(entry.timeout);
    entry.resolve();
    log(`[TMDBG Banner] Bubble ready signal received for tab ${tabId}`);
  }
}

function clearBubbleReadyState(tabId) {
  const entry = _pendingBubbleReady.get(tabId);
  if (entry) {
    clearTimeout(entry.timeout);
    _pendingBubbleReady.delete(tabId);
  }
}

// Export for use in background.js runtime message handler
export { clearBubbleReadyState, signalBubbleReady };

function getSummaryBannerSendRetryDelaysMs() {
  try {
    const arr = SETTINGS?.summaryBanner?.sendRetryDelaysMs;
    if (Array.isArray(arr) && arr.length > 0) {
      return arr
        .map((v) => (typeof v === "number" ? v : Number(v)))
        .filter((n) => Number.isFinite(n) && n >= 0);
    }
  } catch (_) {}
  return [];
}

function isReceivingEndDoesNotExistError(err) {
  try {
    const msg = String(err && err.message ? err.message : err || "");
    return (
      msg.includes("Receiving end does not exist") ||
      msg.includes("Could not establish connection") ||
      msg.includes("receiving end does not exist")
    );
  } catch (_) {
    return false;
  }
}

async function sendBannerMessageWithRetry(tabId, payload, contextLabel) {
  const delays = getSummaryBannerSendRetryDelaysMs();
  const t0 = Date.now();

  // For displaySummary messages, add the base font size from TB settings
  let enrichedPayload = payload;
  if (payload?.command === "displaySummary") {
    const baseFontSizePx = await getBaseFontSizePx();
    enrichedPayload = { ...payload, baseFontSizePx };
    log(`[TMDBG Banner] Enriched displaySummary with baseFontSizePx=${baseFontSizePx}`);
  }

  for (let i = 0; i < Math.max(1, delays.length); i++) {
    const delayMs = delays[i] ?? 0;
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }

    const attempt = i + 1;
    const attemptLabel = `${contextLabel || "banner"}#${attempt}/${Math.max(1, delays.length)}`;
    try {
      const tAttempt = Date.now();
      await browser.tabs.sendMessage(tabId, enrichedPayload);
      log(
        `[TMDBG Banner] sendMessage ok ${attemptLabel} dtAttempt=${Date.now() - tAttempt}ms dtTotal=${Date.now() - t0}ms cmd=${enrichedPayload?.command}`
      );
      return { ok: true, attempts: attempt, dtMs: Date.now() - t0 };
    } catch (e) {
      const dtTotal = Date.now() - t0;
      const shouldRetry = isReceivingEndDoesNotExistError(e) && i < delays.length - 1;
      log(
        `[TMDBG Banner] sendMessage failed ${attemptLabel} dtTotal=${dtTotal}ms cmd=${enrichedPayload?.command} err=${e} retry=${shouldRetry}`,
        shouldRetry ? "warn" : "error"
      );
      if (!shouldRetry) {
        return { ok: false, attempts: attempt, dtMs: dtTotal, error: String(e) };
      }
    }
  }

  return { ok: false, attempts: Math.max(1, delays.length), dtMs: Date.now() - t0, error: "exhausted" };
}

async function processVisibleMessages(tab, messages) {
  log(`Processing ${messages.length} visible messages for tab ${tab.id}.`);

  // Skip banner display if multiple messages are selected since there's no message preview pane,
  // or when the user turned "Show AI Summaries" off (Settings → Appearance, #34). The preference
  // is DISPLAY only: summaries are still generated, cached and action-tagged below.
  const showAiSummaries = await getShowAiSummariesEnabled();
  const shouldShowBanner = messages.length === 1 && showAiSummaries;
  const bannerSkipReason = !showAiSummaries ? "summaries-hidden" : "multi-select";
  let _bannerDisplayedFromCache = false;

  // If we are not going to show the summary banner UI, tell the display gate not to wait for it.
  // This prevents the preview from staying hidden in cases like multi-select or summaries hidden.
  // Sent through the same bounded retry the banner itself uses: both onMessagesDisplayed
  // listeners fire on one event, and this send can otherwise land before the theme side has
  // injected messageDisplayGate.js ("Receiving end does not exist"), leaving the preview
  // blank until the gate's own timeout. In multi-select there is no preview pane, so the
  // retries are wasted but bounded.
  if (!shouldShowBanner) {
    try {
      await sendBannerMessageWithRetry(
        tab.id,
        { command: "tm-gate-summary-disabled" },
        `${bannerSkipReason}:tm-gate-summary-disabled`
      );
    } catch (e) {
      log(`[TMDBG Banner] tm-gate-summary-disabled (${bannerSkipReason}) threw: ${e}`, "warn");
    }
  }

  // Step 1: Wait for theme scripts to be ready, check cache (fast local IDB),
  // then open the gate with either cached content or the "Analyzing…" spinner.
  // Auth check runs AFTER the gate is open so it never blocks the preview.
  // Note: Banner injection is handled by theme/background.js
  if (shouldShowBanner) {
    // Wait for the summary bubble content script to signal it's ready to receive messages.
    // This avoids the "Receiving end does not exist" race condition.
    const bubbleReadyTimeoutMs = SETTINGS?.summaryBanner?.bubbleReadyTimeoutMs ?? 200;
    clearBubbleReadyState(tab.id); // Clear any stale state from previous message
    const tWaitStart = Date.now();
    await waitForBubbleReady(tab.id, bubbleReadyTimeoutMs);
    log(`[TMDBG Banner] Bubble ready wait done tab=${tab.id} dt=${Date.now() - tWaitStart}ms`);

    // Cache check first (fast local IDB, no auth needed).
    // Cache HIT → displaySummary (gate opens with content, no spinner flash).
    // Cache MISS → summaryProcessing (gate opens with spinner, LLM updates later).
    try {
      const tCacheStart = Date.now();
      const firstMessage = messages[0];
      // Shown: decoded from the summary's own entries.
      const cached = await decodedSummary(await getSummary(firstMessage, false, true)); // cache only
      log(`[TMDBG Banner] cacheOnly getSummary done tab=${tab.id} dt=${Date.now() - tCacheStart}ms`);
      const hasCachedContent =
        !!cached &&
        (Boolean(cached.blurb && String(cached.blurb).trim()) ||
          Boolean(cached.todos && String(cached.todos).trim()) ||
          Boolean(cached.detailed && String(cached.detailed).trim()));

      if (hasCachedContent) {
        log(
          `[TMDBG Banner] Cache HIT: sending displaySummary immediately for tab ${tab.id}`
        );
        _bannerDisplayedFromCache = true;
        await sendBannerMessageWithRetry(
          tab.id,
          {
            command: "displaySummary",
            blurb: cached.blurb || "",
            todos: cached.todos || "",
          },
          "cacheFirst:displaySummary"
        );
      } else {
        // Cache MISS: show spinner immediately so the gate opens.
        // LLM/device sync call will replace it with actual content later.
        log(`[TMDBG Banner] Cache MISS: sending summaryProcessing for tab ${tab.id}`);
        await sendBannerMessageWithRetry(
          tab.id,
          { command: "summaryProcessing" },
          "cacheMiss:summaryProcessing"
        );
      }
    } catch (e) {
      log(`[TMDBG Banner] Cache check failed; sending summaryProcessing: ${e}`, "warn");
      await sendBannerMessageWithRetry(
        tab.id,
        { command: "summaryProcessing" },
        "cacheCheck:summaryProcessing:catch"
      );
    }

    // Auth check AFTER the gate is open — never blocks the preview.
    const accessToken = await getAccessToken();
    if (!accessToken) {
      log(`[TMDBG Banner] User not logged in, showing signin prompt in bubble for tab ${tab.id}`);
      const notLoggedInMessage = SETTINGS?.summaryBanner?.notLoggedInMessage || "Not logged in, please signin from the toolbar menu on the top-right";
      await sendBannerMessageWithRetry(
        tab.id,
        { command: "displaySummary", blurb: notLoggedInMessage, todos: "", isWarning: true },
        "notLoggedIn:displaySummary"
      );
      return; // Skip further processing when not logged in
    }
  }

  try {
    // Determine internal/self-sent messages (we still want summaries for them, but we do NOT want to apply action tags).
    const internalById = new Map(); // Map<number, boolean>
    try {
      await Promise.all(messages.map(async (msg) => {
        try {
          const internal = await isInternalSender(msg);
          internalById.set(msg.id, internal);
          try {
            if (SETTINGS?.actionTagging?.debugTagRace?.enabled === true) {
              log(
                `[TMDBG TagRace] summary internalCheck id=${msg?.id} internal=${internal} author="${msg?.author || ""}" subject="${msg?.subject || ""}"`
              );
            }
          } catch (_) {}
        } catch (_) {
          internalById.set(msg.id, false);
        }
      }));
    } catch (_) {}

    // No tag/action-cache cleanup for internal/self-sent messages.
    // Invariant is enforced at the source: we do not store action cache for internal messages.

    // Step 2: Fetch all summaries in parallel.
    const summaryPromises = messages.map((msg) => getSummary(msg));
    const summaries = (await Promise.all(summaryPromises)).filter(
      (s) => s !== null
    );

    if (summaries.length === 0) {
      log("No summaries could be fetched for the visible messages.");
      // Note: summaryError is not handled by banner script, so this will fail silently
      browser.tabs
        .sendMessage(tab.id, {
          command: "summaryError",
          message: "Could not retrieve email summary.",
        })
        .catch(() => {
          // Expected to fail - banner doesn't handle summaryError
        });
      return;
    }

    log(`Fetched ${summaries.length} summaries. Updating bubble immediately, then fetching actions.`);

    // Step 3: Update the bubble immediately with summary content (don't wait for actions).
    // This ensures the spinner → content transition happens as soon as summary data is available.
    if (shouldShowBanner) {
      const firstMessage = messages[0];
      const firstMessageKey = await getUniqueMessageKey(firstMessage);
      // Shown: decoded from the summary's own entries.
      const summaryForBanner = await decodedSummary(summaries.find((s) => s.id === firstMessageKey));

      if (summaryForBanner) {
        if (_bannerDisplayedFromCache) {
          log(`[TMDBG Banner] Cache-first banner already displayed; sending displaySummary again for consistency`);
        }
        await sendBannerMessageWithRetry(
          tab.id,
          {
            command: "displaySummary",
            blurb: summaryForBanner.blurb,
            todos: summaryForBanner.todos || "",
          },
          "summary:displaySummary"
        );
      } else {
        log(`Could not find summary for the first message to display in banner.`);
        browser.tabs
          .sendMessage(tab.id, {
            command: "summaryError",
            message: "Could not determine summary.",
          })
          .catch(() => {
            // Expected to fail - banner doesn't handle summaryError
          });
      }
    }

    // Step 4: Fetch actions (does not block bubble — summary already displayed above).
    const actions = {};
    const externalMessages = messages.filter((m) => !internalById.get(m.id));
    if (externalMessages.length === 0) {
      log(`[TMDBG Actions] Skipping action generation/tagging: all visible messages are internal/self-sent`);
    } else {
      await Promise.all(
        externalMessages.map(async (msg) => {
          const action = await getAction(msg);
          if (action) actions[await getUniqueMessageKey(msg)] = action;
        })
      );
    }
    log(`[TMDBG Actions] Local actions computed: ${JSON.stringify(actions)}`);

    // Only apply action tags to external messages. For internal/self-sent, we intentionally apply NO action tag
    // (not even tm_none) so "no tag applied" is preserved.
    if (externalMessages.length > 0) {
      await runThreadAggregation(externalMessages);
    }

    // Step 5: Run unified pipeline (cached). Dynamic import avoids static cycle.
    // Note that this will only generate reply as other steps are cached.
    try {
      const { enqueueProcessMessage } = await import("./messageProcessorQueue.js");
      const firstExternal = externalMessages[0] || null;
      if (firstExternal) {
        // Queue for persistent processing so offline/disruptions are retried.
        await enqueueProcessMessage(firstExternal, { isPriority: false, source: "summary:postAction" });
      } else {
        // No external messages selected; summaries already handled above.
      }
    } catch (e) {
      log(`[TMDBG Summary] Failed to run processMessage post-action: ${e}`);
    }
  } catch (e) {
    log(`FATAL: Error in processVisibleMessages: ${e}`, "error");
    // Let the user know something went wrong (only for single message with banner).
    if (shouldShowBanner) {
      // Note: summaryError is not handled by banner script, so this will fail silently
      browser.tabs
        .sendMessage(tab.id, {
          command: "summaryError",
          message: "An unexpected error occurred.",
        })
        .catch(() => {
          // Expected to fail - banner doesn't handle summaryError
        });
    }
  }
}

// Short-lived cache for privacy/device sync checks — avoids 2 storage.local reads per message display.
let _privacyDeviceSyncCache = null;
let _privacyDeviceSyncCacheTs = 0;
const PRIVACY_DEVICE_SYNC_CACHE_TTL_MS = 10000; // 10s

async function _getCachedPrivacyDeviceSync() {
  const now = Date.now();
  if (_privacyDeviceSyncCache && (now - _privacyDeviceSyncCacheTs) < PRIVACY_DEVICE_SYNC_CACHE_TTL_MS) {
    return _privacyDeviceSyncCache;
  }
  const [optOut, deviceSyncEnabled] = await Promise.all([
    getPrivacyOptOutAllAiEnabled(),
    isAutoEnabled(),
  ]);
  _privacyDeviceSyncCache = { optOut, deviceSyncEnabled };
  _privacyDeviceSyncCacheTs = now;
  return _privacyDeviceSyncCache;
}

async function onMessagesDisplayed(tab, messageList) {
  log(`[Summary] onMessagesDisplayed fired for tab ${tab.id}`);

  // Privacy gate: skip summary pipeline when both LLM backend (opt-out) AND device sync are off.
  // If device sync is enabled, we still run the pipeline so device sync cache hits can populate the bubble.
  try {
    const { optOut, deviceSyncEnabled } = await _getCachedPrivacyDeviceSync();
    if (optOut && !deviceSyncEnabled) {
      log(
        `[Summary] Both AI opt-out and device sync disabled; skipping summary pipeline and banner for tab ${tab.id}`,
        "warn"
      );
      // Tell the display gate not to wait for summary UI, otherwise preview may remain hidden.
      try {
        browser.tabs
          .sendMessage(tab.id, { command: "tm-gate-summary-disabled" })
          .catch((e) =>
            log(`[Summary] Failed to send tm-gate-summary-disabled (all-off) to tab ${tab.id}: ${e}`, "warn")
          );
      } catch (e) {
        log(`[Summary] tm-gate-summary-disabled (all-off) threw: ${e}`, "warn");
      }
      return;
    }
  } catch (e) {
    log(`[Summary] Privacy/device sync check failed in onMessagesDisplayed: ${e}`, "warn");
  }
  
  let messageArray;

  // The API provides a MessageList object which has a `messages` property containing the array.
  if (messageList && Array.isArray(messageList.messages)) {
    messageArray = messageList.messages;
    log(`[Summary] Found ${messageArray.length} messages in messageList`);
  } else {
    let details = "Not available";
    if (messageList) {
      try {
        details = `Keys: [${Object.keys(messageList).join(", ")}]`;
      } catch (e) {
        details = "Could not get keys.";
      }
    }
    log(
      `[Summary] onMessagesDisplayed fired but messageList.messages was not an array. Type: ${typeof messageList}. Details: ${details}`,
      "error"
    );
    return;
  }

  if (messageArray.length === 0) {
    log(`[Summary] No messages to process in tab ${tab.id}`);
    return; // Nothing to do.
  }

  // Check if messages are in the inbox folder - skip processing for archive, trash, etc.
  // This prevents wasteful API calls during email organization work
  const firstMessage = messageArray[0];
  const folder = firstMessage?.folder;
  const inInbox = isInboxFolder(folder);
  
  log(`[Summary] Folder check: name="${folder?.name}", type="${folder?.type}", path="${folder?.path}", isInbox=${inInbox}`);
  
  if (!inInbox) {
    log(`[Summary] Skipping processing - message not in inbox (folder: "${folder?.name}", type: "${folder?.type}")`);
    // We intentionally do not run summary/quote abstractions outside Inbox.
    // Tell the display gate not to wait for summary UI so the message preview remains visible.
    try {
      browser.tabs
        .sendMessage(tab.id, { command: "tm-gate-summary-disabled" })
        .catch((e) =>
          log(`[Summary] Failed to send tm-gate-summary-disabled (non-inbox) to tab ${tab.id}: ${e}`, "warn")
        );
    } catch (e) {
      log(`[Summary] tm-gate-summary-disabled (non-inbox) threw: ${e}`, "warn");
    }
    return;
  }

  // NOTE: We do NOT filter internal/self-sent messages here anymore.
  // We still want summaries/bubble for them, but we will skip action tag application later
  // inside processVisibleMessages().

  // Log details of each message for debugging
  messageArray.forEach((msg, idx) => {
    log(`[Summary] Message ${idx + 1}: id=${msg.id}, subject="${msg.subject}", author="${msg.author}"`);
  });

  log(`[Summary] Processing ${messageArray.length} visible messages in tab ${tab.id}`);

  // The new, unified logic for processing all visible messages.
  await processVisibleMessages(tab, messageArray);
  
  log(`[Summary] Completed processing visible messages in tab ${tab.id}`);
}

let _summaryDisplayListenerAttached = false;

function ensureSummaryDisplayListener() {
  if (_summaryDisplayListenerAttached) return;
  const event = globalThis.browser?.messageDisplay?.onMessagesDisplayed;
  if (!event?.addListener) return;
  try {
    event.addListener(onMessagesDisplayed);
    _summaryDisplayListenerAttached = true;
  } catch (e) {
    log(`[Summary] Failed to register onMessagesDisplayed: ${e}`, "warn");
  }
}

// Thunderbird can only wake a suspended background for listeners added while
// its scripts load; the later feature init retries if this early add failed.
ensureSummaryDisplayListener();

export function initSummaryFeatures() {
  ensureSummaryDisplayListener();
  log("Summary features initialized.");
  // Banner registration is now handled in theme/background.js
}

/**
 * Refreshes the summary bubble for the currently displayed message.
 * Called after signin to update the bubble from "not logged in" warning to actual summary.
 */
export async function refreshCurrentMessageSummary() {
  try {
    log("[Summary] refreshCurrentMessageSummary called - refreshing after signin");
    
    // Get the active mail tab
    const [activeMailTab] = await browser.mailTabs.query({ active: true });
    if (!activeMailTab) {
      log("[Summary] No active mail tab found for refresh");
      return;
    }
    
    // Get the tab ID (TB 145 MailTab uses tabId or id)
    const tabId = activeMailTab.tabId ?? activeMailTab.id;
    if (!tabId) {
      log("[Summary] Could not get tab ID from active mail tab");
      return;
    }
    
    // Get the tab object for passing to processVisibleMessages
    const tab = await browser.tabs.get(tabId);
    if (!tab) {
      log("[Summary] Could not get tab object for refresh");
      return;
    }
    
    // Get the selected messages
    const selection = await browser.mailTabs.getSelectedMessages(tabId);
    if (!selection || !selection.messages || selection.messages.length === 0) {
      log("[Summary] No messages selected in active mail tab");
      return;
    }
    
    log(`[Summary] Refreshing summary for ${selection.messages.length} message(s) in tab ${tabId}`);
    
    // Re-run the summary pipeline for the current message(s)
    await processVisibleMessages(tab, selection.messages);
    
    log("[Summary] Summary refresh complete");
  } catch (e) {
    log(`[Summary] refreshCurrentMessageSummary failed: ${e}`, "error");
  }
}
