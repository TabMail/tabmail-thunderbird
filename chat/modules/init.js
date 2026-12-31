/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// init.js – greet user and prime chat (persistent infinite chat)
// Thunderbird 145 MV3

import { SETTINGS } from "../../agent/modules/config.js";
import {
  getUserKBPrompt
} from "../../agent/modules/promptGenerator.js";
import {
  buildReminderList,
  formatRemindersForDisplay,
  getRandomReminders,
  reminderValues,
  remindersForRequest,
} from "../../agent/modules/reminderBuilder.js";
import { ctx } from "./context.js";
import { getUserName, streamText } from "./helpers.js";

import { buildInboxContext } from "../../agent/modules/inboxContext.js";
import { log } from "../../agent/modules/utils.js";

import { createNewAgentBubble } from "../chat.js";
import { awaitUserInput } from "./converse.js";
import { updateEmailCacheForMentions } from "./mentionAutocomplete.js";

import {
  loadTurns,
  loadMeta,
  saveMeta,
  changeTurns,
  turnsToLLMMessages,
  migrateFromSessions,
  generateTurnId,
  enforceBudget,
  indexTurnToFTS,
} from "./persistentChatStore.js";
import { shownSnapshots, storedSnapshot } from "./storedSnapshot.js";
import { decodedText } from "../../agent/modules/storedText.js";
import {
  initIdTranslation,
  mergeIdMapFromHeadless,
  collectTurnRefs,
  freeUnreferencedIds,
} from "./idTranslator.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const IDLE_THRESHOLD_MS = (SETTINGS.chat?.idleThresholdMinutes || 10) * 60 * 1000;
const LAZY_RENDER_VIEWPORT_TURNS = 10; // render this many turns first (visible viewport)

export async function initAndGreetUser() {
  // Step 1: Run one-time migration from session-based history
  try {
    await migrateFromSessions();
  } catch (e) {
    log(`[TMDBG Init] Migration failed (continuing): ${e}`, "warn");
  }

  // Step 2: Load persistent state
  const [persistedTurns, meta] = await Promise.all([
    loadTurns(),
    loadMeta(),
  ]);

  // Store on ctx for converse.js access (shared mutable references)
  ctx.persistedTurns = persistedTurns;
  ctx.chatMeta = meta;

  // Step 3: Initialize idTranslation from persistent storage (not reset)
  try {
    await initIdTranslation();
    log(`[TMDBG Init] Initialized idTranslation from persistent store`);
  } catch (e) {
    log(`[TMDBG Init] Failed to init idTranslation: ${e}`, "warn");
  }

  // Step 3b: One-time migration — compute _refs for the turns that have none
  try {
    const refsMigFlag = await browser.storage.local.get("chat_refs_migration_v1");
    if (!refsMigFlag["chat_refs_migration_v1"] && persistedTurns.length > 0) {
      log(`[TMDBG Init] Running refs migration for ${persistedTurns.length} turns`);
      for (const turn of persistedTurns) {
        turn._refs ??= collectTurnRefs(turn);
      }
      await changeTurns({ update: persistedTurns });
      await browser.storage.local.set({ "chat_refs_migration_v1": Date.now() });
      log(`[TMDBG Init] Refs migration complete`);
    }
  } catch (e) {
    log(`[TMDBG Init] Refs migration failed (non-fatal): ${e}`, "warn");
  }

  // Step 3c: Drop trailing greetings and the turns over the budget
  const returning = persistedTurns.length > 0;
  const evictedCount = await _trimStoredTurns(persistedTurns);

  // Step 3d: The id map keeps only the stored turns' references. Turns removed
  // elsewhere (Chat History's Delete Old or Clear All, including one done while
  // a window was open and saved its map afterwards) release theirs here. It runs
  // after step 3b gives older turns their references and before anything hands
  // out an id (step 5's reminders), so it never frees an id still in use.
  freeUnreferencedIds(persistedTurns);

  // Step 4: Build inbox context and user name (needed for both returning and first-time)
  const [inboxContextJson, userName] = await Promise.all([
    buildInboxContext(),
    getUserName(),
  ]);

  let total = 0,
    countArchive = 0,
    countDelete = 0,
    countReply = 0;
  try {
    const inboxItems = JSON.parse(inboxContextJson);
    if (Array.isArray(inboxItems)) {
      total = inboxItems.length;
      inboxItems.forEach((itm) => {
        switch ((itm.action || "").toLowerCase()) {
          case "archive":
            countArchive += 1;
            break;
          case "delete":
            countDelete += 1;
            break;
          case "reply":
            countReply += 1;
            break;
          default:
            break;
        }
      });

      // Update email cache for @ mention autocomplete
      try {
        await updateEmailCacheForMentions(inboxItems);
        log(`[TMDBG Init] Updated email cache for mentions: ${inboxItems.length} emails`);
      } catch (e) {
        log(`[TMDBG Init] Failed to update email cache for mentions: ${e}`, "warn");
      }
    }
  } catch (e) {
    log(`[TMDBG Init] Failed to parse inboxContextJson: ${e}`, "error");
  }

  // Step 5: Build fresh system prompt (always use latest KB, reminders)
  const systemMessage = await _buildSystemMessage(userName);

  // Step 6: Branch — returning user (has turns) or first time
  if (returning) {
    await _initReturningUser(persistedTurns, meta, systemMessage, userName, evictedCount);
  } else {
    await _initFirstTimeUser(meta, systemMessage, userName, {
      total, countArchive, countDelete, countReply,
    });
  }

  // Step 7: Decide pending suggestion
  try {
    ctx.pendingSuggestion = "anything urgent?";
    if (window.tmShowSuggestion) window.tmShowSuggestion();
  } catch (_) {}

  awaitUserInput();
}

