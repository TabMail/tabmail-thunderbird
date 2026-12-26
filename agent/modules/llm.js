/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// llm.js - Main LLM client for TabMail
// Uses completions endpoint with request/response pattern for LLM interactions
// Supports tool orchestration, retry logic, and response processing
// Thunderbird 142 MV3

import { assertAiBackendAllowed } from "../../chat/modules/privacySettings.js";
import { carriesRejectedKey, KEY_LIMITED, KEY_REJECTED, noteAnswer, noteRateLimited, rateLimitWaitMs, takeKeyTurn } from "./aiRequestLimits.js";
import { SETTINGS, getBackendUrl } from "./config.js";
import { setThink } from "./thinkBuffer.js";
import { log, normalizeUnicode } from "./utils.js";
import { ownServerFetch } from "./ownServerFetch.js";
import { PrivacyFilterError } from "./privacyFilter/config.js";
import { jsonReader, TEXT_READER } from "./privacyFilter/exchange.js";
import { bundledEngine, FLAG_KEY, PRIVACY_REFUSED, PrivacyToolLoop, privacyRefusal, singleLoop } from "./privacyLoop.js";

// 403 exponential backoff state — shared across all completions requests.
// When the backend returns 403 (unauthorized/dev-access-denied), we back off
// exponentially (1s → 2s → 4s → ... → 5min cap) to avoid hammering the server.
const FORBIDDEN_INITIAL_DELAY_MS = 1000;
const FORBIDDEN_MAX_DELAY_MS = 300_000; // 5 minutes
let _forbiddenBackoffUntil = 0; // timestamp (ms)
let _forbiddenBackoffDelay = 0; // current delay (ms)

function checkForbiddenBackoff() {
  const now = Date.now();
  if (now < _forbiddenBackoffUntil) {
    const remaining = Math.round((_forbiddenBackoffUntil - now) / 1000);
    log(`[COMPLETIONS] 403 backoff active — ${remaining}s remaining, skipping request`, "warn");
    throw new Error("Forbidden (403) — backing off");
  }
}

function recordForbidden() {
  if (_forbiddenBackoffDelay === 0) {
    _forbiddenBackoffDelay = FORBIDDEN_INITIAL_DELAY_MS;
  } else {
    _forbiddenBackoffDelay = Math.min(_forbiddenBackoffDelay * 2, FORBIDDEN_MAX_DELAY_MS);
  }
  _forbiddenBackoffUntil = Date.now() + _forbiddenBackoffDelay;
  log(`[COMPLETIONS] 403 received — backing off for ${_forbiddenBackoffDelay / 1000}s`, "warn");
}

function resetForbiddenBackoff() {
  if (_forbiddenBackoffDelay > 0) {
    log(`[COMPLETIONS] Resetting 403 backoff after successful response`);
    _forbiddenBackoffDelay = 0;
    _forbiddenBackoffUntil = 0;
  }
}

// Passive backend-health signal for the toolbar "server" warning (issue #12).
// We derive server health as a side-effect of real completions traffic — NO
// dedicated health poll. The state is written to storage.local; the background
// (chat/background.js) owns setWarning("server") via a storage.onChanged
// listener. llm.js runs in the chat/compose/config contexts (NOT the
// background), so it must NOT call setWarning directly — that would mutate a
// different icon.js module instance and clobber the toolbar.
//
// "Healthy" = the server responded (incl. 4xx/429 auth/throttle — reachable).
// "Unhealthy" = we couldn't reach it (network error / connect timeout) or it
// returned 5xx. We deliberately do NOT flip on 401/403/429 (auth/quota/rate
// limit) so quota-exhausted users don't see a false "server down" dot.
// _lastNotedServerHealthy dedups so steady-state traffic doesn't rewrite storage.
let _lastNotedServerHealthy = null;
function noteServerHealth(healthy) {
  if (_lastNotedServerHealthy === healthy) return;
  _lastNotedServerHealthy = healthy;
  try {
    browser.storage.local.set({ tabmailServerHealthy: healthy }).catch(() => {});
  } catch (_) { /* non-fatal */ }
}

/**
 * Determines the appropriate endpoint type based on the system prompt.
 * 
 * @param {Array} messages - Message array with system prompt as first message
 * @returns {string} - Endpoint type ("autocomplete" or "agent")
 */
function getEndpointType(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return "agent";
  }
  
  const firstMessage = messages[0];
  const systemPrompt = firstMessage?.content || "";
  
  // Autocomplete endpoint: ONLY for autocomplete prompt (typing suggestions)
  // Compose prompts (reply generation, inline edits) go to agent endpoint
  const autocompletePrompts = [
    "system_prompt_autocomplete",
  ];
  
  if (autocompletePrompts.includes(systemPrompt)) {
    log(`[ENDPOINT] Routing to autocomplete endpoint for system_prompt_autocomplete`);
    return "autocomplete";
  }
  
  // The first message is not always a prompt name: it can be what the user wrote.
  log(`[ENDPOINT] Routing to agent endpoint (first message role=${firstMessage?.role})`);
  return "agent";
}

/** A tool status event's data with the texts the UI shows restored by the request's privacy loop: a label or
 * error holding an unresolved match is left out, not shown. Every other event is read as received. */
function shownEvent(privacy, event, data) {
  return privacy && event.startsWith("tool_") ? privacy.shownEvent(data) : data;
}

/**
 * Read SSE stream from the response and handle events.
 * 
 * @param {Response} response - Fetch response with SSE stream
 * @param {AbortSignal|null} abortSignal - Optional abort signal
 * @param {Function|null} onToolExecution - Optional callback when tools need execution
 * @returns {Promise<Object>} - Final response data
 */
