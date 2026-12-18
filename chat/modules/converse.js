/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// converse.js – handle user interaction that are related to user input
// Thunderbird 142 MV3

import { sendChat, sendChatLoop } from "../../agent/modules/llm.js";
import { TEXT_READER } from "../../agent/modules/privacyFilter/exchange.js";
import { bundledSessionContext, PRIVACY_REFUSED, PrivacyLoopScope, privacyRefusal, SESSION_RENEWED } from "../../agent/modules/privacyLoop.js";
import { log, saveChatLog, saveToolCallLog } from "../../agent/modules/utils.js";
import { appendSystemBubble, createNewAgentBubble } from "../chat.js";
import { executeToolByName, getToolActivityLabel, isServerSideTool, resetToolPaginationSessions } from "../tools/core.js";
import { CHAT_SETTINGS } from "./chatConfig.js";
import { ctx } from "./context.js";
import {
    formatTimestampForAgent,
    streamText
} from "./helpers.js";
import {
  appendTurn,
  changeTurns,
  filterAndConvertTurns,
  generateTurnId,
  indexTurnToFTS,
  saveThinking,
  saveMeta,
} from "./persistentChatStore.js";
import { cleanupEvictedIds, collectTurnRefs, registerTurnRefs, unregisterTurnRefs, processToolResultTBtoLLM } from "./idTranslator.js";
import { consumePendingNudge } from "./init.js";
import { getUserKBPrompt } from "../../agent/modules/promptGenerator.js";
import { buildReminderList } from "../../agent/modules/reminderBuilder.js";
import { getPrivacyOptOutAllAiEnabled, PRIVACY_OPT_OUT_ERROR_MESSAGE } from "./privacySettings.js";
import { finalizeToolGroup, isToolCollapseEnabled } from "./toolCollapse.js";
import { isChatLinkMessage, relayStatusMessage } from "../../chatlink/modules/core.js";
import { startFsmTimeout, clearFsmTimeout } from "../../chatlink/modules/fsm.js";

/**
 * Update context usage display for conversation-specific token tracking
 * @param {object} tokenUsage - Token usage information from LLM response
 */
function updateConversationTokenUsage(tokenUsage) {
  try {
    // Dispatch custom event for UI components to listen to
    const event = new CustomEvent("tokenUsageUpdated", {
      detail: tokenUsage,
    });
    window.dispatchEvent(event);

    log(
      `[Converse Token Usage] Updated: ${tokenUsage.total_tokens}/${tokenUsage.context_limit} tokens (${tokenUsage.usage_percentage}%)`
    );
  } catch (e) {
    log(
      `[Converse Token Usage] Failed to dispatch tokenUsageUpdated event: ${e}`,
      "warn"
    );
  }
}

export async function awaitUserInput() {
  // Enable the send button so that the user can send a message

  if (window.setChatMode) {
    window.setChatMode("send");
  }
  try {
    if (window.tmFocusInput) window.tmFocusInput();
    if (window.tmShowSuggestion) window.tmShowSuggestion();
    // Update retry button visibility based on canRetry state
    if (window.tmUpdateRetryVisibility) window.tmUpdateRetryVisibility();
  } catch (_) {}

  // Start FSM timeout for ChatLink sessions awaiting confirmation
  try {
    const pid = ctx.activePid || ctx.awaitingPid || 0;
    if (pid && isChatLinkMessage()) {
      startFsmTimeout(pid);
    }
  } catch (_) {}
}

/** What the chat shows when the privacy filter stopped a turn (a round or the answer), as iOS shows it: nothing of the
 * stopped part was sent or shown, and the turn's earlier tool actions stand. */
const PRIVACY_STOPPED_MESSAGE = "This answer was stopped to keep private details safe. Anything already done in this turn stands.";

/**
 * Retry the last user message after an error.
 * Removes the error bubble and resends the last message.
 */
/**
 * Resume a turn that was cut off in transit. Re-enters the tool loop from the
 * preserved conversation_state (carried in ctx.resumeState), so every completed
 * tool call and prior round's thinking is reused — nothing is re-executed and
 * the user's message is NOT re-sent. Reuses getAgentResponse's full machinery
 * (tool execution, bubbles, assistant-turn persistence).
 */
async function resumeInterruptedTurn() {
  const resume = ctx.resumeState;
  ctx.resumeState = null;

  // Remove the "Connection lost. Please retry later." system bubble (keep everything
  // else — the user message and any rendered tool bubbles stay).
  const container = document.getElementById("chat-container");
  if (container) {
    const systemBubbles = container.querySelectorAll(".system-message");
    if (systemBubbles.length > 0) {
      systemBubbles[systemBubbles.length - 1].remove();
    }
  }

  ctx.canRetry = false;
  if (window.tmUpdateRetryVisibility) window.tmUpdateRetryVisibility();

  log(`[TMDBG Converse] Resuming interrupted turn (has_state=${!!resume?.conversationState})`);
  // Continue from the saved conversation_state against the same canonical
  // message array used by the original turn, on the turn's own privacy chain: its
  // messages go as it sent them, and any appended since are filtered as new text.
  await getAgentResponse(ctx.agentConverseMessages, 0, null, resume?.conversationState || null, resume?.privacyLoop || null);
}