// ---------------------------------------------------------------------------
// Returning user: rebuild conversation from persistent turns
// ---------------------------------------------------------------------------

// Remove turns this window dropped from its copy at load from the stored turns too.
async function _removeStoredTurns(turns) {
  try {
    await changeTurns({ remove: turns.map(t => t._id) });
  } catch (e) {
    log(`[TMDBG Init] Failed to remove ${turns.length} stored turn(s): ${e}`, "warn");
  }
}

// Bring the stored turns to what the window starts with. Returns how many the budget dropped.
async function _trimStoredTurns(persistedTurns) {
  // Strip trailing nudges (welcome_back/proactive) and deduplicate session_breaks.
  // Session_break is NEVER fully stripped — exactly one is preserved if any exist.
  // Nudges are always stripped (a fresh one is inserted below).
  // Handles any interleaving order (e.g. session_break, welcome_back, session_break).
  const trailingSpecial = [];
  while (persistedTurns.length > 0) {
    const last = persistedTurns[persistedTurns.length - 1];
    if (last._type === "welcome_back" || last._type === "proactive" || last._type === "session_break") {
      trailingSpecial.push(persistedTurns.pop());
    } else {
      break;
    }
  }
  const keptBreak = trailingSpecial.find(t => t._type === "session_break");
  const strippedNudges = trailingSpecial.filter(t => t._type !== "session_break");
  const extraBreaks = trailingSpecial.filter(t => t._type === "session_break").slice(1);
  const strippedCount = strippedNudges.length + extraBreaks.length;
  // Re-add exactly one session_break (the most recent one found)
  if (keptBreak) persistedTurns.push(keptBreak);
  if (strippedCount > 0) {
    log(`[TMDBG Init] Stripped ${strippedNudges.length} trailing nudge(s) and ${extraBreaks.length} extra session_break(s)`);
    await _removeStoredTurns([...strippedNudges, ...extraBreaks]);
  }

  // Enforce budget on load
  const evictedOnLoad = enforceBudget(persistedTurns);
  if (evictedOnLoad.length > 0) {
    log(`[TMDBG Init] Budget enforcement on load evicted ${evictedOnLoad.length} turns`);
    await _removeStoredTurns(evictedOnLoad);
  }
  return evictedOnLoad.length;
}

