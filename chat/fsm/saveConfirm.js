/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// saveConfirm.js – FSM states of the card a tool shows before it saves something (askBeforeSaving)

import { log } from "../../agent/modules/utils.js";
import { relayFsmConfirmation } from "../../chatlink/modules/fsm.js";
import { createNewAgentBubble } from "../chat.js";
import { ctx } from "../modules/context.js";
import { awaitUserInput } from "../modules/converse.js";
import { cardText, cardValue, streamText } from "../modules/helpers.js";

/** The call whose card is open: its session, and only while the chat still waits for it (Stop ends the wait). */
function waitingSession() {
  const pid = ctx.activePid || ctx.activeToolCallId || 0;
  const stopped = !ctx.fsmWaiters[pid] || window.currentChatAbortController?.signal.aborted;
  return stopped ? null : ctx.fsmSessions[pid];
}

function cardLines({ label, value, text }) {
  if (text !== undefined) return [...(label ? [`${label}:`] : []), cardText(text)];
  return [value === undefined ? label : `${label}: ${cardValue(value)}`];
}

/** A bubble of the card of `session`; null, with none left behind, when Stop came before it was drawn. */
async function cardBubble(session, label) {
  const bubble = await createNewAgentBubble(label);
  if (waitingSession() !== session) {
    bubble.remove();
    return null;
  }
  bubble.classList.remove("loading");
  return bubble;
}

export async function runStateSaveConfirmList() {
  const session = waitingSession();
  const card = session?.card;
  if (!card) {
    log(`[SaveConfirm] No call waits for this confirmation, not shown`, "warn");
    return;
  }

  const agentBubble = await cardBubble(session, "Preparing preview...");
  if (!agentBubble) return;
  const assistantText = [card.title, "", ...card.lines.flatMap(cardLines)].join("\n");
  streamText(agentBubble, assistantText);

  const confirmBubble = await cardBubble(session, "Thinking...");
  if (!confirmBubble) return;
  streamText(confirmBubble, card.question);

  try {
    await relayFsmConfirmation(`${assistantText}\n\n${card.question}`, "yes");
  } catch (e) {
    log(`[SaveConfirm] ChatLink relay failed (non-fatal): ${e}`, "warn");
  }

  try {
    ctx.pendingSuggestion = "yes";
    if (window.tmShowSuggestion) window.tmShowSuggestion();
  } catch (_) {}
  awaitUserInput();
}

export async function runStateSaveConfirmExec() {
  const session = waitingSession();
  const save = session?.save;
  if (!save) {
    log(`[SaveConfirm] No call waits for this answer, nothing saved`, "warn");
    return;
  }
  // One answer saves once.
  delete session.save;

  const agentBubble = await createNewAgentBubble("Saving...");
  if (waitingSession() !== session) {
    agentBubble.remove();
    return;
  }
  try {
    session.saved = await save();
  } catch (e) {
    log(`[SaveConfirm] ${session.toolName} failed: ${e}`, "error");
    session.saved = { ok: false, error: String(e) };
  }
  const error = session.saved?.error;
  const { done, failed } = session.card;
  agentBubble.classList.remove("loading");
  streamText(agentBubble, error ? `That didn't work: ${cardValue(failed ? failed() : error)}` : typeof done === "function" ? done(session.saved) : done);

  // Stopped while it saved: the turn is over, and the state may be another card's by now.
  if (waitingSession() !== session) return;
  ctx.state = error ? "exec_fail" : "exec_success";
  const core = await import("./core.js");
  await core.executeAgentAction();
}
