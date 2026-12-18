/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import * as idb from "../../agent/modules/idbStorage.js";
import { sendChat } from "../../agent/modules/llm.js";
import { PRIVACY_REFUSED } from "../../agent/modules/privacyLoop.js";
import { getUserCompositionPrompt } from "../../agent/modules/promptGenerator.js";
import { log } from "../../agent/modules/utils.js";
import { formatTimestampForAgent } from "../../chat/modules/helpers.js";

const PFX = "[AutoGen] ";

export async function generateCorrection(context) {
  const {
    userMessage = "",
    quoteAndSignature = "",
    cursorPosition = 0,
    isLocal = false, // true = local/chunked mode, false = global/full email mode
    subject = "",
    from = "",
    to = "",
    cc = "",
    // Precomputed summary context for the quoted thread (required)
    summaryBlurb,
    summaryDetailed,
    // The summary's hidden values, hidden again where its blurb and detailed summary repeat them
    summaryHidden = [],
    /* starterHistory deprecated – always ignored */
    sessionId = null,
  } = context;

  const draftText = userMessage;

  // Get user composition prompt (will be passed to backend for expansion)
  const userCompositionPrompt = await getUserCompositionPrompt();

  // Choose the appropriate system prompt based on mode
  const systemPrompt = isLocal === true 
    ? "system_prompt_autocomplete_local" 
    : "system_prompt_autocomplete";
  
  log(`${PFX}Mode: ${isLocal === true ? 'LOCAL (chunked)' : 'GLOBAL (full email)'}, prompt: ${systemPrompt}`);

  // Build a single system message that the backend will process
  const systemMsg = {
    role: "system",
    content: systemPrompt,
    sender_info: from || "Not Available",
    user_composition_prompt: userCompositionPrompt || "",
    text_to_correct: draftText || "",
    blurb: summaryBlurb,
    detailed_summary: summaryDetailed,
    subject: subject || "",
    to_info: Array.isArray(to) ? to.join(", ") : to,
    cc_info: Array.isArray(cc) ? cc.join(", ") : cc,
    current_time: formatTimestampForAgent(),
    cursor_position: typeof cursorPosition === "number" ? cursorPosition : 0,
  };

  const resp = await sendChat([systemMsg], { ignoreSemaphore: true, privacySeeded: summaryHidden });
  // A correction the privacy filter stopped (one that does not keep the draft's placeholders in order, or holds one the
  // request did not carry) is dropped like any unusable correction.
  if (resp?.[PRIVACY_REFUSED]) {
    log(`${PFX}Correction stopped by the privacy filter: ${resp.err}`, "debug");
    return null;
  }
  const assistantText = resp?.assistant;
  if (!assistantText) {
    log(`${PFX}Empty assistant response`, "error");
    return null;
  }

  // Persist system message for debugging (without the final assistant suggestion).
  try {
    if (sessionId !== null) {
      await idb.set({ ["activeHistory:" + sessionId]: [systemMsg] });
    }
  } catch (_) {/* ignore */}

  // saveChatLog("tabmail_autocomplete", sessionId !== null ? sessionId : Date.now(), chatHistory.concat(correctionMsg), assistantText);

  return assistantText.trim();
} 