export async function retryLastMessage() {
  try {
    // RESUME path: a turn was cut off in transit and we kept the last good
    // conversation_state. Continue it from there — do NOT remove the user
    // message/turn, do NOT re-send. This is distinct from the re-send/fork
    // pathways below (which restart from the user message).
    if (ctx.resumeState) {
      await resumeInterruptedTurn();
      return;
    }

    const lastMessage = ctx.lastUserMessage;
    if (!lastMessage) {
      log(`[TMDBG Converse] No last message to retry`, "warn");
      return;
    }

    log(`[TMDBG Converse] Retrying last message: "${lastMessage}"`);

    // Remove the last system error bubble (the one with retry link)
    const container = document.getElementById("chat-container");
    if (container) {
      const systemBubbles = container.querySelectorAll(".system-message");
      if (systemBubbles.length > 0) {
        // Remove the last system bubble - when canRetry is true, this is always the error bubble
        const lastSystemBubble = systemBubbles[systemBubbles.length - 1];
        lastSystemBubble.remove();
        log(`[TMDBG Converse] Removed last system error bubble for retry`);
      }
    }

    // Remove the last user and system messages from agentConverseMessages
    const messages = ctx.agentConverseMessages;
    if (Array.isArray(messages) && messages.length > 0) {
      // Pop from the end: first any system message, then the user message
      while (messages.length > 0) {
        const last = messages[messages.length - 1];
        if (last.role === "system" || last.role === "user") {
          messages.pop();
          log(`[TMDBG Converse] Removed ${last.role} message from history for retry`);
          if (last.role === "user") break; // Stop after removing user message
        } else {
          break; // Don't remove assistant messages
        }
      }
    }

    // Remove last persisted user turn (system error turns are not persisted)
    try {
      if (ctx.persistedTurns?.length > 0) {
        const lastTurn = ctx.persistedTurns[ctx.persistedTurns.length - 1];
        if (lastTurn.role === "user") {
          unregisterTurnRefs(lastTurn);
          ctx.persistedTurns.pop();
          await changeTurns({ remove: [lastTurn._id] });
          log(`[TMDBG Converse] Removed last persisted user turn for retry`);
        }
      }
    } catch (e) {
      log(`[TMDBG Converse] Failed to cleanup persisted turns for retry: ${e}`, "warn");
    }

    // Clear retry state before re-sending
    ctx.canRetry = false;
    if (window.tmUpdateRetryVisibility) window.tmUpdateRetryVisibility();

    // Re-send the message
    await agentConverse(lastMessage);
  } catch (e) {
    log(`[TMDBG Converse] retryLastMessage failed: ${e}`, "error");
  }
}

// Expose retry function globally for UI access
window.tmRetryLastMessage = retryLastMessage;

export async function processUserInput(userText, options = {}) {
  // ChatLink source tracking - store source info in ctx for response routing
  const { source = "sidebar", replyTo, platform, platformChatId } = options;
  if (source === "chatlink") {
    ctx.chatLinkSource = { source, replyTo, platform, platformChatId };
  }

  // Determine pid early; pid>0 means this belongs to an FSM session
  const pid = ctx.awaitingPid || 0;

  // Clear any FSM timeout since user has responded
  try {
    if (pid) {
      clearFsmTimeout(pid);
    }
  } catch (_) {}

  // If pid is 0, this is a top-level conversation, simply head to
  // agentConverse with the txt message
  if (pid === 0) {
    await agentConverse(userText);
    return;
  }

  if (pid && ctx.fsmSessions && ctx.fsmSessions[pid]) {
    // Route exclusively to the pid-specific FSM session
    try {
      const sess = ctx.fsmSessions[pid];
      try {
        sess.fsmUserInput = userText;
      } catch (_) {}
      try {
        log(
          `[TMDBG Converse] Routed user input to FSM session pid=${pid} tool=${
            sess?.toolName || "tool"
          }`
        );
      } catch (_) {}
    } catch (e) {
      try {
        log(
          `[TMDBG Converse] Failed writing to FSM session pid=${pid}: ${e}`,
          "warn"
        );
      } catch (_) {}
    }
  } else {
    // Top-level conversation: keep using global histories
    ctx.rawUserTexts.push(userText);
    try {
      log(`[TMDBG Converse] Routed user input to top-level conversation`);
    } catch (_) {}
  }

  try {
    const listEl = document.querySelector(".email-selection-list");
    if (listEl) {
      listEl.querySelectorAll("input[type=checkbox]").forEach((cb) => {
        cb.disabled = true;
        cb.style.pointerEvents = "none";
      });
    }
  } catch {}

  if (window.setChatMode) window.setChatMode("stop");

  console.log(`[TMDBG Converse] Finished user input waiting (pid=${pid})`);

  if (pid && ctx.fsmSessions[pid]) {
    // Route to FSM planner for this pid if pid is non-zero (ie, not top-level conversation)
    ctx.state = "plan_next_action";
    // Attach pid for planner to use
    try {
      ctx.activePid = pid;
    } catch (_) {}
    try {
      const m = await import("../fsm/core.js");
      await m.executeAgentAction();
      try {
        log(
          `[TMDBG Converse] Awaited initial executeAgentAction for pid=${pid}`
        );
      } catch (_) {}
    } catch (e) {
      try {
        log(
          `[TMDBG Converse] executeAgentAction initial await failed for pid=${pid}: ${e}`,
          "error"
        );
      } catch (_) {}
    }
  }
}