async function _initReturningUser(persistedTurns, meta, systemMessage, userName, evictedCount) {
  log(`[TMDBG Init] Returning user: ${persistedTurns.length} persisted turns, lastActivity=${meta.lastActivityTs}`);

  // Build agentConverseMessages: system prompt + all persisted turns
  // (KB filtering happens JIT in converse.js before each send)
  const llmTurns = await turnsToLLMMessages(persistedTurns);
  ctx.agentConverseMessages = [systemMessage, ...llmTurns];
  ctx.greetedUser = true;

  // Lazy render: render bottom (viewport) first, then older turns above
  const chatContainer = document.getElementById("chat-container");
  const totalTurns = persistedTurns.length;
  const splitIdx = Math.max(0, totalTurns - LAZY_RENDER_VIEWPORT_TURNS);

  // Truncation indicator — shown only when budget eviction actually removed turns
  const truncationIndicator = document.createElement("div");
  truncationIndicator.className = "history-truncated";
  truncationIndicator.id = "history-truncated-indicator";
  truncationIndicator.textContent = "Earlier messages truncated";
  truncationIndicator.style.display = evictedCount > 0 ? "" : "none";
  if (chatContainer) chatContainer.prepend(truncationIndicator);

  // First pass: render visible viewport turns (last N) synchronously to avoid flash.
  // _renderTurnSync places all elements in the DOM in a single JS frame — browser
  // repaints only after we've scrolled to bottom, so no top-to-bottom flash.
  // Each stored turn's snapshot holds ids: decoded before anything is painted, so no id shows on first paint.
  const shown = await shownSnapshots(persistedTurns);
  const viewportTurns = persistedTurns.slice(splitIdx);
  for (const turn of viewportTurns) {
    _renderTurnSync(turn, chatContainer, null, shown); // null beforeNode = append at end
  }

  // Scroll to bottom before browser repaints
  if (chatContainer) {
    chatContainer.scrollTop = chatContainer.scrollHeight;
  }

  // Second pass: render older turns above (lazy, via requestIdleCallback)
  if (splitIdx > 0) {
    const olderTurns = persistedTurns.slice(0, splitIdx);
    const renderOlder = () => {
      // Insert older turns before the viewport turns
      const firstViewportElement = chatContainer?.children[1]; // [0] is truncation indicator
      for (const turn of olderTurns) {
        _renderTurnSync(turn, chatContainer, firstViewportElement, shown);
      }
      // Re-apply grey-out after lazy-rendered turns are in the DOM
      _applySessionGreyOut();
      log(`[TMDBG Init] Lazy-rendered ${olderTurns.length} older turns`);
    };

    if (typeof requestIdleCallback === "function") {
      requestIdleCallback(renderOlder);
    } else {
      setTimeout(renderOlder, 100);
    }
  }

  // Apply grey-out for existing session_break markers from prior sessions
  // (before potentially inserting a new one below)
  _applySessionGreyOut();

  // Check for pending proactive message (arrives regardless of idle state)
  let proactiveText = null;
  let proactiveValues = [];
  try {
    const { consumePendingProactiveMessage } = await import("../../agent/modules/proactiveCheckin.js");
    const proactiveData = await consumePendingProactiveMessage();
    if (proactiveData?.message) {
      let text = proactiveData.message;
      if (Array.isArray(proactiveData.idMapEntries) && proactiveData.idMapEntries.length > 0) {
        try {
          text = mergeIdMapFromHeadless(proactiveData.idMapEntries, text);
          log(`[TMDBG Init] Merged ${proactiveData.idMapEntries.length} idMap entries from proactive session`);
        } catch (e) {
          log(`[TMDBG Init] Failed to merge proactive idMap: ${e}`, "warn");
        }
      }
      proactiveText = text;
      proactiveValues = proactiveData.values ?? [];
      log(`[TMDBG Init] Pending proactive message found (${proactiveText.length} chars)`);
    }
  } catch (e) {
    log(`[TMDBG Init] Failed to check proactive message: ${e}`, "warn");
  }

  // Check if the last turn is a task_result BEFORE inserting session_break.
  // If it is, skip both session_break and welcome-back — the task result should
  // be the last visible thing the user sees on chat open.
  const lastTurn = ctx.persistedTurns?.length > 0 ? ctx.persistedTurns[ctx.persistedTurns.length - 1] : null;
  const lastTurnIsTask = lastTurn?._type === "task_result";

  if (!lastTurnIsTask) {
    // Normal flow: insert session_break on page load (reload/restart = session boundary).
    // Duplicate guard inside _insertSessionBreak prevents back-to-back duplicates.
    await _insertSessionBreak(meta);
  }

  // Always insert nudge on page load — proactive takes priority over welcome-back
  // But skip if the last turn is a task_result (let the user see the result)
  if (lastTurnIsTask) {
    log(`[TMDBG Init] Skipping welcome-back — last turn is task_result`);
  } else if (proactiveText) {
    await _insertNudge(meta, proactiveText, "proactive", proactiveValues);
  } else {
    const welcome = await _welcomeBackText(userName);
    await _insertNudge(meta, welcome.text, "welcome_back", welcome.values);
  }

  const idleMs = Date.now() - (meta.lastActivityTs || 0);
  log(`[TMDBG Init] Returning user init complete (${persistedTurns.length} turns, idle=${Math.round(idleMs / 60000)}min)`);
}

// ---------------------------------------------------------------------------
// First-time user: standard greeting flow
// ---------------------------------------------------------------------------