async function readSSEStream(response, abortSignal = null, onToolExecution = null, privacy = null) {
  log(`[SSE] Starting to read SSE stream`);
  
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finalResponse = null;
  const serverToolStatuses = new Map(); // Track server tool execution statuses
  
  // SSE parser state (needs to persist across chunks for incomplete events)
  let currentEvent = null;
  let currentData = [];
  
  // Timeout for stream reads to detect stalled connections.
  // Backend sends heartbeat every 3s — 10s allows 3 missed heartbeats before declaring stall.
  const STREAM_TIMEOUT_MS = 10000; // 10 seconds without data = timeout
  
  try {
  while (true) {
      // Check if aborted
    if (abortSignal && abortSignal.aborted) {
        log(`[SSE] Abort signal detected, stopping stream read`, "info");
        reader.cancel();
      throw new DOMException("User stopped execution", "AbortError");
    }
    
      // Read with timeout using Promise.race
      const readPromise = reader.read();
      const timeoutPromise = new Promise((_, reject) => {
        setTimeout(() => {
          reject(new Error(`Stream timeout: no data received for ${STREAM_TIMEOUT_MS / 1000}s`));
        }, STREAM_TIMEOUT_MS);
      });
      
      const { done, value } = await Promise.race([readPromise, timeoutPromise]);
      
      if (done) {
        log(`[SSE] Stream ended (done=true from reader)`);
        log(`[SSE] Remaining buffer (len=${buffer.length})`);
        log(`[SSE] Buffer length: ${buffer.length}`);
        
        // CRITICAL: Process any remaining buffered data before breaking
        // If we have an incomplete event (event + data but no final newline),
        // we need to force-process it as the stream has ended
        if (currentEvent && currentData.length > 0) {
          log(`[SSE] [PARSER] Stream ended with incomplete event: ${currentEvent}, forcing completion`);
          const dataStr = currentData.join("\n");
          
          try {
            const eventData = shownEvent(privacy, currentEvent, JSON.parse(dataStr));
            log(`[SSE] Received event (from buffer on close): ${currentEvent}`, "info");
            
            // Process the event (same logic as normal event processing)
            if (currentEvent === "final") {
              log(`[SSE] Received final response (recovered from buffer)`);
              finalResponse = eventData;
              
              if (serverToolStatuses.size > 0) {
                try {
                  if (window.onServerToolExecutionsCompleted) {
                    window.onServerToolExecutionsCompleted();
                  }
                } catch (e) {
                  log(`[SSE] Failed to notify UI about completion: ${e}`, "warn");
                }
              }
            } else if (currentEvent === "error") {
              log(`[SSE] Received error event (from buffer, len=${String(eventData.error ?? "").length})`, "error");
              finalResponse = { err: eventData.error };
            } else {
              log(`[SSE] Ignoring non-final event in buffer: ${currentEvent}`, "warn");
            }
          } catch (e) {
            log(`[SSE] Failed to parse buffered event data: ${e}`, "error");
          }
        }
        
        break;
      }
      
      const chunk = decoder.decode(value, { stream: true });
      log(`[SSE] Received chunk: ${chunk.length} bytes`);
      try {
        log(`[SSE] Chunk received (len=${chunk.length})`);
      } catch (e) {
        log(`[SSE] Failed to log chunk content: ${e}`, "error");
      }
      
      buffer += chunk;
      
      // Process complete SSE events
      const lines = buffer.split("\n");
      buffer = lines.pop() || ""; // Keep incomplete line in buffer
      
      for (const line of lines) {
        if (line.startsWith("event:")) {
          currentEvent = line.substring(6).trim();
          log(`[SSE] [PARSER] Found event line: "${currentEvent}"`);
        } else if (line.startsWith("data:")) {
          const dataLine = line.substring(5).trim();
          currentData.push(dataLine);
          log(`[SSE] [PARSER] Found data line (${dataLine.length} chars)`);
        } else if (line === "" && currentEvent && currentData.length > 0) {
          // Complete event received
          log(`[SSE] [PARSER] Complete event detected: ${currentEvent} with ${currentData.length} data line(s)`);
          const dataStr = currentData.join("\n");
          
          try {
            const eventData = shownEvent(privacy, currentEvent, JSON.parse(dataStr));
            
            log(`[SSE] Received event: ${currentEvent}`, "info");
            
            // Handle different event types
            if (currentEvent === "keepalive") {
              log(`[SSE] Keepalive received`);
            } else if (currentEvent === "tool_started") {
              log(`[SSE] Tool started: ${eventData.tool_name} (${eventData.execution_id})`);
              
              // Track status
              serverToolStatuses.set(eventData.execution_id, {
                execution_id: eventData.execution_id,
                call_id: eventData.call_id,
                display_label: eventData.display_label,
                state: "running", // lowercase to match UI expectations
                tool_name: eventData.tool_name, // Sent in every build
                arguments: eventData.arguments, // Available in dev mode
                started_at: Date.now(),
              });
              
              // Notify UI
              try {
                if (window.onServerToolExecutionsStarted) {
                  window.onServerToolExecutionsStarted([serverToolStatuses.get(eventData.execution_id)]);
                }
              } catch (e) {
                log(`[SSE] Failed to notify UI about tool start: ${e}`, "warn");
              }
              // Notify inline status callback (not with a label the privacy loop left out: it held a placeholder
              // the request did not carry)
              try {
                if (window._tabmailStatusCallback && "display_label" in eventData) {
                  window._tabmailStatusCallback(eventData.display_label);
                }
              } catch (_) {}
            } else if (currentEvent === "tool_completed") {
              log(`[SSE] Tool completed: ${eventData.tool_name} (${eventData.execution_id}, ${eventData.elapsed_ms}ms)`);
              
              // Update status
              const status = serverToolStatuses.get(eventData.execution_id);
              if (status) {
                status.state = "completed"; // lowercase to match UI expectations
                status.elapsed_ms = eventData.elapsed_ms;
                status.result = eventData.result; // Available in dev mode
                
                // Save comprehensive tool call log (matches client-side tool format)
                // Only saves in dev mode (when the arguments are sent)
                if (status.tool_name && status.arguments) {
                  try {
                    const { saveToolCallLog } = await import("./utils.js");
                    await saveToolCallLog(
                      "tabmail_agent_toolcall_server_sse",
                      `${status.started_at}_${status.tool_name}`,
                      { 
                        name: status.tool_name, 
                        arguments: status.arguments, 
                        result: eventData.result || {}, 
                        success: eventData.success,
                        execution_id: status.execution_id,
                        call_id: status.call_id,
                        started_at: status.started_at,
                        elapsed_ms: eventData.elapsed_ms,
                        server_side: true
                      }
                    );
                    log(`[SSE] Saved comprehensive tool call log for ${status.tool_name}`);
                  } catch (logErr) {
                    log(`[SSE] Failed to save tool call log: ${logErr}`, "warn");
                  }
                }
                
                // Notify UI
                try {
                  if (window.onServerToolExecutionStatus) {
                    log(`[SSE] Notifying UI: tool ${status.tool_name || status.execution_id} completed`);
                    window.onServerToolExecutionStatus(status);
                  }
                } catch (e) {
                  log(`[SSE] Failed to notify UI about tool completion: ${e}`, "warn");
                }
                // Revert inline status to thinking
                try {
                  if (window._tabmailStatusCallback) {
                    window._tabmailStatusCallback("Thinking\u2026");
                  }
                } catch (_) {}
              }
            } else if (currentEvent === "tool_failed") {
              log(`[SSE] Tool failed: ${eventData.tool_name} (${eventData.execution_id}, error len=${String(eventData.error ?? "").length})`, "error");
              
              // Update status
              const status = serverToolStatuses.get(eventData.execution_id);
              if (status) {
                status.state = "failed"; // lowercase to match UI expectations
                status.error = eventData.error;
                const elapsed_ms = Date.now() - status.started_at;
                
                // Save comprehensive tool call log for failed tools
                // Only saves in dev mode (when the arguments are sent)
                if (status.tool_name && status.arguments) {
                  try {
                    const { saveToolCallLog } = await import("./utils.js");
                    await saveToolCallLog(
                      "tabmail_agent_toolcall_server_sse",
                      `${status.started_at}_${status.tool_name}`,
                      { 
                        name: status.tool_name, 
                        arguments: status.arguments, 
                        result: { error: eventData.error }, 
                        success: false,
                        execution_id: status.execution_id,
                        call_id: status.call_id,
                        started_at: status.started_at,
                        elapsed_ms: elapsed_ms,
                        server_side: true
                      }
                    );
                    log(`[SSE] Saved comprehensive failed tool call log for ${status.tool_name}`);
                  } catch (logErr) {
                    log(`[SSE] Failed to save tool call log: ${logErr}`, "warn");
                  }
                }
                
                // Notify UI
                try {
                  if (window.onServerToolExecutionStatus) {
                    log(`[SSE] Notifying UI: tool ${status.tool_name || status.execution_id} failed`);
                    window.onServerToolExecutionStatus(status);
                  }
                } catch (e) {
                  log(`[SSE] Failed to notify UI about tool failure: ${e}`, "warn");
                }
                // Revert inline status to thinking
                try {
                  if (window._tabmailStatusCallback) {
                    window._tabmailStatusCallback("Thinking\u2026");
                  }
                } catch (_) {}
              }
            } else if (currentEvent === "final") {
              log(`[SSE] Received final response`);
              finalResponse = eventData;

              // Notify UI that server tools are done
              if (serverToolStatuses.size > 0) {
        try {
          if (window.onServerToolExecutionsCompleted) {
            window.onServerToolExecutionsCompleted();
          }
        } catch (e) {
                  log(`[SSE] Failed to notify UI about completion: ${e}`, "warn");
                }
              }
              // Clear inline status
              try {
                if (window._tabmailStatusCallback) {
                  window._tabmailStatusCallback("");
                }
              } catch (_) {}
            } else if (currentEvent === "error") {
              log(`[SSE] Received error event (len=${String(eventData.error ?? "").length})`, "error");
              finalResponse = { err: eventData.error };
            } else {
              log(`[SSE] Unknown event type: ${currentEvent}`, "warn");
            }
          } catch (e) {
            log(`[SSE] Failed to parse event data: ${e}`, "error");
          }
          
          // Reset for next event
          currentEvent = null;
          currentData = [];
        }
      }
    }
    } catch (e) {
      if (e.name === "AbortError") {
      log(`[SSE] Stream read aborted by user`, "info");
      throw e;
    }
    log(`[SSE] Error reading stream: ${e}`, "error");
    throw e;
  } finally {
    try {
      reader.releaseLock();
    } catch (e) {
      // Ignore lock release errors
    }
    
    // Notify UI that server tools are done (even if stream ended prematurely)
    if (serverToolStatuses.size > 0 && !finalResponse) {
      try {
        if (window.onServerToolExecutionsCompleted) {
          window.onServerToolExecutionsCompleted();
        }
      } catch (e) {
        log(`[SSE] Failed to notify UI about completion: ${e}`, "warn");
      }
    }
  }
  
  if (!finalResponse) {
    // Provide better error messaging based on what we received
    const allServerToolsCompleted = Array.from(serverToolStatuses.values()).every(
      status => status.state === "completed" || status.state === "failed"
    );
    
    if (serverToolStatuses.size > 0 && allServerToolsCompleted) {
      log(`[SSE] Stream ended after all server tools completed, but final response was lost`, "error");
      throw new Error("Connection lost after completing tools. Please try again.");
    }
    
    throw new Error("Connection lost before receiving response. Please try again.");
  }
  
  return finalResponse;
}

/**
 * Retry helper with exponential backoff for network errors.
 * 
 * @param {Function} fn - Async function to retry
 * @param {number} maxRetries - Maximum number of retries (default: 3)
 * @param {number} baseDelay - Base delay in ms (default: 1000)
 * @param {AbortSignal|null} abortSignal - Optional abort signal
 * @returns {Promise<any>} - Result from function
 */