// -------------------------------------------------------------
// agent_converse – free-form conversation loop using tools
// -------------------------------------------------------------
export async function agentConverse(userText) {
  try {
    // No context switching; converse uses persistent history
    if (!Array.isArray(ctx.agentConverseMessages)) {
      log(
        `[TMDBG Converse] Missing agentConverseMessages; init must create it.`,
        "error"
      );
      return;
    }

    // Persist pending nudge first (if any). Nudges are only persisted once the user
    // sends a message after them. Must happen BEFORE the JIT rebuild so the nudge
    // is included in the LLM context.
    try {
      const pendingNudge = consumePendingNudge();
      if (pendingNudge && ctx.persistedTurns && ctx.chatMeta) {
        pendingNudge._refs = collectTurnRefs(pendingNudge);
        registerTurnRefs(pendingNudge);
        const { evictedTurns: nudgeEvicted } = await appendTurn(pendingNudge, ctx.persistedTurns);
        if (nudgeEvicted?.length) {
          cleanupEvictedIds(nudgeEvicted);
          log(`[CONVERSE] Evicted ${nudgeEvicted.length} turns after nudge persist`);
        }
        log(`[CONVERSE] Persisted pending ${pendingNudge._type} nudge before user message`);
        // Index nudge to FTS so it appears in chat history (fire-and-forget)
        indexTurnToFTS(null, pendingNudge).catch(e =>
          log(`[CONVERSE] FTS indexing of nudge failed (non-fatal): ${e}`, "warn")
        );
      }
    } catch (e) {
      log(`[CONVERSE] Failed to persist pending nudge: ${e}`, "warn");
    }

    // JIT KB filter: rebuild agentConverseMessages from the stored turns,
    // dropping prior-session turns already distilled into KB
    const sysMsg = ctx.agentConverseMessages[0];
    const filtered = await filterAndConvertTurns(ctx.privacySession?.turnIds);
    ctx.agentConverseMessages = [sysMsg, ...filtered];
    const messages = ctx.agentConverseMessages;

    // Refresh KB and reminders on every turn (ensures fresh context for all users)
    try {
      const freshKB = (await getUserKBPrompt()) || "";
      if (freshKB !== sysMsg.user_kb_content) {
        sysMsg.user_kb_content = freshKB;
        log(`[TMDBG Converse] Refreshed KB content (${freshKB.length} chars)`);
      }
    } catch (e) {
      log(`[TMDBG Converse] Failed to refresh KB (non-fatal): ${e}`, "warn");
    }

    try {
      const { reminders, hidden } = await buildReminderList();
      if (reminders && reminders.length > 0) {
        let translatedReminders = reminders;
        try {
          translatedReminders = processToolResultTBtoLLM(reminders);
        } catch (_) {}
        const freshRemindersJson = JSON.stringify(translatedReminders);
        // The seeds follow the reminders the system message sends.
        ctx.reminderSeeds = hidden ?? [];
        if (freshRemindersJson !== sysMsg.user_reminders_json) {
          sysMsg.user_reminders_json = freshRemindersJson;
          log(`[TMDBG Converse] Refreshed reminders (${reminders.length} items)`);
        }
      } else if (sysMsg.user_reminders_json) {
        ctx.reminderSeeds = [];
        sysMsg.user_reminders_json = "";
        log(`[TMDBG Converse] Cleared stale reminders`);
      }
    } catch (e) {
      log(`[TMDBG Converse] Failed to refresh reminders (non-fatal): ${e}`, "warn");
    }

    // Track last user message for retry functionality
    ctx.lastUserMessage = userText;
    ctx.canRetry = false; // Reset retry state at start of new message
    ctx.resumeState = null; // A fresh send abandons any interrupted-turn resume
    log(`[TMDBG Converse] Tracked last user message for retry: "${userText.substring(0, 50)}..."`);

    // Reset tool pagination sessions at the start of each converse turn
    try {
      resetToolPaginationSessions();
      log(`[TMDBG Converse] Reset tool pagination sessions for new user turn.`);
    } catch (e) {
      log(`[TMDBG Converse] Failed to reset pagination sessions: ${e}`, "warn");
    }

    const latestUser = userText;

    // DISABLED: selectedMessageIds prompt injection
    // We now use @ mention UI where user explicitly references emails as [Email](id)
    // The email mentions are part of the user message text itself

    log(
      `[TMDBG MessageSelection] Using @ mention system - no selectedMessageIds sent to backend`
    );

    const timeStamp = formatTimestampForAgent();
    messages.push({
      role: "user",
      content: "chat_converse",
      time_stamp: timeStamp,
      user_message: latestUser,
    });

    log(
      `[TMDBG Converse] Appended latest user message to message list (using @ mention system)`
    );

    // Persist user turn to storage
    // Generate _rendered for user messages that may contain [Email](N) @ mention refs
    let userRenderedHtml = "";
    try {
      const { renderMarkdown } = await import("./markdown.js");
      userRenderedHtml = await renderMarkdown(latestUser);
    } catch (e) {
      log(`[CONVERSE] Failed to generate user rendered snapshot: ${e}`, "warn");
    }
    const userTurn = {
      role: "user",
      content: "chat_converse",
      user_message: latestUser,
      time_stamp: timeStamp,
      _rendered: userRenderedHtml,
      _id: generateTurnId(),
      _ts: Date.now(),
      _type: "normal",
      _chars: latestUser.length,
    };
    userTurn._refs = collectTurnRefs(userTurn);
    registerTurnRefs(userTurn);
    ctx._lastPersistedUserTurn = userTurn;
    try {
      if (ctx.persistedTurns && ctx.chatMeta) {
        const { evictedTurns } = await appendTurn(userTurn, ctx.persistedTurns);
        if (evictedTurns?.length) {
          cleanupEvictedIds(evictedTurns);
          log(`[CONVERSE] Evicted ${evictedTurns.length} turns after user message`);
        }
        ctx.chatMeta.lastActivityTs = Date.now();
        saveMeta(ctx.chatMeta);
      }
    } catch (e) {
      log(`[CONVERSE] Failed to persist user turn: ${e}`, "warn");
    }

    // Get agent response
    await getAgentResponse(messages);
  } catch (e) {
    log(`[TMDBG Converse] agentConverse failed: ${e}`, "error");
  }

  // After agent turn, wait for user input
  try {
    log(`[TMDBG Converse] Completed agent turn; waiting for user input`);
  } catch (_) {}
  try {
    ctx.awaitingPid = 0;
  } catch (_) {}
  awaitUserInput();
}

// (initializeConversation removed; init.js initialises persistent messages)

// (Removed tool return initializer)

// Main conversation loop - turn-based approach
// `privacyLoop` is the turn's privacy chain when this continues a turn (a resume, or an empty-response retry that
// carries the turn's conversation_state); otherwise a new chain on the chat session's context.
/** The turn's user message as a later filter context is sent it: what the turn's first request sent, each value its bare
 * kind. A value the session's context hid only because another text cued it is one a later context cannot see; that
 * session keeps sending the message as typed. From the request that first filtered the message; a resume or retry of a
 * message marked `null` works it out again, with the same result. */
function keepUserTurnMasked(loop, messages) {
  const turn = ctx._lastPersistedUserTurn;
  if (!loop?.started || !turn || typeof turn._masked === "string") return;
  const sent = messages.findLast(m => m.role === "user" && m.user_message === turn.user_message);
  const masked = sent ? loop.maskedHeld(sent, "user_message") : null;
  if (typeof masked !== "string") return;
  // `null`: it carried no value, so every context is sent it as typed. A turn with neither (its request was never
  // filtered) is never sent to another context.
  turn._masked = masked === turn.user_message ? null : masked;
  // Its own only while the context that filtered it is still the session's: one renewed during the turn (a tool round
  // passed the bound) never saw the cue it was hidden on.
  if (loop.scope.session?.context === loop.context) loop.scope.session.turnIds.add(turn._id);
  changeTurns({ update: [turn] }).catch(e => log(`[CONVERSE] Failed to store the user turn's masked form: ${e}`, "warn"));
}

