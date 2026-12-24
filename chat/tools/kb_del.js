/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// kb_del.js – remove a single knowledge statement from user_kb.md (TB 141+, MV3)

import { SETTINGS } from "../../agent/modules/config.js";
import { applyKBPatch } from "../../agent/modules/patchApplier.js";
import { editText, tryEditText } from "../../agent/modules/promptStore.js";
import { decodedLines, oneLine } from "../../agent/modules/storedText.js";
import { log, normalizeUnicode } from "../../agent/modules/utils.js";
import { askBeforeSaving, CHANGED_MEANWHILE, savedOrDeclined } from "../modules/saveConfirm.js";

// FSM tool: asks the user before it saves (`fsm = true`: core.js never runs it without a chat).
export const fsm = true;
export const completeExecution = savedOrDeclined;

function buildDelPatch(statement) {
  // Create a KB patch using existing normalization in applyKBPatch path
  // Format: DEL\n<content>
  return `DEL\n${statement}`;
}

export async function run(args = {}, options = {}) {
  try {
    const raw = typeof args?.statement === "string" ? args.statement : "";
    const statement = oneLine(normalizeUnicode(raw || ""));
    if (!statement) {
      log(`[TMDBG Tools] kb_del: missing or empty 'statement'`, "error");
      return { error: "missing statement" };
    }

    log(`[TMDBG Tools] kb_del: starting with statement len=${statement.length}`);

    // The stored line the statement matched, and as the card shows it.
    let found = null;
    let shown = "";
    const edit = async (current, values) => {
      if (!current) {
        log(`[TMDBG Tools] kb_del: current KB is empty or missing`, "warn");
        return { error: "knowledge base is empty" };
      }

      // The statement (restored words) is matched against the decoded lines, each read as one line like the statement, so
      // they stay one to one with the stored lines; the stored line it matched is deleted.
      const lines = current.split("\n");
      const decoded = (await decodedLines(lines, values)).map(oneLine);
      const afterDecoded = applyKBPatch(decoded.join("\n"), buildDelPatch(statement));
      const kept = afterDecoded?.split("\n");
      const index = kept ? decoded.findIndex((line, i) => kept[i] !== line) : -1;
      const updated = index === -1 ? null : applyKBPatch(current, buildDelPatch(lines[index].trim().replace(/^-\s*/, "")));
      if (updated == null) {
        log(`[TMDBG Tools] kb_del: applyKBPatch returned null`, "error");
        return { error: "failed to delete from knowledge base (statement not found)" };
      }

      if (updated === current) {
        log(`[TMDBG Tools] kb_del: no-op (statement not found)`);
        return { error: "statement not found in knowledge base" };
      }
      // Once asked, only the line the card showed is removed.
      if (found !== null && lines[index] !== found) return { error: CHANGED_MEANWHILE };
      found = lines[index];
      shown = decoded[index].replace(/^-\s*/, "");
      return { save: updated };
    };

    const stopped = await tryEditText("kb", "kb_del", edit);
    if (stopped) return stopped;
    return askBeforeSaving("kb_del", options, {
      title: "I found this in your knowledge base:",
      lines: [{ text: shown }],
      question: "Should I go ahead and remove it?",
      done: "Removed from your knowledge base.",
    }, () => save(edit));
  } catch (e) {
    log(`[TMDBG Tools] kb_del failed: ${e}`, "error");
    return { error: String(e || "unknown error in kb_del") };
  }
}

async function save(edit) {
  try {
    // The KB read, changed and saved in one hold of the prompt store.
    const refused = await editText("kb", "kb_del", edit);
    if (refused) return refused;

    // Notify listeners (config UI, etc.)
    try {
      const evt = (SETTINGS && SETTINGS.events && SETTINGS.events.userKBPromptUpdated) || "user-kb-prompt-updated";
      await browser.runtime.sendMessage({ command: evt, key: "user_prompts:user_kb.md", source: "kb_del_tool" });
    } catch (e) {
      log(`[TMDBG Tools] kb_del: failed to notify listeners: ${e}`, "warn");
    }

    // Trigger KB reminder update AFTER KB is saved to disk
    // This must happen after storage.save completes to avoid race conditions
    try {
      const { generateKBReminders } = await import("../../agent/modules/kbReminderGenerator.js");
      log(`[TMDBG Tools] kb_del: triggering KB reminder update after KB save`);
      // Use fire-and-forget to avoid blocking, but ensure it runs after save
      generateKBReminders(false).catch(e => {
        log(`[TMDBG Tools] kb_del: failed to trigger KB reminder update: ${e}`, "warn");
      });
    } catch (e) {
      log(`[TMDBG Tools] kb_del: failed to import/trigger KB reminder update: ${e}`, "warn");
    }

    log(`[TMDBG Tools] kb_del: success`);
    return `Removed from knowledge base.`;
  } catch (e) {
    log(`[TMDBG Tools] kb_del failed: ${e}`, "error");
    return { error: String(e || "unknown error in kb_del") };
  }
}


