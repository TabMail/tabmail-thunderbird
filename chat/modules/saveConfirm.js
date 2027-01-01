/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// saveConfirm.js – the confirmation card a tool shows before it saves something. The card's states are in
// chat/fsm/saveConfirm.js; this part draws nothing, so a tool that a settings page or the background also runs can
// import it.

import { log } from "../../agent/modules/utils.js";
import { ctx, initFsmSession } from "./context.js";
import { idLine } from "./idTranslator.js";

/** What a card shows can have changed while it was open: nothing is saved then. */
export const CHANGED_MEANWHILE = "It changed while the confirmation was open, so nothing was saved. Look it up again.";

/** The answer to a call that names emails, none of which can be found. */
export const EMAILS_NOT_FOUND = "None of these emails could be found. Use inbox_read or email_search to look them up again, then retry.";

/** The answer to a call about one email that can't be found, or can't be opened. */
export const emailNotFound = (uniqueId, could = "found") =>
  `The email could not be ${could}. Use inbox_read or email_search to look it up again, then retry.\n${idLine("unique_id", uniqueId)}`;

/** The emails an action left as they were, one line each. */
export const emailLines = (uniqueIds) => uniqueIds.map((id) => (id ? idLine("unique_id", id) : "(an email without a number)")).join("\n");

/** A tool's result, with how many of the emails its call named could not be found. */
export function withNotFound(result, count) {
  if (!count) return result;
  const note = `${count} email(s) could not be found.`;
  return typeof result === "string" ? `${result}\n${note}` : { ...result, error: `${result.error}\n${note}` };
}

/**
 * Shows `card` and runs `save` only once the user has confirmed it. The tool returns what this returns.
 * @param {string} tool - The tool's name; its module exports `completeExecution = savedOrDeclined`
 * @param {Object} options - The tool's options. Without a chat (`headlessRun`, no `callId`) nobody can confirm: refused.
 *   So is a call whose turn was stopped while the tool looked things up (`stopped`): the chat no longer waits for it.
 * @param {{ title: string, lines: Array<{label?: string, value?: string, text?: string}>, question: string,
 *   done: string | ((saved: any) => string), failed?: () => string, notFound?: number }} card - `value`: a short value in the label's line; `text`: shown whole,
 *   exactly as written; `done`: said after a save that worked, or made from its result;
 *   `failed`: what is said instead of the result's `error` after one that didn't;
 *   `notFound`: not shown, how many emails the call named that could not be found (`withNotFound`)
 * @param {() => Promise<any>} save - Saves exactly what the card shows; returns the tool's result
 */
export function askBeforeSaving(tool, options, card, save) {
  const pid = options?.callId;
  if (!pid || options.headlessRun) {
    log(`[TMDBG Tools] ${tool}: no chat to confirm in, nothing saved`, "warn");
    return { ok: false, error: `Tool '${tool}' requires user interaction and cannot run in headless mode` };
  }
  if (options.stopped?.aborted) {
    log(`[TMDBG Tools] ${tool}: stopped before its confirmation, nothing saved`);
    return { ok: false, error: "The user stopped this, so nothing was saved." };
  }

  ctx.activeToolCallId = pid;
  ctx.toolExecutionMode = tool;
  Object.assign(initFsmSession(pid, tool), { card, save });
  ctx.activePid = pid;
  ctx.awaitingPid = pid;
  // In the next frame, as every card: by then the chat waits for this call.
  requestAnimationFrame(async () => {
    try {
      ctx.state = "save_confirm_list";
      const core = await import("../fsm/core.js");
      await core.executeAgentAction();
    } catch (e) {
      log(`[TMDBG Tools] ${tool}: the confirmation failed: ${e}`, "error");
    }
  });
  return { fsm: true, tool, pid, startedAt: Date.now() };
}

/** The result of a call that asked: what its `save` returned, or that nothing was saved; then `withNotFound`. */
export async function savedOrDeclined() {
  const session = ctx.fsmSessions[ctx.activePid || ctx.activeToolCallId || 0];
  const result = session && "saved" in session
    ? session.saved
    : { ok: false, error: `The user didn't confirm, so nothing was saved. ${session?.failReason || ""}`.trim() };
  return withNotFound(result, session?.card?.notFound);
}