async function _initFirstTimeUser(meta, systemMessage, userName, inboxCounts) {
  log(`[TMDBG Init] First-time user`);

  // Check for pending proactive check-in message
  let proactiveMessage = null;
  let proactiveValues = [];
  try {
    const { consumePendingProactiveMessage } = await import("../../agent/modules/proactiveCheckin.js");
    const proactiveData = await consumePendingProactiveMessage();
    if (proactiveData?.message) {
      // Restore idMap from headless session
      if (Array.isArray(proactiveData.idMapEntries) && proactiveData.idMapEntries.length > 0) {
        try {
          const { restoreIdMap } = await import("./idTranslator.js");
          restoreIdMap(proactiveData.idMapEntries);
          log(`[TMDBG Init] Restored idMap with ${proactiveData.idMapEntries.length} entries from proactive session`);
        } catch (e) {
          log(`[TMDBG Init] Failed to restore proactive idMap: ${e}`, "warn");
        }
      }
      proactiveMessage = proactiveData.message;
      proactiveValues = proactiveData.values ?? [];
      log(`[TMDBG Init] Pending proactive message found (${proactiveMessage.length} chars)`);
    }
  } catch (e) {
    log(`[TMDBG Init] Failed to check proactive message: ${e}`, "warn");
  }

  // `displayText` is the greeting as stored: a reminder in it is its stored text (ids in place), with `greetingValues`.
  let displayText = "";
  let greetingValues = [];
  let isProactiveBubble = false;

  if (proactiveMessage) {
    displayText = proactiveMessage;
    greetingValues = Array.isArray(proactiveValues) ? proactiveValues : [];
    isProactiveBubble = true;
    ctx.greetedUser = true;
  } else if (!ctx.greetedUser) {
    const { total, countArchive, countDelete, countReply } = inboxCounts;
    const greetingParts = [
      `Hello ${userName},\n\n`,
      `You currently have a total of ${total} emails, with ${countArchive} marked for archiving, `,
      `${countDelete} marked for deletion, and ${countReply} marked for replying.\n\n`,
    ];

    // Add reminders if available and enabled
    if (SETTINGS.reminderGeneration?.showInChat) {
      try {
        const stored = await browser.storage.local.get({
          maxRemindersToShow: SETTINGS.reminderGeneration?.maxRemindersToShow || 2,
        });
        const maxReminders = stored.maxRemindersToShow || 2;

        const reminderData = await getRandomReminders(maxReminders);
        if (reminderData?.reminders?.length > 0) {
          const listed = _storedReminderLines(reminderData.reminders);
          greetingValues = listed.values;
          greetingParts.push(listed.text);
          log(`[TMDBG Init] Showing ${reminderData.reminders.length} reminders`);
        }
      } catch (e) {
        log(`[TMDBG Init] Failed to get reminders: ${e}`, "warn");
      }
    }

    greetingParts.push("What would you like to do next?");
    displayText = greetingParts.join("");
    ctx.greetedUser = true;
  } else {
    displayText = "What would you like to do next?";
  }

  // Render greeting bubble
  const agentBubble = await createNewAgentBubble("");
  agentBubble.classList.remove("loading");
  if (isProactiveBubble) {
    agentBubble.classList.add("proactive-message");
  }
  const shownText = await decodedText(displayText, greetingValues);
  streamText(agentBubble, shownText);

  // Initialize agentConverseMessages with system prompt + greeting
  ctx.agentConverseMessages = [systemMessage];
  if (displayText && ctx.greetedUser) {
    ctx.agentConverseMessages.push({
      role: "assistant",
      content: shownText,
    });
  }

  // Persist greeting as first turn: stored as built, with its entries
  const greetingTurn = {
    role: "assistant",
    content: displayText,
    // Always written, [] when empty: a turn with no `values` is left out of the model's context (sendableTurn).
    values: greetingValues,
    _id: generateTurnId(),
    _ts: Date.now(),
    _type: isProactiveBubble ? "proactive" : "greeting",
    _chars: displayText.length,
  };

  // Generate rendered HTML snapshot for persistence, from the stored text: shown decoded (storedSnapshot.js)
  try {
    greetingTurn._rendered = await storedSnapshot(displayText);
  } catch (e) {
    log(`[TMDBG Init] Failed to generate greeting snapshot: ${e}`, "warn");
  }

  greetingTurn._refs = collectTurnRefs(greetingTurn);

  ctx.persistedTurns.push(greetingTurn);
  meta.lastActivityTs = Date.now();
  saveMeta(meta);

  try {
    await changeTurns({ append: [greetingTurn] });
    log(`[TMDBG Init] Persisted greeting turn`);
  } catch (e) {
    log(`[TMDBG Init] Failed to persist greeting turn: ${e}`, "warn");
  }

  // Index greeting to FTS so it's immediately searchable (fire-and-forget)
  indexTurnToFTS(null, greetingTurn).catch(e =>
    log(`[TMDBG Init] FTS indexing of greeting failed (non-fatal): ${e}`, "warn")
  );

  // Proactive message: use default placeholder
  if (isProactiveBubble) {
    ctx.pendingSuggestion = "";
  }

  log(`[TMDBG Init] First-time user init complete`);
}

