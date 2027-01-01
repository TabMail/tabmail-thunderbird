/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// email_archive.js – FSM tool to list + archive emails, with optional override IDs

// FSM tool — requires user confirmation before executing.
// `fsm = true` lets core.js classify this tool as FSM (multi-step / confirmation-required).
export const fsm = true;

import { log } from "../../agent/modules/utils.js";
import { createNewAgentBubble } from "../chat.js";
import { ctx, initFsmSession } from "../modules/context.js";
import { emailLines, withNotFound } from "../modules/saveConfirm.js";

async function normalizeArgs(args = {}) {
  const a = args || {};
  const out = {};

  // Optional list of unique_ids to override tag-based listing. `internal_ids` stays out only when none are given: an
  // empty one says that none of the emails named was found.
  const named = [a.unique_ids || []].flat();
  if (named.length > 0) {
    out.internal_ids = [];
    try {
      const { resolveUniqueMessageKey } = await import("../../agent/modules/utils.js");
      const resolvedIds = [];
      const notFound = new Set(named);
      
      for (const uniqueId of named) {
        if (uniqueId && typeof uniqueId === 'string') {
          log(`[TMDBG Tools] email_archive: Processing unique_id: '${uniqueId}'`);
          const resolved = await resolveUniqueMessageKey(uniqueId);
          if (resolved) {
            resolvedIds.push(resolved.weID);
            notFound.delete(uniqueId);
            log(`[TMDBG Tools] email_archive: Resolved unique_id '${uniqueId}' to ${resolved.weID} internal ID`);
          } else {
            log(`[TMDBG Tools] email_archive: Failed to resolve unique_id '${uniqueId}'`, "warn");
          }
        } else {
          log(`[TMDBG Tools] email_archive: Invalid unique_id: ${JSON.stringify(uniqueId)}`, "warn");
        }
      }
      
      if (resolvedIds.length > 0) {
        out.internal_ids = resolvedIds;
        out.not_found = notFound.size;
        log(`[TMDBG Tools] email_archive: Resolved ${named.length} unique_ids to ${resolvedIds.length} total internal IDs`);
      }
    } catch (e) {
      log(`[TMDBG Tools] email_archive: Error resolving unique_ids: ${e}`, "error");
    }
  }

  // Optional confirm flag (default false)
  if (typeof a.confirm === "boolean") {
    out.confirm = a.confirm;
  } else {
    out.confirm = false;
  }

  return out;
}

export const _testExports = { normalizeArgs };

export async function run(args = {}, options = {}) {
  try {
    log(`[TMDBG Tools] email_archive: Tool called with keys: ${Object.keys(args || {}).join(",")}`);

    // Immediately schedule the actual routine to the next frame to let WS set up the waiter
    try {
      requestAnimationFrame(() => {
        _runArchiveEmails(args, options).catch((e) => {
          try { log(`[TMDBG Tools] email_archive scheduled run failed: ${e}`, "error"); } catch (_) {}
        });
      });
      log(`[TMDBG Tools] email_archive: scheduled _runArchiveEmails for next frame`);
    } catch (e) {
      log(`[TMDBG Tools] email_archive: failed to schedule _runArchiveEmails: ${e}`, "error");
    }

    // Inform WS layer this is an FSM tool
    const pid = options && typeof options.callId === "string" ? options.callId : options.callId || null;
    return { fsm: true, tool: "email_archive", pid, startedAt: Date.now() };
  } catch (e) {
    log(`[TMDBG Tools] email_archive failed: ${e}`, "error");
    // For FSM tools, handle errors by setting fail state, not returning error objects
    const errorMsg = String(e || "unknown error in email_archive");
    try {
      const pid = ctx.activePid || ctx.activeToolCallId || 0;
      if (pid) {
        ctx.fsmSessions[pid] = ctx.fsmSessions[pid] || {};
        ctx.fsmSessions[pid].failReason = errorMsg;
      }
    } catch (_) {}
    ctx.state = "exec_fail";
    const core = await import("../fsm/core.js");
    await core.executeAgentAction();
  }
}

async function _runArchiveEmails(args = {}, options = {}) {
  const norm = await normalizeArgs(args);
  // Stopped while they were looked up: no card, the next message is a new one.
  if (options.stopped?.aborted) return;

  // Mark FSM context and enter initial state (FSM state name stays email_archive_list)
  try { ctx.activeToolCallId = options?.callId || ctx.activeToolCallId || null; } catch (_) {}
  ctx.toolExecutionMode = "email_archive";
  ctx.state = "email_archive_list";

  // Initialize FSM session and attach override if provided
  try {
    const pid = ctx.activeToolCallId || 0;
    if (pid) {
      // Initialize FSM session with system prompt
      initFsmSession(pid, "email_archive");

      // Attach override internal IDs if provided
      if (norm.internal_ids) {
        ctx.fsmSessions[pid].overrideInternalIds = norm.internal_ids.slice();
        ctx.fsmSessions[pid].notFound = norm.not_found;
        log(`[TMDBG Tools] email_archive: Using override internal_ids count=${norm.internal_ids.length}`);
      } else {
        log(`[TMDBG Tools] email_archive: No override internal_ids provided; will use tag-based listing.`);
      }
      log(`[TMDBG Tools] email_archive: Initialized FSM session with system prompt for pid=${pid}`);
      ctx.activePid = pid;
      ctx.awaitingPid = pid;
    }
  } catch (_) {}

  // Record that we entered the initial FSM state for this tool in session history
  try {
    const pid = ctx.activePid || ctx.activeToolCallId || 0;
    if (pid) {
      ctx.fsmSessions[pid].fsmPrevState = "email_archive_list";
    }
  } catch (_) {}

  // Use the agent bubble from tool orchestration
  let agentBubble = options.agentBubble;
  if (!agentBubble) {
    log(`[TMDBG Tools] email_archive: No agent bubble provided, creating fallback`, "warn");
    agentBubble = await createNewAgentBubble("Preparing archive list...");
  }

  // Kick off FSM immediately now that waiter should be registered
  const core = await import("../fsm/core.js");
  await core.executeAgentAction();
}

// FSM tool completion handler – optional, report simple outcome
export async function completeExecution(currentState, prevState) {
  const pid = ctx.activePid || ctx.activeToolCallId || 0;
  return withNotFound(outcome(prevState), ctx.fsmSessions?.[pid]?.notFound);
}

function outcome(prevState) {
  const pid = ctx.activePid || ctx.activeToolCallId || 0;
  const sess = pid && ctx.fsmSessions ? ctx.fsmSessions[pid] : null;
  const failReason = (pid && ctx.fsmSessions && ctx.fsmSessions[pid] && ctx.fsmSessions[pid].failReason) || "";
  if (failReason) {
    log(`[TMDBG Tools] email_archive.completeExecution: failed (len=${String(failReason).length})`);
    return `Failed: ${failReason}`;
  }
  // If previous state was email_archive_execute, consider success
  if (prevState === "email_archive_execute" && sess?.archiveResult) {
    const { requested, archived, notMoved = [] } = sess.archiveResult;
    log(`[TMDBG Tools] email_archive.completeExecution: archived ${archived} of ${requested} via FSM`);
    if (archived === requested) {
      return archived === 1 ? "Selected email archived." : `All ${requested} selected emails archived.`;
    }
    return `Archived ${archived} of ${requested} selected emails. Not archived (unchanged):\n${emailLines(notMoved)}`;
  }
  log(`[TMDBG Tools] email_archive.completeExecution: completed`);
  return "Archive workflow completed.";
}

export function resetPaginationSessions() {}