async function retryWithBackoff(fn, maxRetries = 3, baseDelay = 1000, abortSignal = null) {
  let lastError = null;
  
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    // Check if aborted
    if (abortSignal && abortSignal.aborted) {
      throw new DOMException("User stopped execution", "AbortError");
    }
    
    try {
      return await fn();
    } catch (e) {
      lastError = e;
      
      // Don't retry on user abort
      if (e.name === "AbortError") {
        throw e;
      }
      
      // Don't retry on 4xx client errors (except 408 Request Timeout, 429 Too Many Requests)
      const is4xxError = e.message && /Request failed: (4\d{2})/.test(e.message);
      const statusMatch = e.message && e.message.match(/Request failed: (\d{3})/);
      const statusCode = statusMatch ? parseInt(statusMatch[1]) : null;
      
      if (is4xxError && statusCode !== 408 && statusCode !== 429) {
        log(`[RETRY] Not retrying 4xx client error: ${e.message}`, "warn");
        throw e;
      }
      
      // Don't retry on 5xx server errors (backend should handle retries internally)
      const is5xxError = e.message && /Request failed: (5\d{2})/.test(e.message);
      if (is5xxError) {
        log(`[RETRY] Not retrying 5xx server error: ${e.message}`, "warn");
        throw e;
      }
      
      // Only retry network errors (fetch failures, timeouts, connection drops)
      const isNetworkError = (
        e.name === "TypeError" || // Network errors are typically TypeErrors
        e.message.includes("network") ||
        e.message.includes("Connection lost") ||
        e.message.includes("Connection timeout") ||
        e.message.includes("Failed to fetch") ||
        statusCode === 408 ||
        statusCode === 429
      );
      
      if (!isNetworkError || attempt === maxRetries) {
        log(`[RETRY] Max retries reached or non-retriable error: ${e.message}`, "error");
        throw lastError;
      }
      
      // Calculate delay with exponential backoff + jitter
      const delay = baseDelay * Math.pow(2, attempt) + Math.random() * 1000;
      log(`[RETRY] Attempt ${attempt + 1}/${maxRetries} failed: ${e.message}. Retrying in ${Math.round(delay)}ms...`, "warn");
      
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  
  throw lastError;
}

/** The server error line shown in place of an error text holding a placeholder the request did not carry. */
const WITHHELD_ERROR = "the error text was withheld";

/**
 * One tool round's results as the model reads them. Each call is prepared first (`privacy.preparedCall`): a refused call
 * is not run and gets its fixed result; the others run through `onToolExecution` with the round's scope (`roundScope`:
 * its recorder, and the context and sent texts a request the tool makes filters with), which every call gets on its
 * `options` (`privacyRound`), and a call's model-form arguments (`modelFormArguments`) on its
 * `forwardedArguments`, passed on as `options.forwardedArguments`. Every output, after the executor's ID translation, is then filtered in
 * one call (`privacy.round`). Throws a `PrivacyFilterError` when the round's filter fails: nothing of it is sent.
 *
 * @param {Array} toolCalls - The round's calls, as the backend sent them.
 * @param {Object} tokenUsage - Passed on to the executor.
 * @param {Function} onToolExecution - `(calls, tokenUsage, round) => [{call_id, output}]`.
 * @param {Object} privacy - The chain's `PrivacyToolLoop`.
 * @returns {Promise<Array>} - `{call_id, output, ...}` per call, in the round's order.
 */
export async function executedToolRound(toolCalls, tokenUsage, onToolExecution, privacy) {
  const recorder = privacy.recorder();
  const prepared = toolCalls.map((call) => ({ id: call?.id, ...privacy.preparedCall(call) }));
  const runnable = prepared.filter((entry) => entry.call).map((entry) => entry.call);
  const ran = runnable.length > 0 ? await onToolExecution(runnable, tokenUsage, privacy.roundScope(recorder)) : [];
  // An executor returns no result for a call it skips (a server-side tool), so results are matched to calls by id.
  const results = prepared.flatMap((entry) => (entry.call
    ? ran.filter((result) => result.call_id === entry.id)
    : [{ call_id: entry.id, output: entry.refused }]));
  const outputs = privacy.round(results.map((result) => result.output || "{}"), recorder);
  return results.map((result, i) => ({ ...result, output: outputs[i] }));
}

/**
 * Build the resumable "connection lost" result returned when an SSE stream is cut
 * in transit. Surfaces THIS request level's input conversation_state as the resume
 * checkpoint (the last good state, carrying every completed tool round). Pure so it
 * can be unit-tested without the fetch/auth machinery around it.
 *
 * @param {Object} payload - The request payload for the level that failed.
 * @param {Error} error - The thrown stream error.
 * @returns {{err: string, connection_lost: true, resume_conversation_state: Object|null, rate_limited?: true}}
 */
function buildConnectionLostResult(payload, error) {
  const limited = error instanceof RateLimitError;
  return {
    err: limited ? error.message : `SSE stream failed: ${error?.message || String(error)}`,
    connection_lost: true,
    resume_conversation_state: payload?.conversation_state || null,
    ...(limited && { rate_limited: true }),
  };
}

/** The privacy refusal that stops a resend of an unchanged body when the chain's check fails, else null. */
function resendStop(privacy) {
  try {
    privacy.check();
    return null;
  } catch (e) {
    log(`[COMPLETIONS] Privacy filter stopped the resend: ${e?.code ?? e}`, "debug");
    return privacyRefusal(e);
  }
}

/** The request gave up on the backend's rate limit: it waited as long as it may, or it is an automatic one. */
class RateLimitError extends Error {
  constructor() {
    super("TabMail is getting too many requests right now. Please try again in a few minutes.");
    this.name = "RateLimitError";
  }
}

/** Waits `ms`, or until the user's Stop, which ends the request. */
function waitOrStop(ms, abortSignal) {
  return new Promise((resolve, reject) => {
    let timer = null;
    const stop = () => {
      clearTimeout(timer);
      reject(new DOMException("User stopped execution", "AbortError"));
    };
    if (abortSignal?.aborted) return stop();
    timer = setTimeout(() => {
      abortSignal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    abortSignal?.addEventListener("abort", stop, { once: true });
  });
}

/**
 * The settings a request sends, read once at its start and used by every round and every try of it (#468): web search,
 * and the user's own keys per tier (none on TabMail's models). Not among them: "turn off all AI", checked before every
 * send, and the server, which goes with the signed-in session's token (switching it signs out first).
 */
export async function requestSettings() {
  const settings = { webSearchEnabled: false, byok: null };
  try {
    const { getWebSearchEnabled } = await import("../../config/modules/webSearch.js");
    settings.webSearchEnabled = await getWebSearchEnabled();
    log(`[COMPLETIONS] Web search enabled: ${settings.webSearchEnabled}`);
  } catch (e) {
    log(`[COMPLETIONS] Failed to get web search setting, defaulting to disabled: ${e}`, "warn");
  }
  try {
    const { buildByokPayload } = await import("./byokStorage.js");
    const byok = await buildByokPayload();
    if (byok && Object.keys(byok).length > 0) settings.byok = byok;
  } catch (e) {
    log(`[COMPLETIONS] BYOK config read failed (continuing on pool): ${e}`, "warn");
  }
  return settings;
}

/**
 * Send a turn-based chat request.
 * Handles tool execution loop automatically: each round is one send, tried again on its own when the network fails, so a
 * round whose tools already ran is never sent again (#476). A round that carries finished tool rounds and still fails
 * ends the request as a lost connection, which keeps them (`buildConnectionLostResult`).
 *
 * @param {Object} payload - Request payload
 * @param {Array} payload.messages - Chat messages
 * @param {Array} [payload.tools] - Optional client-side tools
 * @param {boolean} [payload.disable_tools] - Optional: disable all tools
 * @param {Object} [payload.conversation_state] - Optional: state from previous turn
 * @param {AbortSignal|null} abortSignal - Optional abort signal
 * @param {Function|null} onToolExecution - Optional callback when tools need execution: `(calls, tokenUsage, round)`,
 *   where `round` is the round's privacy scope (its recorder at `round.recorder`), passed to each call as
 *   `options.privacyRound`
 * @param {boolean} [noRetry] - Send each round once
 * @param {Object} [options.settings] - The request's settings (`requestSettings`), read here when not given; a
 *   `payload.byok` (the connectivity test's) stands in for the saved keys
 * @param {boolean} [options.automatic] - A request the user did not start: a 429 to its first round ends it
 * @returns {Promise<Object>} - Final response with assistant, token_usage, etc.
 */
export async function sendChatCompletions(payload, abortSignal = null, onToolExecution = null, noRetry = false, privacy = null, { settings = null, automatic = false } = {}) {
  settings ??= await requestSettings();
  if (payload.byok) settings = { ...settings, byok: payload.byok };

  // The request's one privacy loop, made here when none is given: every send below (each round, each try, the 429 and
  // re-auth resends) gets the same one, so the request's own texts are filtered once and resent as filtered. A config
  // that cannot be read stops the request; nothing is sent.
  if (!privacy) {
    try {
      privacy = await singleLoop(TEXT_READER);
    } catch (e) {
      log(`[COMPLETIONS] Privacy filter unavailable: ${e?.code ?? e}`, "debug");
      return privacyRefusal(e);
    }
  }

  for (let round = payload, first = true; ; first = false) {
    const send = () => sendRound(round, { abortSignal, onToolExecution, privacy, settings, endsOnRateLimit: automatic && first });
    let answer;
    try {
      answer = await (noRetry ? send() : retryWithBackoff(send, 3, 1000, abortSignal));
    } catch (e) {
      // The user's Stop and AI turned off end the request as themselves.
      if (e.name === "AbortError" || e.name === "PrivacyOptOutError") throw e;
      if (round.conversation_state) return buildConnectionLostResult(round, e);
      if (e instanceof RateLimitError) return { err: e.message, rate_limited: true };
      throw e;
    }
    if (!answer.nextRound) return answer;
    round = answer.nextRound;
  }
}

/** One round of `sendChatCompletions`: its final answer, or `{ nextRound }`, the next round's payload, once its tools ran. */
async function sendRound(payload, { abortSignal, onToolExecution, privacy, settings, endsOnRateLimit }) {
  const sentAt = Date.now();
  // Check 403 backoff before doing any work
  checkForbiddenBackoff();

  const endpointType = getEndpointType(payload.messages);

  // Privacy: allow users to opt out from sending any email data to TabMail backend.
  // This hard-blocks ALL AI calls (chat, tools, autocomplete, summaries, etc).
  await assertAiBackendAllowed(`llm.sendChatCompletions endpoint=${endpointType}`);

  // The request as sent: its own texts filtered (or the held first round, resent after the chain's check), after the
  // opt-out check so AI turned off refuses first. Any failure stops the request before any fetch and is returned,
  // never thrown, so no retry resends it.
  let sendPayload;
  try {
    sendPayload = privacy.prepare(payload);
  } catch (e) {
    log(`[COMPLETIONS] Privacy filter stopped the request: ${e?.code ?? e}`, "debug");
    return privacyRefusal(e);
  }
  const base = await getBackendUrl(endpointType);
  const url = `${base}/${endpointType}/completions/chat`;
  
  // The backend filters its tools by web_search_enabled, and picks the tier that applies from the system prompt; a
  // default install carries no `byok`.
  const payloadWithOptions = {
    ...sendPayload,
    web_search_enabled: settings.webSearchEnabled,
    ...(privacy.flagged && { [FLAG_KEY]: true }),
    ...(settings.byok && { byok: settings.byok }),
  };

  log(`[COMPLETIONS] Sending request to ${url}`);
  log(`[COMPLETIONS] Payload keys: ${Object.keys(payloadWithOptions).join(', ')}`);
  
  // Get access token
  const { getAccessToken, noTokenText } = await import("./supabaseAuth.js");
  const accessToken = await getAccessToken();
  if (!accessToken) {
    throw new Error(await noTokenText("Not authenticated. Please sign in."));
  }

  // Every send applies the AI setting as it goes out, after every wait before
  // it: nothing between this check and the first send below waits.
  await assertAiBackendAllowed(`llm.sendChatCompletions send endpoint=${endpointType}`);

  // Make request
  let response;

  // Connection timeout: abort if we can't reach the server within 15 seconds.
  // This only covers DNS/TCP/TLS/response-headers. Once the SSE stream starts,
  // readSSEStream's STREAM_TIMEOUT_MS (60s) + backend keepalives handle liveness.
  const CONNECT_TIMEOUT_MS = 15000;
  let connectTimer = null;
  let internalAbortController = null;
  let effectiveSignal = abortSignal;

  try {
    // Get client version from manifest
    let clientVersion = "1.0.9"; // Default fallback
    try {
      clientVersion = browser.runtime.getManifest().version;
    } catch (e) {
      log(`[COMPLETIONS] Failed to get manifest version: ${e}`, "warn");
    }

    // The backend picks this add-on's prompts and chat tools by X-Client-Protocol;
    // X-Client-Version is the add-on's own version.
    const requestHeaders = (token) => ({
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`,
      "X-Client-Version": clientVersion,
      "X-Client-Protocol": SETTINGS.protocolVersion,
    });
    const headers = requestHeaders(accessToken);
    if (!abortSignal) {
      internalAbortController = new AbortController();
      effectiveSignal = internalAbortController.signal;
      connectTimer = setTimeout(() => {
        log(`[COMPLETIONS] Connection timeout (${CONNECT_TIMEOUT_MS}ms) — aborting fetch`, "warn");
        internalAbortController.abort();
      }, CONNECT_TIMEOUT_MS);
    }

    const fetchOptions = {
      method: "POST",
      headers: headers,
      body: JSON.stringify(payloadWithOptions),
      signal: effectiveSignal,
    };

    response = await ownServerFetch(url, fetchOptions);

    // Connection established — clear the connect timeout.
    // From here, SSE stream timeout (STREAM_TIMEOUT_MS) + keepalives take over.
    if (connectTimer) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
    
    // Handle throttling (429): wait as long as the backend asks, up to `rateLimitMaxWaitSeconds` in all.
    const { rateLimitFallbackSeconds, rateLimitMaxWaitSeconds } = SETTINGS.aiRequestLimits;
    let throttleRetryCount = 0;
    let waitedSeconds = 0;
    let throttleBubble = null;
    // The throttle callback that was sent 'start'; it alone is sent 'end'.
    let throttleCallback = null;

    // Every exit from the throttle wait (success, refusal or any error) clears
    // the waiting indicator and signals the throttle end, once, to the callback
    // that was signalled its start.
    try {
      while (response.status === 429) {
        // Only an unreadable answer is reported as the rate limit; every other error here (a dropped connection, the
        // user's Stop, a sign-in failure, the AI setting's refusal) ends the request as itself.
        const body = await response.text();
        let retryAfter;
        let currentRate;
        let limit;
        try {
          const errorData = JSON.parse(body);
          retryAfter = errorData.retry_after_seconds > 0 ? errorData.retry_after_seconds : rateLimitFallbackSeconds;
          currentRate = errorData.current_rate || 0;
          limit = errorData.limit || 0;
        } catch (jsonError) {
          log(`[COMPLETIONS] [THROTTLE] Failed to parse 429 response (${jsonError}) - may indicate server issue`, "warn");
          // If we can't parse the 429 response, break to avoid infinite loop
          throw new Error("Rate limit active but unable to determine retry parameters. Please try again later.");
        }

        await noteRateLimited(retryAfter);
        if (endsOnRateLimit || waitedSeconds + retryAfter > rateLimitMaxWaitSeconds) throw new RateLimitError();
        waitedSeconds += retryAfter;

        throttleRetryCount++;
        log(`[COMPLETIONS] [THROTTLE] Rate limited (${currentRate}/${limit} tokens/min) - retry #${throttleRetryCount} after ${retryAfter}s`, "info");
        
        // Notify throttle callback if provided
        if (throttleRetryCount === 1 && window._tabmailThrottleCallback) {
          throttleCallback = window._tabmailThrottleCallback;
          try {
            throttleCallback('start');
          } catch (_) {}
        }
        
        // Create or update throttle waiting indicator (styled as tool reply with indent)
        try {
          if (!throttleBubble) {
            const { createNewAgentBubble } = await import("../../chat/chat.js");
            throttleBubble = await createNewAgentBubble("");
            // Force tool styling (indent, opacity, icon) even outside active tool session
            throttleBubble.classList.add("tool");
          }
          const { setBubbleText } = await import("../../chat/modules/helpers.js");
          setBubbleText(throttleBubble, "Taking a little longer ... [upgrade to Pro](https://tabmail.ai/pricing.html) for faster responses.");
        } catch (e) {
          log(`[COMPLETIONS] Failed to update throttle UI: ${e}`, "warn");
        }
        
        await waitOrStop(retryAfter * 1000, abortSignal);

        // Retry request
        log(`[COMPLETIONS] [THROTTLE] Retrying after throttle wait...`, "info");
        const retryAccessToken = await getAccessToken();
        if (!retryAccessToken) {
          throw new Error("Lost authentication during throttle retry");
        }

        // Every send applies the AI setting, not only the first: the setting may
        // have been turned off during the wait or the token lookup. Nothing
        // between this check and the resend waits.
        await assertAiBackendAllowed(`llm.sendChatCompletions throttle retry endpoint=${endpointType}`);
        // The chain's check before the same body goes again: another request on a shared context may have found a
        // value since, which an earlier text of this chain holds bare. A stop is returned, never thrown.
        const throttleStop = resendStop(privacy);
        if (throttleStop) return throttleStop;

        // Re-arm connect timeout for the retry fetch
        if (internalAbortController && !internalAbortController.signal.aborted) {
          connectTimer = setTimeout(() => {
            log(`[COMPLETIONS] [THROTTLE] Connection timeout on retry — aborting`, "warn");
            internalAbortController.abort();
          }, CONNECT_TIMEOUT_MS);
        }

        response = await ownServerFetch(url, {
          method: "POST",
          headers: requestHeaders(retryAccessToken),
          body: JSON.stringify(payloadWithOptions),
          signal: effectiveSignal,
        });

        // Clear connect timeout on successful connection
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
      }
    } finally {
      // Remove throttle waiting indicator
      if (throttleBubble) {
        try {
          throttleBubble.remove();
        } catch (e) {
          log(`[COMPLETIONS] Failed to remove throttle bubble: ${e}`, "warn");
        }
      }

      // Notify the throttle callback that was told it started that it ended
      if (throttleCallback) {
        try {
          throttleCallback('end');
        } catch (_) {}
      }
    }
    
    // Handle auth errors
    if (!response.ok) {
      const { isAuthError, handleAuthError } = await import("./supabaseAuth.js");
      if (isAuthError(response)) {
        // Server responded (401/403) — it's reachable, just an auth issue.
        noteServerHealth(true);
        log(`[COMPLETIONS] Auth error detected (${response.status}), checking auth state`);
        const authResult = await handleAuthError(response);
        if (authResult === "consent_required") {
          log(`[COMPLETIONS] Consent required`);
          recordForbidden();
          throw new Error(
            `Consent required before you can use TabMail features.\n\n` +
            `Please complete consent here: ${await (await import("./supabaseAuth.js")).consentPageUrl()}`
          );
        } else if (authResult === null) {
          log(`[COMPLETIONS] Feature disabled`);
          recordForbidden();
          throw new Error(`Feature disabled. This endpoint requires a different authentication tier.`);
        } else if (authResult === true) {
          // Retry after re-auth. The backoff ends only when the retry succeeds: a server that refuses
          // every renewed session is asked less and less often.
          log(`[COMPLETIONS] Re-authentication successful, retrying`);
          const newAccessToken = await getAccessToken();
          if (!newAccessToken) {
            throw new Error("Failed to get access token after re-auth");
          }

          // The resend applies the AI setting too: it may have been turned off
          // while signing in again or during the token lookup. Nothing between
          // this check and the resend waits.
          await assertAiBackendAllowed(`llm.sendChatCompletions re-auth retry endpoint=${endpointType}`);
          // The chain's check before the same body goes again, as for the throttle resend.
          const reauthStop = resendStop(privacy);
          if (reauthStop) return reauthStop;

          response = await ownServerFetch(url, {
            method: "POST",
            headers: requestHeaders(newAccessToken),
            body: JSON.stringify(payloadWithOptions),
            signal: abortSignal,
          });

          if (!response.ok) {
            recordForbidden();
            const txt = await response.text();
            throw new Error(`Request failed after re-auth: ${response.status} ${txt}`);
          }
        } else {
          recordForbidden();
          throw new Error(await noTokenText(`Authentication required. Please sign in and try again.`));
        }
      } else {
        // Server responded but with a non-auth error: 5xx = backend unhealthy,
        // 4xx = reachable & healthy (bad request). Drives the "server" dot.
        noteServerHealth(response.status < 500);
        const txt = await response.text();
        throw new Error(`Request failed: ${response.status} ${txt}`);
      }
    }

    // Success — reset 403 backoff
    resetForbiddenBackoff();
    // Server responded OK — backend is reachable & healthy.
    noteServerHealth(true);
  } catch (e) {
    // Check if this is a throttling-related error (normal behavior, not an error)
    const isThrottleError = e instanceof RateLimitError || (e && e.message && (
      e.message.includes("Rate limit active") ||
      e.message.includes("retry parameters")
    ));

    if (isThrottleError) {
      log(`[COMPLETIONS] [THROTTLE] ${e.message}`, "warn");
    } else {
      log(`[COMPLETIONS] Request failed: ${e}`, "error");
    }

    // Passive "server" health: if the fetch never produced a response, we
    // couldn't reach the backend (network error / connect-timeout) → unhealthy.
    // Exclude USER-initiated aborts (external abortSignal) — those aren't a
    // server outage. A connect-timeout sets internalAbortController.signal.aborted.
    if (!response) {
      const userAborted = e?.name === "AbortError" && !(internalAbortController?.signal.aborted);
      if (!userAborted) {
        noteServerHealth(false);
      }
    }

    // Convert internal connection-timeout AbortError to a regular Error
    // so retryWithBackoff treats it as a retriable network error instead
    // of a user-initiated cancel.
    if (e.name === "AbortError" && internalAbortController?.signal.aborted) {
      throw new Error(`Connection timeout (${CONNECT_TIMEOUT_MS}ms)`);
    }
    throw e;
  }
  
  // Check if response is SSE stream (text/event-stream) or JSON
  const contentType = response.headers.get("Content-Type") || "";
  
  if (contentType.includes("text/event-stream")) {
    // SSE stream response - read events
    log(`[COMPLETIONS] Received SSE stream response`);
    
    try {
      let data = await readSSEStream(response, abortSignal, onToolExecution, privacy);
      await noteAnswer(data, settings.byok, sentAt);
      
      log(`[COMPLETIONS] SSE stream completed, processing final response`);
  
  // Check for errors
      if (data.error || data.err) {
        log(`[COMPLETIONS] Server returned error (len=${String(data.error || data.err).length})`, "error");
        return { err: `Server error: ${privacy.shown(data.error || data.err) ?? WITHHELD_ERROR}`, ...(data.error_code ? { error_code: data.error_code } : {}) };
      }
      
      // Check if this is a final response or needs tool execution
      if (data.tool_calls && Array.isArray(data.tool_calls) && data.tool_calls.length > 0) {
        log(`[COMPLETIONS] Received ${data.tool_calls.length} tool calls from SSE stream, need to execute`);
        
        // Execute tools if callback provided
        if (onToolExecution && typeof onToolExecution === 'function') {
          try {
            // Notify inline status about client-side tool execution
            try {
              if (window._tabmailStatusCallback && data.tool_calls.length > 0) {
                const firstName = data.tool_calls[0]?.function?.name || "";
                const label = data.tool_calls.length === 1 && firstName
                  ? `Running ${firstName.replace(/_/g, " ")}\u2026`
                  : `Running ${data.tool_calls.length} tools\u2026`;
                window._tabmailStatusCallback(label);
              }
            } catch (_) {}

            // Execute all tools and collect results
            const toolResults = await executedToolRound(data.tool_calls, data.token_usage, onToolExecution, privacy);

            log(`[COMPLETIONS] Tool execution completed, ${toolResults.length} results`);

            // Revert inline status to thinking before continuing
            try {
              if (window._tabmailStatusCallback) {
                window._tabmailStatusCallback("Thinking\u2026");
              }
            } catch (_) {}
            
            // Build conversation state from response
            const conversationState = data.conversation_state || {};
            const harmonyMessages = conversationState.harmony_messages || [];
            
            // Append tool results to conversation
            for (const result of toolResults) {
              const toolMsg = {
                role: "tool",
                content: result.output || "{}",
                tool_call_id: result.call_id,
              };
              harmonyMessages.push(toolMsg);
            }
            
            // Update conversation state
            conversationState.harmony_messages = harmonyMessages;
            
            // Continue to next turn with tool results
            return { nextRound: { ...payload, conversation_state: conversationState } };
          } catch (e) {
            if (e instanceof PrivacyFilterError) {
              log(`[COMPLETIONS] Privacy filter stopped the tool round: ${e.code}`, "debug");
              return privacyRefusal(e);
            }
            log(`[COMPLETIONS] Tool execution failed: ${e}`, "error");
            return { err: `Tool execution failed: ${e.message || String(e)}` };
          }
        } else {
          // No callback provided, return tool calls for manual execution
          log(`[COMPLETIONS] No tool execution callback, returning tool calls`);
          return {
            tool_calls: data.tool_calls,
            token_usage: data.token_usage,
            conversation_state: data.conversation_state,
          };
        }
      }
      
      // Final response from SSE stream
      log(`[COMPLETIONS] Received final response from SSE stream`);

      // The answer's real values back, the first step after decoding.
      try {
        data = privacy.restored(data);
      } catch (e) {
        log(`[COMPLETIONS] Privacy filter refused the answer: ${e?.code ?? e}`, "debug");
        return privacyRefusal(e);
      }
      
      // Handle thinking
      if (data.thinking) {
        setThink(data.thinking);
        log(`[COMPLETIONS] Captured thinking (len=${data.thinking.length})`);
      }
      
      // Log token usage including reasoning tokens
      if (data.token_usage) {
        const usage = data.token_usage;
        const reasoningTokens = usage.reasoning_tokens || 0;
        const outputTokens = usage.output_tokens || 0;
        const inputTokens = usage.input_tokens || 0;
        const totalTokens = usage.total_tokens || 0;
        const contextLimit = usage.context_limit || 0;
        const usagePercentage = usage.usage_percentage || 0;
        
        log(
          `[Token Usage] Total: ${totalTokens}/${contextLimit} (${usagePercentage}%) | Input: ${inputTokens} | Output: ${outputTokens} (Reasoning: ${reasoningTokens}, Content: ${outputTokens - reasoningTokens})`
        );
      }
      
      return data;
      
    } catch (e) {
      if (e.name === "AbortError") {
        log(`[COMPLETIONS] SSE stream aborted by user`, "info");
        throw e;
      }
      // Stream cut in transit (truncated `final` → JSON.parse threw, or stream
      // ended with no `final`). Mark it resumable and surface THIS level's input
      // conversation_state — the last good checkpoint, already carrying every
      // completed tool round. The caller re-runs only the failed round.
      log(`[COMPLETIONS] SSE stream failed: ${e}`, "error");
      return buildConnectionLostResult(payload, e);
    }
  }
  
  // JSON response (non-streaming mode)
  log(`[COMPLETIONS] Received JSON response`);
  
  let data;
  try {
    data = await response.json();
  } catch (e) {
    log(`[COMPLETIONS] Failed to parse response: ${e}`, "error");
    throw new Error(`Failed to parse server response: ${e.message || String(e)}`);
  }
  
  await noteAnswer(data, settings.byok, sentAt);
  log(`[COMPLETIONS] Response keys: ${Object.keys(data).join(', ')}`);
  
  // Check for errors
  if (data.error) {
    log(`[COMPLETIONS] Server returned error (len=${String(data.error).length})`, "error");
    return { err: `Server error: ${privacy.shown(data.error) ?? WITHHELD_ERROR}`, ...(data.error_code ? { error_code: data.error_code } : {}) };
  }
  
  // Check if this is a final response or needs tool execution
  if (data.tool_calls && Array.isArray(data.tool_calls) && data.tool_calls.length > 0) {
    log(`[COMPLETIONS] Received ${data.tool_calls.length} tool calls, need to execute`);
    
    // Execute tools if callback provided
    if (onToolExecution && typeof onToolExecution === 'function') {
      try {
        // Notify inline status about client-side tool execution
        try {
          if (window._tabmailStatusCallback && data.tool_calls.length > 0) {
            const firstName = data.tool_calls[0]?.function?.name || "";
            const label = data.tool_calls.length === 1 && firstName
              ? `Running ${firstName.replace(/_/g, " ")}\u2026`
              : `Running ${data.tool_calls.length} tools\u2026`;
            window._tabmailStatusCallback(label);
          }
        } catch (_) {}

        // Execute all tools and collect results
        const toolResults = await executedToolRound(data.tool_calls, data.token_usage, onToolExecution, privacy);

        log(`[COMPLETIONS] Tool execution completed, ${toolResults.length} results`);

        // Revert inline status to thinking before continuing
        try {
          if (window._tabmailStatusCallback) {
            window._tabmailStatusCallback("Thinking\u2026");
          }
        } catch (_) {}

        // Build conversation state from response
        const conversationState = data.conversation_state || {};
        const harmonyMessages = conversationState.harmony_messages || [];

        // Append tool results to conversation
        for (const result of toolResults) {
          const toolMsg = {
            role: "tool",
            content: result.output || "{}",
            tool_call_id: result.call_id,
          };
          harmonyMessages.push(toolMsg);
        }
        
        // Update conversation state
        conversationState.harmony_messages = harmonyMessages;
        
        // Continue to next turn with tool results
        return { nextRound: { ...payload, conversation_state: conversationState } };
      } catch (e) {
        if (e instanceof PrivacyFilterError) {
          log(`[COMPLETIONS] Privacy filter stopped the tool round: ${e.code}`, "debug");
          return privacyRefusal(e);
        }
        log(`[COMPLETIONS] Tool execution failed: ${e}`, "error");
        return { err: `Tool execution failed: ${e.message || String(e)}` };
      }
    } else {
      // No callback provided, return tool calls for manual execution
      log(`[COMPLETIONS] No tool execution callback, returning tool calls`);
      return {
        tool_calls: data.tool_calls,
        token_usage: data.token_usage,
        conversation_state: data.conversation_state,
      };
    }
  }
  
  // Final response
  log(`[COMPLETIONS] Received final response`);

  // The answer's real values back, the first step after decoding.
  try {
    data = privacy.restored(data);
  } catch (e) {
    log(`[COMPLETIONS] Privacy filter refused the answer: ${e?.code ?? e}`, "debug");
    return privacyRefusal(e);
  }
  
  // Handle thinking
  if (data.thinking) {
    setThink(data.thinking);
    log(`[COMPLETIONS] Captured thinking (len=${data.thinking.length})`);
  }
  
  // Log token usage including reasoning tokens
  if (data.token_usage) {
    const usage = data.token_usage;
    const reasoningTokens = usage.reasoning_tokens || 0;
    const outputTokens = usage.output_tokens || 0;
    const inputTokens = usage.input_tokens || 0;
    const totalTokens = usage.total_tokens || 0;
    const contextLimit = usage.context_limit || 0;
    const usagePercentage = usage.usage_percentage || 0;
    
    log(
      `[Token Usage] Total: ${totalTokens}/${contextLimit} (${usagePercentage}%) | Input: ${inputTokens} | Output: ${outputTokens} (Reasoning: ${reasoningTokens}, Content: ${outputTokens - reasoningTokens})`
    );
  }
  
  return data;
}

// Test-only: reset the passive server-health dedup so each test case starts from
// a clean slate (the real signal dedups across the module's lifetime).
function _resetServerHealthSignal() {
  _lastNotedServerHealthy = null;
}

export const _testExports = { checkForbiddenBackoff, recordForbidden, resetForbiddenBackoff, getEndpointType, readSSEStream, buildConnectionLostResult, noteServerHealth, _resetServerHealthSignal };

/**
 * Process JSON response from LLM - strips markdown code fences and parses JSON.
 * 
 * @param {string} rawText - Raw response text
 * @returns {Object} - Parsed JSON object or {message: rawText} on failure
 */
export function processJSONResponse(rawText) {
  const txt = withoutCodeFence(rawText);
  try {
    const obj = JSON.parse(txt);
    return obj;
  } catch (e) {
    // Not JSON – fall through to raw text.
    log(`processJSONResponse failed to parse JSON: ${e}`);
  }

  return { message: rawText };
}

/** `rawText` trimmed, without an optional Markdown code fence (```json ... ```) around it. */
function withoutCodeFence(rawText) {
  // Attempt to extract a clean JSON payload first.
  let txt = (rawText || "").trim();

  // Strip optional Markdown-style code fences (```json ... ```)
  if (txt.startsWith("```")) {
    // Remove the opening fence (``` or ```json) including the first optional newline.
    txt = txt.replace(/^```(?:json)?\n?/i, "");

    // Locate the corresponding closing fence. Anything after it will be ignored.
    const closingIdx = txt.indexOf("```");
    if (closingIdx !== -1) {
      const afterFence = txt.slice(closingIdx + 3);
      if (afterFence.trim()) {
        log(
          `processJSONResponse encountered extra content after closing code fence – ignoring it.`,
          "warn"
        );
      }
      txt = txt.slice(0, closingIdx);
    }
  }
  return txt;
}

/** The privacy reader of an answer `processJSONResponse` reads: its decode step alone, the fence strip and the parse
 *. An answer it cannot decode is restored as text, and `processJSONResponse` then falls back as before. */
export const FENCED_JSON_READER = jsonReader((text) => {
  try {
    return JSON.parse(withoutCodeFence(text));
  } catch (_) {
    return null;
  }
});

/**
 * Helper – parse assistant response for email_edit workflow (v1.5.16+).
 *
 * Recognises the delta format:
 *   Response: ...
 *   +To: Name <email>, Name <email>        // recipients to ADD to To
 *   -To: email, email                      // recipients to REMOVE from To (or `*` = clear)
 *   +Cc: ... / -Cc: ... / +Bcc: ... / -Bcc: ... (analogous)
 *   Subject: ...
 *   Body: ...
 *
 * The six delta lines are optional. When NEITHER `+X:` nor `-X:` is present for
 * a field, its delta comes back as `undefined` — client keeps the existing
 * recipients untouched. When either is present, the field's delta is
 * `{ adds: [{name,email}], removes: [email|"*"] }`.
 *
 * @param {string} rawText - Raw response text
 * @returns {Object} - { subject?, body?, toDelta?, ccDelta?, bccDelta?, message? }
 */
export function processEditResponse(rawText) {
  let txt = (rawText || "").trim();

  // Parse plain text lines for "Subject:" and "Body:"
  const subjectMatch = txt.match(/^Subject:\s*(.*)$/im);
  const bodyMatch = txt.match(/^Body:\s*([\s\S]*)$/im);

  const toDelta = parseDeltaForField(txt, "To");
  const ccDelta = parseDeltaForField(txt, "Cc");
  const bccDelta = parseDeltaForField(txt, "Bcc");

  if (subjectMatch || bodyMatch || toDelta !== undefined || ccDelta !== undefined || bccDelta !== undefined) {
    return {
      subject: subjectMatch ? subjectMatch[1].trim() : undefined,
      body: bodyMatch ? bodyMatch[1].trim() : undefined,
      toDelta,
      ccDelta,
      bccDelta,
    };
  }

  return { message: rawText };
}

/**
 * Build a delta object for one recipient field by looking for both `+<field>:`
 * and `-<field>:` lines in the response. Returns `undefined` when neither line
 * is present (meaning: field should be untouched). Otherwise returns
 * `{ adds, removes }` where `adds` is `[{name,email}]` and `removes` is a list
 * of lowercased emails (with `"*"` preserved as a literal clear-all sentinel).
 */
export function parseDeltaForField(rawText, field) {
  const addRaw = extractLabelLine(rawText, "+", field);
  const removeRaw = extractLabelLine(rawText, "-", field);
  if (addRaw === undefined && removeRaw === undefined) return undefined;

  const adds = [];
  if (addRaw !== undefined) {
    for (const entry of splitCommaRespectingQuotes(addRaw)) {
      const parsed = splitNameAndEmail(entry);
      if (parsed.email) adds.push(parsed);
    }
  }
  const removes = [];
  if (removeRaw !== undefined) {
    for (const entry of splitCommaRespectingQuotes(removeRaw)) {
      const trimmed = entry.trim();
      if (trimmed === "*") {
        removes.push("*");
      } else {
        const parsed = splitNameAndEmail(trimmed);
        if (parsed.email) removes.push(parsed.email.toLowerCase());
      }
    }
  }
  return { adds, removes };
}

/**
 * Extract the raw content after a `{prefix}{label}:` line (e.g. `+To:` or `-Cc:`).
 * Returns `undefined` if that line is absent, otherwise a trimmed string (possibly empty).
 */
export function extractLabelLine(rawText, prefix, label) {
  const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp("^" + escapeRe(prefix) + escapeRe(label) + ":[ \\t]*(.*)$", "im");
  const m = (rawText || "").match(re);
  if (!m) return undefined;
  return (m[1] || "").trim();
}

/**
 * Split a comma-separated recipient list into entries, ignoring commas that
 * appear inside quoted display names or inside angle-bracket email parts.
 */
export function splitCommaRespectingQuotes(raw) {
  const s = String(raw || "");
  if (!s) return [];
  const items = [];
  let current = "";
  let inQuotes = false;
  let inAngles = false;
  for (const ch of s) {
    if (ch === '"') { inQuotes = !inQuotes; current += ch; continue; }
    if (ch === "<") { inAngles = true; current += ch; continue; }
    if (ch === ">") { inAngles = false; current += ch; continue; }
    if (ch === "," && !inQuotes && !inAngles) {
      const t = current.trim();
      if (t) items.push(t);
      current = "";
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail) items.push(tail);
  return items;
}

/** Split `Name <email>` / `<email>` / `email` into `{ name, email }`. */
export function splitNameAndEmail(entry) {
  const trimmed = String(entry || "").trim();
  const m = trimmed.match(/^(.*?)(?<!\s)\s*<([^<>]+)>\s*$/);
  if (m) {
    let name = (m[1] || "").trim();
    if (name.startsWith('"') && name.endsWith('"') && name.length >= 2) {
      name = name.slice(1, -1);
    }
    return { name, email: (m[2] || "").trim() };
  }
  return { name: "", email: trimmed };
}

/**
 * Whether the backend sends this add-on the summary, the precache reply and compose edits as JSON:
 * its protocol is at or above `SETTINGS.structuredJsonProtocolVersion`. The backend applies the same
 * rule (the marker file that switches it is numbered at that version), so each reader picks its
 * format from this, never by guessing from the answer.
 */
export function takesStructuredJson(version = SETTINGS.protocolVersion) {
  const parts = (v) => String(v).split(".").map(Number);
  const have = parts(version);
  const need = parts(SETTINGS.structuredJsonProtocolVersion);
  for (let i = 0; i < need.length; i++) {
    if ((have[i] || 0) !== need[i]) return (have[i] || 0) > need[i];
  }
  return true;
}

/** The JSON object `text` holds, else null. The backend sends the bare object, never fenced. */
function jsonObject(text) {
  try {
    const value = JSON.parse(String(text || "").trim());
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch (_) {
    return null;
  }
}

/** The privacy reader of the 2.0.0 answers (`processSummaryJson`, `processReplyJson`, `readEditAnswer`): their decode
 * step alone. */
export const STRUCTURED_JSON_READER = jsonReader(jsonObject);

/** Trimmed, or "" when not a string. */
function trimmedString(value) {
  return typeof value === "string" ? value.trim() : "";
}

/** Trimmed on one line; "" when empty or the model's word "None" (the todo and reminder fields). */
function oneLineField(value) {
  const text = trimmedString(typeof value === "string" ? value.replace(/\n/g, " ") : value);
  return text.toLowerCase() === "none" ? "" : text;
}

/**
 * Read a summary the backend sends as JSON (protocol 2.0.0 and later):
 * `{"todos": [..], "summary": "..", "reminder": {"due_date", "due_time", "content"}, "text_message": ".."}`,
 * the reminder fields null for none. Returns the same object `processSummaryResponse` returns, so the
 * cache and everything that reads it are unchanged: todos as one bullet-joined line ("• a • b", and
 * "• None" for none, as the backend writes an empty list in labelled text), the
 * blurb on one line, a reminder only with content, its time only as HH:MM. `text_message` is for the
 * iOS chat view and is not read here. Null when `text` is not that object: the caller then caches
 * nothing, and the summary is asked for again later.
 */
export function processSummaryJson(text) {
  const object = jsonObject(text);
  if (!object) return null;
  const todos = (Array.isArray(object.todos) ? object.todos : [])
    .map(oneLineField)
    .filter(Boolean)
    .map((todo) => `• ${todo}`)
    .join(" ") || "• None";
  const reminder = object.reminder && typeof object.reminder === "object" ? object.reminder : {};
  const content = oneLineField(reminder.content);
  let reminderObj = null;
  if (content) {
    const dueTime = oneLineField(reminder.due_time);
    reminderObj = {
      dueDate: oneLineField(reminder.due_date) || null,
      dueTime: /^\d{2}:\d{2}$/.test(dueTime) ? dueTime : null,
      content,
    };
  }
  return { todos, blurb: trimmedString(object.summary).replace(/\n/g, " ").trim(), reminder: reminderObj };
}

/**
 * Read a precache reply the backend sends as JSON (protocol 2.0.0 and later):
 * `{"subject": "..", "body": "..", "text_message": "..", "change_command": ".."}`. Returns the body,
 * or null when `text` is not that object or its body is blank: the caller then stores no reply.
 */
export function processReplyJson(text) {
  const object = jsonObject(text);
  if (!object) return null;
  const body = trimmedString(object.body);
  return body ? body : null;
}

/** One address and nothing else: no space, comma or angle bracket, exactly one "@". */
const SINGLE_ADDRESS_RE = /^[^\s@,<>]+@[^\s@,<>]+$/;

/**
 * One recipient field's change from a JSON compose edit: `undefined` when both lists are empty (the
 * field is untouched), else `{ adds: [{name,email}], removes: [email|"*"] }` as `parseDeltaForField`
 * returns it. Null when an item is malformed: not a list, an add or removal that is not one
 * address, or `"*"` beside other removals. Each item may be written `Name <address>`.
 */
function jsonRecipientDelta(addList, removeList) {
  if (!Array.isArray(addList) || !Array.isArray(removeList)) return null;
  const adds = [];
  for (const item of addList) {
    if (!item || typeof item !== "object") return null;
    const parsed = splitNameAndEmail(trimmedString(item.email));
    if (!SINGLE_ADDRESS_RE.test(parsed.email)) return null;
    adds.push({ name: trimmedString(item.name) || parsed.name, email: parsed.email });
  }
  const removes = [];
  for (const item of removeList) {
    const trimmed = trimmedString(item);
    if (trimmed === "*") {
      removes.push("*");
      continue;
    }
    const parsed = splitNameAndEmail(trimmed);
    if (!SINGLE_ADDRESS_RE.test(parsed.email)) return null;
    removes.push(parsed.email.toLowerCase());
  }
  if (removes.includes("*") && removes.length !== 1) return null;
  if (adds.length === 0 && removes.length === 0) return undefined;
  return { adds, removes };
}

/**
 * Read a compose edit the backend sends as JSON (protocol 2.0.0 and later): `response`, the six
 * recipient changes (`add_to` items `{name, email}`, `remove_to` items an email or `"*"` to clear the
 * field, likewise cc and bcc), `subject`, `body`, `text_message` and `change_command`. Returns the same
 * object `processEditResponse` returns. A blank subject keeps the draft's subject (undefined). An
 * answer that is not that object, has a blank body or a malformed recipient item gives
 * `{ message: undefined }`, which the caller treats as an edit with no body (it retries once, then
 * fails visibly). `response`, `text_message` and `change_command` are for the iOS chat view and are
 * not read here.
 */
export function processEditJson(rawText) {
  const object = jsonObject(rawText);
  const body = object && typeof object.body === "string" ? object.body : "";
  if (!object || !body.trim()) return { message: undefined };
  const toDelta = jsonRecipientDelta(object.add_to, object.remove_to);
  const ccDelta = jsonRecipientDelta(object.add_cc, object.remove_cc);
  const bccDelta = jsonRecipientDelta(object.add_bcc, object.remove_bcc);
  if (toDelta === null || ccDelta === null || bccDelta === null) return { message: undefined };
  const subject = trimmedString(object.subject);
  return {
    subject: subject ? subject : undefined,
    body: body.trim(),
    toDelta,
    ccDelta,
    bccDelta,
  };
}

/** Read a compose edit in the format this add-on's protocol gets: JSON from 2.0.0, labelled text below. */
export function readEditAnswer(rawText) {
  return takesStructuredJson() ? processEditJson(rawText) : processEditResponse(rawText);
}

/**
 * Parse summary response into structured format.
 * Extracts todos, blurb, and reminder from LLM response.
 * 
 * @param {string} text - Raw summary response
 * @returns {Object} - {todos: string, blurb: string, reminder: {dueDate: string|null, content: string}|null}
 */
export function processSummaryResponse(text) {
  // 1. Pre-clean: strip markdown heading markers like "##" or "###" that the LLM might insert.
  //    We remove only the leading hash symbols so the actual section headers ("Todos:") remain.
  const preCleaned = text.replace(/^#+\s*/gm, "");

  let todosSection = "";
  let twoLineSection = "";
  let reminderDueDateSection = "";
  let reminderDueTimeSection = "";
  let reminderContentSection = "";

  const regexTodos = /Todos:\s*([\s\S]*?)(?:Two-line summary:|$)/i;
  const regexTwoLine = /Two-line summary:\s*([\s\S]*?)(?:Reminder due date:|$)/i;
  // Due date stops at "Reminder due time:" or "Reminder content:" (backward compat if time field absent)
  const regexReminderDueDate = /Reminder due date:\s*([\s\S]*?)(?:Reminder due time:|Reminder content:|$)/i;
  const regexReminderDueTime = /Reminder due time:\s*([\s\S]*?)(?:Reminder content:|$)/i;
  const regexReminderContent = /Reminder content:\s*([\s\S]*?)$/i;

  const todosMatch = preCleaned.match(regexTodos);
  if (todosMatch) {
    todosSection = todosMatch[1].trim();
  }

  const twoLineMatch = preCleaned.match(regexTwoLine);
  if (twoLineMatch) {
    twoLineSection = twoLineMatch[1].trim();
  }

  const reminderDueDateMatch = preCleaned.match(regexReminderDueDate);
  if (reminderDueDateMatch) {
    reminderDueDateSection = reminderDueDateMatch[1].trim();
  }

  const reminderDueTimeMatch = preCleaned.match(regexReminderDueTime);
  if (reminderDueTimeMatch) {
    reminderDueTimeSection = reminderDueTimeMatch[1].trim();
  }

  const reminderContentMatch = preCleaned.match(regexReminderContent);
  if (reminderContentMatch) {
    reminderContentSection = reminderContentMatch[1].trim();
  }

  // 2. Normalise the Todos list into the bullet-delimited format expected by the banner UI.
  let todosClean = "";
  if (todosSection) {
    // Split on newlines, discard empties, strip common list prefixes ("1.", "-", etc.).
    const rawItems = todosSection
      .split(/\n+/)
      .map((l) => l.trim())
      .filter(Boolean);
    const cleanedItems = rawItems.map((line) =>
      line.replace(/^(\d+[\.)]|[-*•])\s*/, "").trim()
    );
    if (cleanedItems.length) {
      todosClean = cleanedItems
        .map((it) => `• ${it}`)
        .join(" ")
        .trim();
    }
  }

  // Fallback if we didn't manage to parse any list items.
  if (!todosClean) {
    todosClean = todosSection.replace(/\n/g, " ").trim();
  }

  const blurbClean = twoLineSection.replace(/\n/g, " ").trim();
  
  // 3. Parse reminder due date, due time, and content
  let reminderObj = null;

  const dueDateClean = reminderDueDateSection.replace(/\n/g, " ").trim();
  const dueTimeClean = reminderDueTimeSection.replace(/\n/g, " ").trim();
  const contentClean = reminderContentSection.replace(/\n/g, " ").trim();

  log(`[LLM] Parsing reminder - dueDate len=${dueDateClean.length}, dueTime len=${dueTimeClean.length}, content len=${contentClean.length}`);

  // Check if we have valid reminder content
  if (contentClean && contentClean.toLowerCase() !== "none" && contentClean !== "") {
    // Parse due date - backend post-processor converts relative dates to YYYY-MM-DD
    // We accept YYYY-MM-DD format here; if format is invalid, set to null
    let dueDate = null;

    if (dueDateClean && dueDateClean.toLowerCase() !== "none" && dueDateClean !== "") {
      // Check for full YYYY-MM-DD format (backend should have converted relative dates)
      if (/^\d{4}-\d{2}-\d{2}$/.test(dueDateClean)) {
        dueDate = dueDateClean;
        log(`[LLM] ✓ Valid reminder parsed (content len=${contentClean.length})`);
      } else {
        // Backend should have converted this - log warning if it didn't
        log(`[LLM] ⚠️ Unexpected date format from backend (len=${dueDateClean.length}), expected YYYY-MM-DD`, "warn");
        // Still store it - might be a relative date that wasn't converted
        dueDate = dueDateClean;
      }
    }

    // Parse due time - HH:MM format (24-hour)
    let dueTime = null;
    if (dueTimeClean && dueTimeClean.toLowerCase() !== "none" && dueTimeClean !== "") {
      if (/^\d{2}:\d{2}$/.test(dueTimeClean)) {
        dueTime = dueTimeClean;
        log(`[LLM] ✓ Valid reminder time parsed`);
      } else {
        log(`[LLM] ⚠️ Unexpected time format (len=${dueTimeClean.length}), expected HH:MM`, "warn");
      }
    }

    reminderObj = {
      dueDate: dueDate,
      dueTime: dueTime,
      content: contentClean
    };
  } else {
    log(`[LLM] No valid reminder content found (content len=${contentClean.length})`);
  }

  return { todos: todosClean, blurb: blurbClean, reminder: reminderObj };
}

/**
 * Lightweight semaphore to throttle concurrent heavy LLM calls.
 */
const _llmSemaphore = {
  current: 0,
  queue: [],
};

async function _acquire() {
  if (_llmSemaphore.current < SETTINGS.maxAgentWorkers) {
    _llmSemaphore.current += 1;
    return;
  }
  return new Promise((resolve) => _llmSemaphore.queue.push(resolve));
}

function _release() {
  _llmSemaphore.current = Math.max(0, _llmSemaphore.current - 1);
  const next = _llmSemaphore.queue.shift();
  if (next) {
    _llmSemaphore.current += 1;
    next();
  }
}

/** `sendChat`'s own step on a text answer: a loop's restore checks its result too. */
const sendChatProjection = (text) => normalizeUnicode(text.trim());

/** A request chain for `sendChat` requests (`options.privacyLoop`) on `scope`, read with `reader` (`TEXT_READER`, or the
 * caller's JSON reader; always given, as iOS requires it): every request given it continues the chain, so its own texts
 * are filtered once and the records it hands back are sent as they are. */
export function sendChatLoop(scope, reader) {
  return new PrivacyToolLoop(reader, scope, { projection: sendChatProjection });
}

/**
 * Send a chat completion request.
 * Unified API for all LLM interactions: simple completions, tool execution, etc.
 *
 * @param {Array} messages - Chat messages
 * @param {Object} options - Options
 * @param {boolean} options.ignoreSemaphore - Bypass concurrency guard
 * @param {boolean} options.disableTools - Disable server-side tools (default: true)
 * @param {AbortController} options.abortController - Abort controller for cancellation
 * @param {Function} options.onToolExecution - Callback for client-side tool execution
 * @param {Object} options.privacyReader - How the caller reads the answer (`TEXT_READER` when not given, or a JSON reader
 *   whose decode step is the caller's own parse): a JSON answer's strings are restored after that parse, before the
 *   caller's reader
 * @param {Object} options.privacyLoop - The chain this request belongs to (`sendChatLoop`): a chat turn, a scheduled task
 *   run, a reply or compose edit job. Without one the request is its own chain, on a fresh context. The chain's reader
 *   reads the answer, so a request given both a chain and `privacyReader` is refused, with nothing sent.
 * @param {Function} options.privacyScope - `(engine) => scope` (`PrivacyLoopScope`): this request starts a chain of its
 *   own on that scope, read with `privacyReader`, flagged as a continuing scope is (a reply job, a compose edit, the FSM
 *   planner). A config that cannot be read returns the privacy stop, as for a request with no scope.
 * @param {{automatic: boolean, held: boolean, ended: boolean}} options.job - The queue job this request belongs to. A
 *   request that a limit refuses (its key was rejected or is limited, or it gave up on the rate limit) sets `held`, so
 *   the queue keeps the job. An `automatic` job, one the user did not start, sends nothing with a key its provider
 *   rejected or that waits for its provider; its request waits out the backend's rate limit once, holding no worker
 *   slot, and ends at its own first 429. A rejected key and the 429 set `ended` too, and the job sends nothing more; a
 *   limited key holds only the requests that run on it.
 * @param {Object} options.settings - The settings of the operation this request is a part of (`requestSettings`)
 * @returns {Promise<Object|null>} - { assistant, token_usage, refined_kb, ... } or null on network error
 */
export async function sendChat(
  messages,
  {
    ignoreSemaphore = false,
    disableTools = true,
    abortController = null,
    onToolExecution = null,
    conversation_state = null,
    privacyReader = null,
    privacyLoop = null,
    privacyScope = null,
    job = null,
    settings = null,
  } = {}
) {
  if (!Array.isArray(messages) || messages.length === 0) {
    log("sendChat called with empty messages", "error");
    return null;
  }

  const payload = {
    messages,
    client_timestamp_ms: Date.now(),
    disable_tools: disableTools,
    ...(!disableTools && { client_timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
    // RESUME: when a prior turn was cut off in transit, the caller passes the
    // last good conversation_state so the backend continues from completed tool
    // rounds instead of restarting. Omitted (no key) for normal sends.
    ...(conversation_state && { conversation_state }),
  };

  let acquired = false;
  let endKeyTurn = null;
  try {
    settings ??= await requestSettings();

    for (let waited = false; ; waited = true) {
      if (!ignoreSemaphore) {
        await _acquire();
        acquired = true;
      }
      if (!job?.automatic) break;
      const wait = await rateLimitWaitMs();
      if (job.ended || (wait > 0 && waited) || (await carriesRejectedKey(settings.byok))) {
        job.held = job.ended = true;
        return { err: "Automatic AI requests are held." };
      }
      if (wait === 0) {
        endKeyTurn = await takeKeyTurn(messages[0].content, settings.byok);
        if (endKeyTurn) break;
        job.held = true;
        return { err: "Automatic AI requests are held." };
      }
      if (acquired) _release();
      acquired = false;
      await waitOrStop(wait, null);
    }

    // The caller's chain, or one fresh loop for this request. A text answer's normalize step below is the loop's
    // projection: the restore checks its result too.
    let privacy = privacyLoop;
    try {
      if (privacyLoop && (privacyReader || privacyScope)) throw new PrivacyFilterError("readerConflict");
      if (privacyScope) privacy = sendChatLoop(privacyScope(await bundledEngine()), privacyReader ?? TEXT_READER);
      privacy ??= await singleLoop(privacyReader ?? TEXT_READER, { projection: sendChatProjection });
    } catch (e) {
      log(`sendChat privacy filter unavailable: ${e?.code ?? e}`, "debug");
      return privacyRefusal(e);
    }

    const json = await sendChatCompletions(
      payload,
      abortController?.signal || null,
      onToolExecution,
      false,
      privacy,
      { settings, automatic: !!job?.automatic }
    );

    if (job && (json.rate_limited || json.error_code === KEY_REJECTED)) job.held = job.ended = true;
    if (job && json.error_code === KEY_LIMITED) job.held = true;
    if (json.err) {
      // A privacy stop is logged only with debug logging on.
      log(`sendChat error (len=${String(json.err).length})`, json[PRIVACY_REFUSED] ? "debug" : "error");
      return json;
    }

    // Log token usage including reasoning tokens
    if (json.token_usage) {
      const usage = json.token_usage;
      const reasoningTokens = usage.reasoning_tokens || 0;
      const outputTokens = usage.output_tokens || 0;
      const inputTokens = usage.input_tokens || 0;
      const totalTokens = usage.total_tokens || 0;
      const contextLimit = usage.context_limit || 0;
      const usagePercentage = usage.usage_percentage || 0;

      log(
        `[sendChat Token Usage] Total: ${totalTokens}/${contextLimit} (${usagePercentage}%) | Input: ${inputTokens} | Output: ${outputTokens} (Reasoning: ${reasoningTokens}, Content: ${outputTokens - reasoningTokens})`
      );

      if (json.thinking) {
        log(`[sendChat Thinking] Captured ${json.thinking.length} chars of reasoning`);
      }
    }

    // A refined KB's stored form, as `refined_kb` comes (a writer trims both as it trims today): encoded with the request's
    // entries when it was flagged (`restored`), else its text with none.
    if (json && typeof json.refined_kb === "string" && !json.refined_kb_encoded) json.refined_kb_encoded = { text: json.refined_kb, values: [] };

    // The reasoning's stored form, the same way.
    if (json && typeof json.thinking === "string" && !json.thinking_encoded) json.thinking_encoded = { text: json.thinking, values: [] };

    // Normalize assistant text if present. A JSON answer is normalized in model form, then decoded by the caller's
    // parse, each decoded string restored and the tree encoded again for the caller's own reader.
    if (json && typeof json.assistant === "string") {
      json.assistant = normalizeUnicode(json.assistant.trim());
      // The form a caller stores (`encodedAnswer`): a JSON answer's model form, a text answer's encoded form, normalized
      // as the answer is.
      if (privacy.reader.kind === "json") json.assistant_encoded = privacy.encodedAnswer(json.assistant);
      else if (json.assistant_encoded) json.assistant_encoded = { ...json.assistant_encoded, text: normalizeUnicode(json.assistant_encoded.text.trim()) };
      else json.assistant_encoded = { text: json.assistant, values: [] };
      if (privacy.reader.kind === "json") {
        try {
          json.assistant = privacy.restoredAnswer(json.assistant);
        } catch (e) {
          log(`sendChat privacy filter refused the answer: ${e?.code ?? e}`, "debug");
          return privacyRefusal(e);
        }
      }
    }

    return json || { err: "Empty response from server" };
  } catch (e) {
    if (e.name === "AbortError") {
      log(`sendChat aborted`, "info");
      return { err: "User cancelled response." };
    }
    log(`sendChat network error: ${e}`, "error");
    return null;
  } finally {
    endKeyTurn?.();
    if (acquired) _release();
  }
}