// ---------------------------------------------------------------------------
// Build fresh system message (always latest KB, reminders, no recent_chat_history)
// ---------------------------------------------------------------------------

async function _buildSystemMessage(userName) {
  let userKBContent = "";
  try {
    userKBContent = await getUserKBPrompt();
    log(`[TabMail KB] Loaded user KB content (${userKBContent.text.length} chars) for conversation.`, 'debug');
  } catch (e) {
    log(`[TabMail KB] Failed to load user KB content: ${e}`, "warn");
  }

  // The list as a tree whose texts are encoded texts with their own entries (`remindersForRequest`); the request
  // filter sends it serialized.
  let remindersJson = "";
  try {
    const { reminders } = await buildReminderList();
    if (reminders && reminders.length > 0) {
      let translatedReminders = reminders;
      try {
        const { processToolResultTBtoLLM } = await import("./idTranslator.js");
        translatedReminders = processToolResultTBtoLLM(reminders);
        log(`[TabMail Reminders] Applied ID translation to ${reminders.length} reminders`, 'debug');
      } catch (e) {
        log(`[TabMail Reminders] ID translation failed, using original reminders: ${e}`, "warn");
      }
      remindersJson = remindersForRequest(reminders, translatedReminders);
      log(`[TabMail Reminders] Loaded ${reminders.length} reminders for agent context.`, 'debug');
    }
  } catch (e) {
    log(`[TabMail Reminders] Failed to load reminders: ${e}`, "warn");
  }

  // No recent_chat_history — historical turns ARE the actual conversation messages now
  return {
    role: "system",
    content: "system_prompt_agent",
    user_name: userName,
    user_kb_content: userKBContent,
    user_reminders_json: remindersJson,
    recent_chat_history: "", // empty — backend will skip this section
  };
}

// ---------------------------------------------------------------------------
// Session break: hidden boundary marker for idle-based grey-out
// ---------------------------------------------------------------------------

/**
 * Insert a session_break turn into persisted history. This is the boundary
 * marker used to determine where to grey out old messages. The turn is:
 * - Persisted immediately (not ephemeral like nudges)
 * - Sent to the LLM as an assistant message (via turnsToLLMMessages)
 * - NOT rendered as a visible DOM element (_renderTurnSync skips it)
 * Guards against duplicate: skips if last persisted turn is already session_break.
 */
async function _insertSessionBreak(meta) {
  // Read for the KB refinement below before the break is stored: storing it lets
  // the store trim the session that ended. From the store, not this window's copy,
  // which can still hold turns the user deleted in Chat History. Nothing may be
  // awaited between the duplicate check and the push.
  const turnsBeforeBreak = await loadTurns();

  const turns = ctx.persistedTurns;
  if (turns.length > 0 && turns[turns.length - 1]._type === "session_break") {
    log(`[TMDBG Init] Skipping session_break (last turn is already session_break)`);
    return;
  }

  // A new session filters with a new context: its first turn makes one.
  ctx.privacySession = null;

  const content = "User idled, chat session likely discontinued and new session started";
  const breakTurn = {
    role: "assistant",
    content,
    _id: generateTurnId(),
    _ts: Date.now(),
    _type: "session_break",
    _chars: 0, // structural metadata — free from char budget
  };

  // Persist immediately (must survive page reloads to serve as grey boundary)
  turns.push(breakTurn);
  let stored = true;
  try {
    await changeTurns({ append: [breakTurn] });
  } catch (e) {
    stored = false;
    log(`[TMDBG Init] Failed to persist session_break: ${e}`, "warn");
  }

  // Add to agentConverseMessages so LLM sees the session break
  ctx.agentConverseMessages.push({
    role: "assistant",
    content,
  });

  meta.lastActivityTs = Date.now();
  saveMeta(meta);

  log(`[TMDBG Init] Inserted session_break turn (${stored ? "persisted" : "not persisted"})`);

  // Session boundary is the correct trigger for KB refinement — matches iOS's
  // idle-expiry model. Fire-and-forget; periodicKbUpdate guards internally
  // (min exchanges, cooldown). Only reached when a new break was actually
  // inserted (duplicate guard above early-returns on back-to-back calls).
  try {
    import("../../agent/modules/knowledgebase.js").then(({ periodicKbUpdate }) => {
      periodicKbUpdate(turnsBeforeBreak, meta).catch(e => {
        log(`[TMDBG Init] Session-end KB refinement failed (non-fatal): ${e}`, "warn");
      });
    }).catch(() => {});
  } catch (_) {}
}