async function getAgentResponse(messages, retryCount = 0, existingBubble = null, conversationState = null, privacyLoop = null) {
  const maxRetries = CHAT_SETTINGS?.llmEmptyResponseMaxRetries ?? 5;
  
  // Reuse existing bubble on retries, create new one only on first attempt
  const agentBubble = existingBubble || await createNewAgentBubble("Thinking...");

  if (!existingBubble) {
    try {
      agentBubble.classList.add("loading");
    } catch (_) {}

    // Relay thinking status to WhatsApp if applicable
    try {
      if (isChatLinkMessage()) {
        relayStatusMessage("Thinking...").catch(() => {});
      }
    } catch (_) {}
  }

  log(`[CONVERSE] Starting turn-based conversation${retryCount > 0 ? ` (silent retry ${retryCount}/${maxRetries})` : ""}`);

  // Create AbortController for this chat operation and expose it globally
  const chatAbortController = new AbortController();
  window.currentChatAbortController = chatAbortController;
  
  // Track server-side tool bubbles for status updates
  const serverToolBubbles = new Map();  // execution_id -> bubble element
  
  // Set up handlers for server-side tool execution status
  window.onServerToolExecutionsStarted = async (executions) => {
    log(`[CONVERSE] Server-side tools started: ${executions.length} tool(s)`);
    
    for (const exec of executions) {
      try {
        // Create a bubble for each server-side tool (like normal tools)
        // Set active tool call id for UI grouping before creating bubble
        try {
          ctx.activeToolCallId = exec.call_id;
        } catch (_) {}
        
        const bubble = await createNewAgentBubble(exec.display_label);
        bubble.classList.add("loading");
        bubble.classList.add("tool");  // Mark as tool bubble for styling
        serverToolBubbles.set(exec.execution_id, bubble);

        // Relay server-side tool status to WhatsApp if applicable
        try {
          if (isChatLinkMessage()) {
            relayStatusMessage(exec.display_label).catch(() => {});
          }
        } catch (_) {}

        // Clear active tool call id after this bubble
        try {
          ctx.activeToolCallId = null;
        } catch (_) {}
        
        log(`[CONVERSE] Created server-side tool bubble for ${exec.display_label} (execution_id=${exec.execution_id})`);
        
        // Don't log here - comprehensive log saved in SSE stream reader when tool completes
      } catch (err) {
        log(`[CONVERSE] Failed to create server tool bubble: ${err}`, "warn");
      }
    }
  };
  
  window.onServerToolExecutionStatus = (status) => {
    const toolDesc = status.tool_name || status.execution_id;
    log(`[CONVERSE] Server-side tool status update: ${toolDesc} - ${status.state} (${status.elapsed_ms}ms)`);
    
    // Update bubble if we have one
    const bubble = serverToolBubbles.get(status.execution_id);
    if (bubble) {
      // Update based on state
      if (status.state === "running") {
        // Keep loading indicator
      } else if (status.state === "completed") {
        bubble.classList.remove("loading");
        
        // Logging is done in SSE stream reader with full details (arguments + result)
      } else if (status.state === "failed") {
        bubble.classList.remove("loading");
        bubble.classList.add("error");
        
        // Logging is done in SSE stream reader with full details (arguments + error)
      }
    }
  };
  
  window.onServerToolExecutionsCompleted = () => {
    log(`[CONVERSE] All server-side tools completed`);
    
    // Keep server-side tool bubbles visible (just like client-side tools)
    // They will be cleaned up later with other tool bubbles
    log(`[CONVERSE] Keeping ${serverToolBubbles.size} server-side tool bubble(s) visible`);
  };

  // Tool execution callback - called when backend returns tool calls
  // Backend loads tool definitions from /tools/*.json, we just execute them
  const onToolExecution = async (toolCalls, tokenUsage, round) => {
    log(`[CONVERSE] Executing ${toolCalls.length} tool calls`);
    
    // Check if aborted at the start
    if (chatAbortController.signal.aborted) {
      log(`[CONVERSE] Tool execution aborted before start`, "info");
      throw new DOMException("User stopped execution", "AbortError");
    }
    
    // Update token usage if provided
    if (tokenUsage) {
      try {
        updateConversationTokenUsage(tokenUsage);
      } catch (e) {
        log(`[CONVERSE] Failed to update token usage: ${e}`, "warn");
      }
    }
    
    const results = [];
    
    for (const tc of toolCalls) {
      // Check abort before each tool execution
      if (chatAbortController.signal.aborted) {
        log(`[CONVERSE] Tool execution aborted during loop`, "info");
        throw new DOMException("User stopped execution", "AbortError");
      }
      
      const callId = tc.id;
      const func = tc.function || {};
      const name = func.name;
      const argsJson = func.arguments || "{}";
      
      log(`[CONVERSE] Executing tool: ${name} (call_id=${callId})`);
      
      // Parse arguments
      let args = {};
      try {
        args = JSON.parse(argsJson);
      } catch (e) {
        log(`[CONVERSE] Failed to parse tool arguments: ${e}`, "error");
        args = {};
      }
      
      // Set active tool call id for UI grouping
      try {
        ctx.activeToolCallId = callId;
      } catch (_) {}
      
      // Show activity bubble for this tool
      const activity = await getToolActivityLabel(name, args);
      const toolBubble = await createNewAgentBubble(activity);

      // Relay tool activity status to WhatsApp if applicable
      try {
        if (isChatLinkMessage()) {
          relayStatusMessage(activity).catch(() => {});
        }
      } catch (_) {}

      // Check if this is a server-side tool (shouldn't happen, but handle it)
      if (isServerSideTool(name)) {
        log(`[CONVERSE] Server-side tool ${name} in client-side execution (should not happen)`, "warn");
        // Server-side tools are handled by backend, skip
        continue;
      }
      
      // ID Translation: Convert numeric IDs to real IDs before tool execution
      let processedArgs = args;
      try {
        const { processToolCallLLMtoTB } = await import("./idTranslator.js");
        processedArgs = processToolCallLLMtoTB(name, args);
        log(`[CONVERSE] Tool call: ${name} - converted numeric IDs to real IDs`);
      } catch (e) {
        log(`[CONVERSE] ID translation for tool call failed, using original args: ${e}`, "warn");
      }
      
      // Execute tool
      let resultObj = null;
      let ok = true;
      const startedAt = Date.now();
      
      try {
        resultObj = await executeToolByName(name, processedArgs, {
          agentBubble: toolBubble,
          callId: callId,
          privacyRound: round,
          forwardedArguments: tc.forwardedArguments,
        });
        
        // Check if tool returned FSM marker
        if (resultObj && typeof resultObj === "object" && resultObj.fsm) {
          const pid = resultObj.pid || callId;
          log(`[CONVERSE] FSM tool '${name}' started pid=${pid}; waiting for completion`);
          // The pending session holds the round's privacy scope: the FSM planner's requests filter on it.
          (ctx.fsmSessions[pid] ||= {}).privacyRound = round;
          
          // Set up waiter for FSM completion
          const waiterPromise = new Promise((resolve) => {
            try {
              ctx.fsmWaiters[pid] = { resolve };
              log(`[CONVERSE] Waiter registered for FSM pid=${pid}`);
            } catch (_) {
              resolve({
                ok: false,
                output: "Internal waiter setup failed",
              });
            }
          });
          
          // Also create abort waiter that resolves when abort signal is triggered
          const abortWaiter = new Promise((resolve) => {
            if (chatAbortController.signal.aborted) {
              // Already aborted
              resolve({ ok: false, output: "User stopped execution", aborted: true });
              return;
            }
            chatAbortController.signal.addEventListener('abort', () => {
              log(`[CONVERSE] FSM wait aborted for pid=${pid}`, "info");
              resolve({ ok: false, output: "User stopped execution", aborted: true });
            }, { once: true });
          });
          
          // Wait indefinitely for FSM to complete OR abort signal
          log(`[CONVERSE] Waiting for FSM pid=${pid} or abort signal`);
          const fsmResult = await Promise.race([waiterPromise, abortWaiter]);
          
          // If aborted, throw error to stop tool execution loop
          if (fsmResult && fsmResult.aborted) {
            log(`[CONVERSE] FSM wait aborted for pid=${pid}, stopping tool execution`, "info");
            throw new DOMException("User stopped execution", "AbortError");
          }
          
          ok = !!(fsmResult && fsmResult.ok);
          log(`[CONVERSE] FSM tool '${name}' pid=${pid} completed: ${ok ? "success" : "failure"}`);
          
          const output = fsmResult && typeof fsmResult.output !== "undefined"
            ? fsmResult.output
            : ok
            ? "FSM tool completed"
            : "FSM tool failed";
          resultObj = output;
          
          // Cleanup waiter
          try {
            if (pid && ctx.fsmWaiters[pid]) {
              delete ctx.fsmWaiters[pid];
            }
          } catch (_) {}
        }
        
        // Check if tool returned explicit ok field
        if (resultObj && typeof resultObj === "object" && !resultObj.fsm) {
          if (typeof resultObj.ok === "boolean") {
            ok = resultObj.ok;
            if (!ok && resultObj.error) {
              log(`[CONVERSE] Tool ${name} returned error: ${resultObj.error}`, "error");
            }
          } else if (resultObj.error) {
            ok = false;
            log(`[CONVERSE] Tool ${name} returned error (legacy format): ${resultObj.error}`, "error");
          }
        }
        
        log(`[CONVERSE] Tool ${name} completed ${ok ? "successfully" : "with errors"}`);
      } catch (error) {
        // If this is an abort error, propagate it up
        if (error.name === "AbortError") {
          throw error;
        }
        
        ok = false;
        resultObj = { error: String(error || "tool execution error") };
        log(`[CONVERSE] Tool ${name} failed: ${error}`, "error");
      }
      
      // Remove loading class
      try {
        toolBubble.classList.remove("loading");
      } catch (_) {}
      
      // Mark failed tools with error state
      if (!ok) {
        try {
          toolBubble.classList.add("error");
        } catch (_) {}
      }
      
      const elapsedMs = Date.now() - startedAt;
      
      // Save tool call log
      try {
        await saveToolCallLog(
          "tabmail_agent_toolcall_result",
          `${startedAt}_${name}`,
          { name, arguments: args, result: resultObj, success: ok }
        );
      } catch (logErr) {
        log(`[CONVERSE] Failed to save tool call log: ${logErr}`, "warn");
      }
      
      // ID Translation: Convert real IDs to numeric IDs before sending to server
      let processedResult = resultObj;
      try {
        const { processToolResultTBtoLLM } = await import("./idTranslator.js");
        processedResult = processToolResultTBtoLLM(resultObj);
        log(`[CONVERSE] ID translation: converted real IDs to numeric IDs for server`);
      } catch (e) {
        log(`[CONVERSE] ID translation for tool result failed, using original result: ${e}`, "warn");
      }
      
      // Normalize result to string for LLM
      let cleanOutput;
      if (typeof processedResult === "string") {
        cleanOutput = processedResult;
      } else if (processedResult && typeof processedResult === "object") {
        const { ok: _, ...cleanResult } = processedResult;
        cleanOutput = JSON.stringify(cleanResult);
      } else {
        cleanOutput = JSON.stringify(processedResult);
      }
      
      // Ensure non-empty output
      if (!cleanOutput || cleanOutput.trim() === "") {
        cleanOutput = "{}";
      }
      
      results.push({
        call_id: callId,
        output: cleanOutput,
        ok: ok,
      });
      
      // Clear active tool call id
      try {
        ctx.activeToolCallId = null;
      } catch (_) {}
    }
    
    return results;
  };

  let resp = null;
  let turnLoop = privacyLoop;
  const relayStart = Date.now();
  try {
    log(`[CONVERSE] Calling sendChat with turn-based approach`);

    const privacyOptOutEnabled = await getPrivacyOptOutAllAiEnabled();
    if (privacyOptOutEnabled) {
      log(`[CONVERSE] Privacy opt-out enabled; blocking sendChat`, "warn");
      resp = { err: PRIVACY_OPT_OUT_ERROR_MESSAGE };
    } else {
      // The chat session's filter context (a value keeps its placeholder across the session's turns) and this turn's
      // chain on it. A config that cannot be read stops the turn; nothing is sent.
      try {
        if (!turnLoop) {
          ctx.privacySession ??= await bundledSessionContext();
          turnLoop = sendChatLoop(PrivacyLoopScope.session(ctx.privacySession), TEXT_READER, ctx.reminderSeeds ?? []);
        }
      } catch (e) {
        log(`[CONVERSE] Privacy filter unavailable: ${e?.code ?? e}`, "debug");
        resp = privacyRefusal(e);
      }
    }
    const send = () => sendChat(messages, {
      disableTools: false,
      abortController: chatAbortController,
      onToolExecution: onToolExecution,
      // RESUME: non-null only when continuing a turn cut off in transit — the
      // backend picks up from the preserved tool rounds. null for normal sends.
      conversation_state: conversationState,
      privacyLoop: turnLoop,
    });
    if (!resp) resp = await send();
    if (resp?.code === SESSION_RENEWED) {
      // The session's context was renewed and nothing was sent: the history is built again with every answer masked
      // (the renewed context has no answers of its own) and sent once on a new loop; a second bound stops the turn.
      log(`[CONVERSE] Privacy context renewed; sending the history again masked`);
      // The message being sent is the renewed context's own: it filters it now.
      const history = await filterAndConvertTurns(new Set([...ctx.privacySession.turnIds, ctx._lastPersistedUserTurn?._id]));
      const userStored = ctx.persistedTurns?.includes(ctx._lastPersistedUserTurn);
      ctx.agentConverseMessages = [messages[0], ...history, ...(userStored ? [] : [messages.at(-1)])];
      messages = ctx.agentConverseMessages;
      turnLoop = sendChatLoop(PrivacyLoopScope.session(ctx.privacySession), TEXT_READER, ctx.reminderSeeds ?? []);
      resp = await send();
    }
    keepUserTurnMasked(turnLoop, messages);
    
    log(`[CONVERSE] sendChat returned`);
  } finally {
    const relayMs = Date.now() - relayStart;
    log(`[CONVERSE] sendChat completed in ${relayMs}ms`);
    
    // Clear the global references and handlers
    window.currentChatAbortController = null;
    window.onServerToolExecutionsStarted = null;
    window.onServerToolExecutionStatus = null;
    window.onServerToolExecutionsCompleted = null;
    
    // Clean up any remaining server-side tool bubbles
    for (const bubble of serverToolBubbles.values()) {
      try {
        bubble.remove();
      } catch (_) {}
    }
    serverToolBubbles.clear();
  }

  // CRITICAL: Clear activeToolCallId
  try {
    ctx.activeToolCallId = null;
  } catch (e) {
    log(`[CONVERSE] Failed to clear activeToolCallId: ${e}`, "warn");
  }
  
  // Remove "tool" class from the main agent response bubble
  try {
    if (agentBubble && agentBubble.classList && agentBubble.classList.contains("tool")) {
      agentBubble.classList.remove("tool");
    }
  } catch (e) {
    log(`[CONVERSE] Failed to remove tool class from agent bubble: ${e}`, "warn");
  }

  // Before publishing the assistant response, handle tool bubbles
  try {
    const container = document.getElementById("chat-container");
    
    // If tool collapsing is enabled, finalize and remove the tool group
    if (isToolCollapseEnabled()) {
      await finalizeToolGroup(container);
      log(`[CONVERSE] Finalized and removed tool group`);
    }
    
    // Also clean up any remaining tool bubbles not in groups (FSM elements, etc)
    const toolBubbles = Array.from(
      container?.querySelectorAll?.(
        ".agent-message.tool, .user-message.tool"
      ) || []
    );
    if (toolBubbles.length) {
      const fadeMs = Number(CHAT_SETTINGS?.toolBubbleFadeMs) || 250;
      log(
        `[CONVERSE] Pre-cleanup: fading ${toolBubbles.length} remaining tool bubble(s) for ${fadeMs}ms`
      );
      toolBubbles.forEach((b) => {
        try {
          b.classList.add("tm-fade-out");
        } catch (_) {}
      });
      await new Promise((res) => setTimeout(res, fadeMs));
      toolBubbles.forEach((b) => {
        try {
          b.remove();
        } catch (_) {}
      });
    }
  } catch (e) {
    log(`[CONVERSE] Pre-publish tool bubble cleanup failed: ${e}`, "warn");
  }

  // Check if this was aborted by user
  const wasAborted = resp?.err && (
    resp.err.includes("User cancelled") || 
    resp.err.includes("User stopped") ||
    resp.err.includes("AbortError")
  );
  
  if (wasAborted) {
    log(`[CONVERSE] Response was aborted by user, cleaning up thinking bubble`);
    try {
      agentBubble.remove();
    } catch (_) {}
    // Note: stopExecution() already added "User stopped execution" system message
    return;
  }

  // The privacy filter stopped a round or the answer: a plain error of its own, with no Retry (a resend would be stopped
  // the same way) and no resume. Never the connection-lost path.
  if (resp?.[PRIVACY_REFUSED]) {
    log(`[CONVERSE] Privacy filter stopped the turn: ${resp.err}`, "debug");
    try {
      agentBubble.remove();
    } catch (_) {}
    try {
      const systemBubble = appendSystemBubble();
      const bubbleContent = systemBubble.querySelector(".bubble-content") || systemBubble;
      bubbleContent.textContent = PRIVACY_STOPPED_MESSAGE;
    } catch (e) {
      log(`[CONVERSE] Failed to create privacy stop bubble: ${e}`, "warn");
    }
    ctx.canRetry = false;
    if (window.tmUpdateRetryVisibility) window.tmUpdateRetryVisibility();
    messages.push({ role: "system", content: PRIVACY_STOPPED_MESSAGE });
    return;
  }

  // Connection lost mid-turn (stream cut in transit). Offer a RESUME that
  // continues from the preserved conversation_state — completed tool calls and
  // prior thinking are kept and NOT re-run. Intercepts before the generic error
  // path below (which would restart from the user message). Separate from the
  // re-send/fork actions on user messages.
  if (resp?.connection_lost) {
    try {
      agentBubble.remove();
    } catch (_) {}
    ctx.resumeState = { conversationState: resp.resume_conversation_state || null, privacyLoop: turnLoop };
    try {
      const systemBubble = appendSystemBubble();
      const bubbleContent = systemBubble.querySelector(".bubble-content") || systemBubble;
      // Advisory text only — the resume affordance is the retry (↻) send button,
      // armed below via ctx.canRetry + tmUpdateRetryVisibility (awaitUserInput flips
      // the button to retry mode once the turn ends). No inline link: desktop has no
      // "tap", and the user needn't know resume-vs-resend — the retry button covers both.
      bubbleContent.textContent = "Connection lost. Please retry later.";
      ctx.canRetry = true;
      if (window.tmUpdateRetryVisibility) window.tmUpdateRetryVisibility();
      log(`[CONVERSE] Connection lost — armed resume (has_state=${!!resp.resume_conversation_state})`);
    } catch (e) {
      log(`[CONVERSE] Failed to create connection-lost bubble: ${e}`, "warn");
    }
    return;
  }

  const assistantText = resp?.assistant || "";
  if (resp?.token_usage) {
    updateConversationTokenUsage(resp.token_usage);
  }

  // Check for empty-response retry BEFORE removing loading spinner,
  // so the spinner stays visible during silent retries
  if (!assistantText && !resp?.err && retryCount < maxRetries) {
    const nextRetry = retryCount + 1;
    log(`[CONVERSE] Empty response without error; silent retry (${nextRetry}/${maxRetries})`);

    // Save chat log for this failed attempt (with retry count in key)
    const timestamp = Date.now();
    saveChatLog(
      "tabmail_agent_converse_response",
      `${timestamp}_retry${retryCount}`,
      messages,
      `[EMPTY_RESPONSE_RETRY_${retryCount}]`
    );

    // Immediately retry, passing the existing bubble to reuse (loading spinner still active).
    // Thread conversationState through so an empty response DURING A RESUME keeps the
    // saved tool-round state — otherwise the silent retry would restart from scratch and
    // re-execute already-completed (possibly side-effecting) tools. Such a retry continues
    // the turn's privacy chain; one without state starts a new chain, as a new send does.
    return getAgentResponse(messages, nextRetry, agentBubble, conversationState, conversationState ? turnLoop : null);
  }

  try {
    agentBubble.classList.remove("loading");
  } catch (_) {}

  if (assistantText) {
    try {
      log(`[CONVERSE] Streaming final assistant markdown (len=${assistantText.length})`);
      await streamText(agentBubble, assistantText);
    } catch (e) {
      agentBubble.textContent = assistantText;
      log(`[CONVERSE] streamText failed: ${e}`, "warn");
    }
  } else {
    
    // Remove bubble only when we're done (exhausted retries or there's an error)
    try {
      agentBubble.remove();
    } catch (_) {}
    
    log(`[CONVERSE] Empty response; removed bubble.${retryCount >= maxRetries ? ` (exhausted ${maxRetries} retries)` : ""}`);
    
    // If we exhausted retries, show an error message to the user
    if (retryCount >= maxRetries && !resp?.err) {
      // Save final failed attempt log
      const timestamp = Date.now();
      saveChatLog(
        "tabmail_agent_converse_response",
        `${timestamp}_retry${retryCount}_exhausted`,
        messages,
        `[EMPTY_RESPONSE_RETRIES_EXHAUSTED]`
      );
      try {
        const systemBubble = appendSystemBubble();
        const errorMsg = `Failed to get response after ${maxRetries} retries.`;
        
        // Create error text with retry link
        const errorSpan = document.createElement("span");
        errorSpan.textContent = errorMsg + " ";
        
        const retryLink = document.createElement("a");
        retryLink.textContent = "Retry";
        retryLink.href = "#";
        retryLink.className = "retry-link";
        retryLink.addEventListener("click", (e) => {
          e.preventDefault();
          if (window.tmRetryLastMessage) {
            window.tmRetryLastMessage();
          }
        });
        
        // Get the bubble content element
        const bubbleContent = systemBubble.querySelector(".bubble-content") || systemBubble;
        bubbleContent.appendChild(errorSpan);
        bubbleContent.appendChild(retryLink);
        
        log(`[CONVERSE] Created system error bubble with retry link for exhausted retries`);
        
        // Enable retry
        ctx.canRetry = true;
        if (window.tmUpdateRetryVisibility) window.tmUpdateRetryVisibility();
        
        messages.push({ role: "system", content: errorMsg });
      } catch (e) {
        log(`[CONVERSE] Failed to create system error bubble for exhausted retries: ${e}`, "warn");
      }
      return; // Don't continue to save empty assistant response
    }
  }

  // Handle error responses
  if (resp?.err) {
    try {
      const systemBubble = appendSystemBubble();
      
      // Create error text with retry link
      const errorSpan = document.createElement("span");
      errorSpan.textContent = resp.err + " ";
      
      const retryLink = document.createElement("a");
      retryLink.textContent = "Retry";
      retryLink.href = "#";
      retryLink.className = "retry-link";
      retryLink.addEventListener("click", (e) => {
        e.preventDefault();
        if (window.tmRetryLastMessage) {
          window.tmRetryLastMessage();
        }
      });
      
      // Get the bubble content element
      const bubbleContent = systemBubble.querySelector(".bubble-content") || systemBubble;
      bubbleContent.appendChild(errorSpan);
      bubbleContent.appendChild(retryLink);

      // Special-case: consent required (add button to open consent page in default browser)
      const isConsentRequired =
        typeof resp.err === "string" &&
        (resp.err.includes("Consent required") || resp.err.includes("consent.html"));

      if (isConsentRequired) {
        try {
          const consentBtn = document.createElement("a");
          consentBtn.textContent = "Open consent page";
          consentBtn.href = "#";
          consentBtn.className = "retry-link";
          consentBtn.style.marginLeft = "10px";
          consentBtn.addEventListener("click", async (e) => {
            e.preventDefault();
            e.stopPropagation();
            try {
              // The sign-in project's consent page (the dev site's in debug mode).
              const { consentPageUrl } = await import("../../agent/modules/supabaseAuth.js");
              const consentUrl = await consentPageUrl();
              log(`[CONVERSE] Consent required; opening consent in default browser: ${consentUrl}`);
              // TB 145: open in the user's default system browser
              await browser.windows.openDefaultBrowser(consentUrl);
            } catch (err) {
              log(`[CONVERSE] Failed to open consent page in default browser: ${err}`, "warn");
            }
          });

          bubbleContent.appendChild(consentBtn);
        } catch (e) {
          log(`[CONVERSE] Failed to attach consent button: ${e}`, "warn");
        }
      }
      
      log(`[CONVERSE] Created system error bubble with retry link: ${resp.err}`);
      
      // Enable retry
      ctx.canRetry = true;
      if (window.tmUpdateRetryVisibility) window.tmUpdateRetryVisibility();
      
      messages.push({ role: "system", content: resp.err });
    } catch (e) {
      log(`[CONVERSE] Failed to create system error bubble: ${e}`, "warn");
    }
  } else if (assistantText) {
    // Clear retry state on successful response
    ctx.canRetry = false;
    if (window.tmUpdateRetryVisibility) window.tmUpdateRetryVisibility();
    
    // Save chat log
    const timestamp = Date.now();
    saveChatLog(
      "tabmail_agent_converse_response",
      timestamp,
      messages,
      assistantText
    );

    // Save tool traces if present
    if (resp?.tool_traces && Array.isArray(resp.tool_traces) && resp.tool_traces.length > 0) {
      try {
        saveToolCallLog(
          "tabmail_agent_converse_tool_traces",
          timestamp,
          { tool_traces: resp.tool_traces }
        );
        log(`[CONVERSE] Saved ${resp.tool_traces.length} tool trace(s)`);
      } catch (e) {
        log(`[CONVERSE] Failed to save tool traces: ${e}`, "warn");
      }
    }

    // ChatLink: Relay response to external platform BEFORE persistence
    // If relay fails, remove bubble + skip persistence for chat history consistency
    if (ctx.chatLinkSource) {
      try {
        const { relayResponse } = await import("../../chatlink/modules/core.js");
        const relaySuccess = await relayResponse(assistantText);
        if (!relaySuccess) {
          // Relay failed - remove bubble, show error, skip persistence
          log(`[CONVERSE] ChatLink relay failed - removing bubble and skipping persistence`);
          try {
            agentBubble.remove();
          } catch (_) {}
          const systemBubble = appendSystemBubble();
          const bubbleContent = systemBubble.querySelector(".bubble-content") || systemBubble;
          bubbleContent.textContent = "Failed to deliver response to WhatsApp. The message was not saved.";
          ctx.chatLinkSource = null;
          return;
        }
      } catch (e) {
        log(`[CONVERSE] ChatLink relay exception: ${e}`, "error");
        try {
          agentBubble.remove();
        } catch (_) {}
        const systemBubble = appendSystemBubble();
        const bubbleContent = systemBubble.querySelector(".bubble-content") || systemBubble;
        bubbleContent.textContent = "Failed to deliver response to WhatsApp. The message was not saved.";
        ctx.chatLinkSource = null;
        return;
      }
    }

    // Append assistant to history only when there's no error (and ChatLink relay succeeded if applicable)
    const assistantLLMMsg = { role: "assistant", content: assistantText };
    if (resp?.thinking) assistantLLMMsg.thinking = resp.thinking;
    messages.push(assistantLLMMsg);

    // Persist assistant turn to storage (with rendered HTML snapshot for instant replay)
    // NOTE: Cannot use agentBubble.innerHTML — streamText() uses setInterval internally
    // and returns before any streaming steps execute, so the DOM is empty at this point.
    // Generate _rendered directly via renderMarkdown() instead.
    let renderedHtml = "";
    try {
      const { renderMarkdown } = await import("./markdown.js");
      renderedHtml = await renderMarkdown(assistantText);
    } catch (e) {
      log(`[CONVERSE] Failed to generate rendered snapshot: ${e}`, "warn");
    }
    const assistantTurn = {
      role: "assistant",
      content: assistantText,
      _rendered: renderedHtml,
      _id: generateTurnId(),
      _ts: Date.now(),
      _type: "normal",
      _chars: assistantText.length,
    };
    // The answer as later contexts are sent it (each value its bare kind); this session's context gets the real one.
    // `null`: it carried no value, so every context is sent it as it is. An answer with no masked form has neither and is
    // never sent to another context.
    if (typeof resp?.assistant_masked === "string") assistantTurn._masked = resp.assistant_masked === assistantText ? null : resp.assistant_masked;
    assistantTurn._refs = collectTurnRefs(assistantTurn);
    registerTurnRefs(assistantTurn);
    if (resp?.thinking) {
      saveThinking(assistantTurn._id, resp.thinking).catch(e =>
        log(`[CONVERSE] Failed to save thinking to IDB: ${e}`, "warn")
      );
    }
    try {
      if (ctx.persistedTurns && ctx.chatMeta) {
        const { evictedTurns } = await appendTurn(assistantTurn, ctx.persistedTurns);
        turnLoop?.scope.session?.turnIds.add(assistantTurn._id);
        if (evictedTurns?.length) {
          cleanupEvictedIds(evictedTurns);
          // Show truncation indicator in DOM
          const indicator = document.getElementById("history-truncated-indicator");
          if (indicator) indicator.style.display = "";
          log(`[CONVERSE] Evicted ${evictedTurns.length} turns after assistant response`);
        }
      }
    } catch (e) {
      log(`[CONVERSE] Failed to persist assistant turn: ${e}`, "warn");
    }

    // Index user+assistant exchange to FTS immediately so it appears in Chat History
    if (ctx._lastPersistedUserTurn) {
      indexTurnToFTS(ctx._lastPersistedUserTurn, assistantTurn).catch(e =>
        log(`[CONVERSE] FTS indexing failed (non-fatal): ${e}`, "warn")
      );
    }
  }
}