// ---------------------------------------------------------------------------
// Grey-out: apply history-pre-welcome based on last session_break position
// ---------------------------------------------------------------------------

/**
 * Apply grey-out to DOM elements for turns that precede the last session_break
 * in persisted history. Uses data-turn-id attributes on rendered rows for
 * robust targeting regardless of lazy render timing. Idempotent — safe to call
 * multiple times (adding an existing class is a no-op).
 */
function _applySessionGreyOut() {
  const chatContainer = document.getElementById("chat-container");
  if (!chatContainer) return;

  const turns = ctx.persistedTurns;

  // Find the _id of the last session_break
  let breakTurnId = null;
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i]._type === "session_break") {
      breakTurnId = turns[i]._id;
      break;
    }
  }

  if (!breakTurnId) return; // no session_break → no greying

  // Build set of turn IDs that are BEFORE the session_break
  const greyTurnIds = new Set();
  for (const turn of turns) {
    if (turn._id === breakTurnId) break;
    if (turn._id) greyTurnIds.add(turn._id);
  }

  // Apply to DOM elements tagged with data-turn-id
  let greyedCount = 0;
  for (const child of chatContainer.children) {
    const turnId = child.getAttribute("data-turn-id");
    if (turnId && greyTurnIds.has(turnId)) {
      child.classList.add("history-pre-welcome");
      greyedCount++;
    }
  }

  if (greyedCount > 0) {
    log(`[TMDBG Init] Applied session grey-out: ${greyedCount} elements greyed (breakId=${breakTurnId})`);
  }
}

// ---------------------------------------------------------------------------
// Welcome-back greeting (inserted after idle period)
// ---------------------------------------------------------------------------

/**
 * Insert a nudge (welcome_back or proactive) into the conversation.
 * Nudges are rendered to DOM and added to agentConverseMessages immediately, but
 * NOT persisted to chat_turns yet. They become persisted only when the user sends
 * their next message (via consumePendingNudge in converse.js). This prevents
 * trailing nudges from accumulating in storage across window opens.
 * If a previous nudge exists in this session, it is replaced.
 * Guarded by _nudgeInProgress lock to prevent async race conditions.
 */
let _nudgeInProgress = false;
let _currentNudgeDOMRow = null; // Track current nudge's DOM element for replacement
let _pendingNudgeTurn = null; // Nudge turn waiting to be persisted on next user message
async function _insertNudge(meta, text, type, values = []) {
  if (_nudgeInProgress) {
    log(`[TMDBG Init] Skipping ${type} nudge (another nudge already in progress)`);
    return;
  }
  _nudgeInProgress = true;
  try {
    log(`[TMDBG Init] Inserting ${type} nudge (idle ${Math.round((Date.now() - meta.lastActivityTs) / 60000)} min)`);

    // Remove previous in-session nudge if one exists (e.g. repeated tab refocus)
    if (_currentNudgeDOMRow) {
      _currentNudgeDOMRow.remove();
      _currentNudgeDOMRow = null;
      _pendingNudgeTurn = null;
      // Pop the corresponding entry from agentConverseMessages
      if (ctx.agentConverseMessages.length > 1) {
        ctx.agentConverseMessages.pop();
      }
      log(`[TMDBG Init] Replaced previous in-session nudge`);
    }

    // `text` is stored AI text when it lists reminders: their stored texts (ids in place), with `values`. The turn
    // stores it so; the bubble, the window's messages and a relay get it decoded (`shown`).
    const entries = Array.isArray(values) ? values : [];
    const shown = await decodedText(text, entries);

    // Build the nudge turn object (not yet persisted — will be persisted when user
    // sends their next message, via consumePendingNudge())
    _pendingNudgeTurn = {
      role: "assistant",
      content: text,
      // Always written, [] when empty: a turn with no `values` is left out of the model's context (sendableTurn).
      values: entries,
      _id: generateTurnId(),
      _ts: Date.now(),
      _type: type,
      _chars: text.length,
    };

    // Generate rendered HTML snapshot for persistence (streamText is fire-and-forget,
    // so we generate _rendered directly), from the stored text: shown decoded (storedSnapshot.js)
    try {
      _pendingNudgeTurn._rendered = await storedSnapshot(text);
    } catch (e) {
      log(`[TMDBG Init] Failed to generate nudge snapshot: ${e}`, "warn");
    }

    // Add to agentConverseMessages
    ctx.agentConverseMessages.push({
      role: "assistant",
      content: shown,
    });

    // Render bubble
    const agentBubble = await createNewAgentBubble("");
    agentBubble.classList.remove("loading");
    if (type === "welcome_back") agentBubble.classList.add("welcome-back");
    if (type === "proactive") agentBubble.classList.add("proactive-message");
    streamText(agentBubble, shown);

    // Track the DOM row for future replacement
    _currentNudgeDOMRow = agentBubble.closest(".message-row") || agentBubble;

    // Grey-out is now handled by _applySessionGreyOut() based on session_break
    // markers in persisted turns — nudges no longer control greying directly.
    _applySessionGreyOut();

    meta.lastActivityTs = Date.now();
    saveMeta(meta);

    log(`[TMDBG Init] ${type} nudge inserted (ephemeral, not persisted)`);

    // Relay proactive nudges to ChatLink (WhatsApp) if enabled
    // Note: relayProactiveMessage checks storage directly, so no need for isChatLinkConnected()
    if (type === "proactive") {
      try {
        const { relayProactiveMessage } = await import("../../chatlink/modules/core.js");
        const relayed = await relayProactiveMessage(shown);
        if (relayed) {
          log(`[TMDBG Init] Proactive nudge relayed to ChatLink`);
        }
      } catch (e) {
        log(`[TMDBG Init] Failed to relay proactive nudge to ChatLink: ${e}`, "warn");
      }
    }
  } catch (e) {
    log(`[TMDBG Init] Failed to insert ${type} nudge: ${e}`, "error");
  } finally {
    _nudgeInProgress = false;
  }
}

/**
 * Insert a proactive nudge into the chat. Exported wrapper around _insertNudge
 * for use by chat.js's runtime message handler when a proactive check-in arrives
 * while the chat window is already open. This ensures the nudge system properly
 * replaces any existing welcome-back greeting.
 * @param {string} text - The proactive message text
 */
/**
 * Insert a task result bubble into the chat. Unlike nudges, task result bubbles
 * are PERMANENT — they are NOT replaced by subsequent welcome-back or proactive
 * messages. The turns are already stored by proactiveCheckin.js; this adds them
 * to this window's own copy only.
 */
export async function insertTaskResultBubble(text, taskTurns) {
  if (!ctx.chatMeta) {
    log(`[TMDBG Init] Cannot insert task result: no chatMeta`, "warn");
    return;
  }

  const result = Array.isArray(taskTurns) && taskTurns.find(t => t?._type === "task_result" && t._id);
  if (!result) {
    log(`[TMDBG Init] Cannot insert task result: missing persisted turn`, "warn");
    return;
  }
  if (ctx.persistedTurns.some(t => t._id === result._id)) return;

  // Merge synchronously before any await, so a repeated notification
  // recognizes the same result.
  const knownIds = new Set(ctx.persistedTurns.map(t => t._id));
  for (const turn of taskTurns) {
    if (!turn?._id || knownIds.has(turn._id)) continue;
    if (turn._type !== "session_break" && turn._type !== "task_result") continue;
    ctx.persistedTurns.push(turn);
    knownIds.add(turn._id);
  }
  enforceBudget(ctx.persistedTurns);

  log(`[TMDBG Init] Inserting task result bubble`);

  // Not added to agentConverseMessages: the next send rebuilds the history from the stored turns, where the result is.
  // A resumed turn's request carries no copy of it as fresh text.

  // Render the bubble with task-result styling (NOT set as _currentNudgeDOMRow — not replaceable).
  // Uses statically imported createNewAgentBubble and streamText — dynamic imports fail
  // in TB's sidebar module context.
  const agentBubble = await createNewAgentBubble("");
  agentBubble.classList.remove("loading");
  agentBubble.classList.add("task-result");
  streamText(agentBubble, text);

  log(`[TMDBG Init] Task result bubble inserted (${text.length} chars)`);
}

export async function insertProactiveNudge(text, values = []) {
  const meta = ctx.chatMeta;
  if (!meta) {
    log(`[TMDBG Init] Cannot insert proactive nudge: no chatMeta`, "warn");
    return;
  }
  await _insertNudge(meta, text, "proactive", values);
}

/**
 * Consume the pending nudge turn. Called from converse.js when the user sends
 * a message — at that point the nudge is no longer trailing and should be persisted.
 * Returns the nudge turn object (caller persists it), or null if none pending.
 */
export function consumePendingNudge() {
  const nudge = _pendingNudgeTurn;
  _pendingNudgeTurn = null;
  _currentNudgeDOMRow = null; // No longer replaceable once persisted
  return nudge;
}

// ---------------------------------------------------------------------------
// Render helpers for persisted turns
// ---------------------------------------------------------------------------


/**
 * Render a turn synchronously, inserting before a reference node (for lazy render). `shown`: the turns' snapshots as
 * shown, by turn (`shownSnapshots`).
 */
function _renderTurnSync(turn, container, beforeNode, shown) {
  try {
    if (!container) return;

    // session_break turns are invisible boundary markers — never render them
    if (turn._type === "session_break") return;

    if (turn._type === "separator") {
      const sep = document.createElement("div");
      sep.className = "topic-separator";
      if (turn._id) sep.setAttribute("data-turn-id", turn._id);
      sep.textContent = turn.content?.replace("--- ", "").replace(" ---", "") || "New topic";
      container.insertBefore(sep, beforeNode);
      return;
    }

    if (turn.role === "user") {
      const text = turn.user_message || turn.content || "";
      if (text) {
        // Create a simple user bubble without the full createNewUserBubble flow
        const row = document.createElement("div");
        row.className = "message-row user-row";
        if (turn._id) row.setAttribute("data-turn-id", turn._id);
        const bubble = document.createElement("div");
        bubble.className = "message user-message";
        if (turn._rendered) {
          // Use pre-rendered snapshot (resolves [Email](N) refs to readable text)
          bubble.innerHTML = turn._rendered;
          bubble.classList.add("history-static");
        } else {
          bubble.textContent = text;
        }
        row.appendChild(bubble);
        container.insertBefore(row, beforeNode);
      }
    } else if (turn.role === "assistant") {
      const row = document.createElement("div");
      row.className = "message-row agent-row";
      if (turn._id) row.setAttribute("data-turn-id", turn._id);
      const bubble = document.createElement("div");
      bubble.className = "message agent-message";
      if (turn._type === "proactive") bubble.classList.add("proactive-message");
      if (turn._type === "welcome_back") bubble.classList.add("welcome-back");
      if (turn._type === "task_result") bubble.classList.add("task-result");

      if (turn._rendered) {
        // Fast path: pre-rendered snapshot — non-clickable, no async, instant. Decoded from the turn's entries when
        // it has any (`shown`, storedSnapshot.js).
        bubble.innerHTML = shown?.get(turn) ?? turn._rendered;
        bubble.classList.add("history-static");
      } else {
        // Fallback: live render for turns without snapshot (pre-upgrade turns)
        bubble.textContent = turn.content || "";
        import("./markdown.js").then(({ renderMarkdown, attachSpecialLinkListeners }) =>
          renderMarkdown(turn.content || "").then(html => {
            bubble.innerHTML = html;
            attachSpecialLinkListeners(bubble);
          })
        ).catch(() => {});
      }

      row.appendChild(bubble);
      container.insertBefore(row, beforeNode);
    }
  } catch (e) {
    log(`[TMDBG Init] Failed to sync-render turn ${turn._id}: ${e}`, "warn");
  }
}

// ---------------------------------------------------------------------------
// Public helpers for chat.js (idle detection, new topic)
// ---------------------------------------------------------------------------

/**
 * Check if user has been idle beyond threshold and insert welcome-back greeting.
 * Called on visibilitychange (tab focus) from chat.js.
 * Inserts a session_break boundary marker before the visible welcome-back nudge.
 */
export async function checkAndInsertWelcomeBack() {
  const meta = ctx.chatMeta;
  if (!meta || !meta.lastActivityTs) return;
  const idleMs = Date.now() - meta.lastActivityTs;
  if (idleMs <= IDLE_THRESHOLD_MS) return;

  // Insert session_break first — persistent boundary marker for grey-out
  await _insertSessionBreak(meta);

  const userName = await getUserName();
  const welcome = await _welcomeBackText(userName);
  await _insertNudge(meta, welcome.text, "welcome_back", welcome.values);
}

/** The welcome-back text with a few reminders, as stored: the reminders' stored texts (ids in place), with their
 * entries (`values`). The nudge shows it decoded. */
async function _welcomeBackText(userName) {
  const parts = [`Welcome back ${userName}`];
  let values = [];
  if (SETTINGS.reminderGeneration?.showInChat) {
    try {
      const reminderData = await getRandomReminders(3);
      if (reminderData?.reminders?.length > 0) {
        const listed = _storedReminderLines(reminderData.reminders);
        values = listed.values;
        parts.push(`, a few reminders:\n\n${listed.text}\n\n`);
      } else {
        parts.push("!\n\n");
      }
    } catch (e) {
      parts.push("!\n\n");
    }
  } else {
    parts.push("!\n\n");
  }
  parts.push("What would you like to do?");
  return { text: parts.join(""), values };
}

/** `reminders` listed as a chat turn stores them: from their stored texts (ids in place), with the entries of each
 * (`reminderValues`, found by the list's own objects). */
function _storedReminderLines(reminders) {
  return { text: formatRemindersForDisplay(reminders), values: reminders.flatMap((reminder) => reminderValues(reminder)) };
}


