/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// kb_add.js – append a single knowledge statement to user_kb.md (TB 141+, MV3)

import { SETTINGS } from "../../agent/modules/config.js";
import { applyKBPatch } from "../../agent/modules/patchApplier.js";
import { editText, tryEditText } from "../../agent/modules/promptStore.js";
import { decodedText, entryLine, oneLine, storedArgument } from "../../agent/modules/storedText.js";
import { log, normalizeUnicode } from "../../agent/modules/utils.js";
import { askBeforeSaving, savedOrDeclined } from "../modules/saveConfirm.js";

// FSM tool: asks the user before it saves (`fsm = true`: core.js never runs it without a chat).
export const fsm = true;
export const completeExecution = savedOrDeclined;

function pinnedEntry(statement) {
  // Prefix with [Pinned] since kb_add is used when user explicitly asks to remember something
  return statement.startsWith("[Pinned]") ? statement : `[Pinned] ${statement}`;
}

export async function run(args = {}, options = {}) {
  try {
    const raw = typeof args?.statement === "string" ? args.statement : "";
    const statement = oneLine(normalizeUnicode(raw || ""));
    if (!statement) {
      log(`[TMDBG Tools] kb_add: missing or empty 'statement'`, "error");
      return { error: "missing statement" };
    }

    log(`[TMDBG Tools] kb_add: starting with statement len=${statement.length}`);
    // Stored AI text: the model's own form of the statement, its ids in place, with their entries.
    const stored = storedArgument(options, "statement", statement);
    const entry = await entryLine(pinnedEntry(oneLine(normalizeUnicode(stored.text))), stored.values);

    const edit = (current, values) => {
      if (!current) {
        log(`[TMDBG Tools] kb_add: current KB is empty or missing`, "warn");
      }

      // A KB patch, in applyKBPatch's format: ADD\n<content>
      const patchText = `ADD\n${entry.text}`;
      const updated = applyKBPatch(current, patchText);
      if (updated == null) {
        log(`[TMDBG Tools] kb_add: applyKBPatch returned null`, "error");
        return { error: "failed to update knowledge base" };
      }

      if (updated === current) {
        log(`[TMDBG Tools] kb_add: no-op (duplicate or unchanged)`);
        return `No change (duplicate or unchanged).`;
      }
      return { save: updated, values: [...values, ...entry.values] };
    };

    const stopped = await tryEditText("kb", "kb_add", edit);
    if (stopped) return stopped;
    return askBeforeSaving("kb_add", options, {
      title: "I'm ready to add this to your knowledge base:",
      lines: [{ text: await decodedText(entry.text, entry.values) }],
      question: "Should I go ahead and save it?",
      done: "Added to your knowledge base.",
    }, () => save(edit));
  } catch (e) {
    log(`[TMDBG Tools] kb_add failed: ${e}`, "error");
    return { error: String(e || "unknown error in kb_add") };
  }
}

async function save(edit) {
  try {
    // The KB read, changed and saved in one hold of the prompt store.
    const refused = await editText("kb", "kb_add", edit);
    if (refused) return refused;

    // Notify listeners (config UI, etc.)
    try {
      const evt = (SETTINGS && SETTINGS.events && SETTINGS.events.userKBPromptUpdated) || "user-kb-prompt-updated";
      await browser.runtime.sendMessage({ command: evt, key: "user_prompts:user_kb.md", source: "kb_add_tool" });
    } catch (e) {
      log(`[TMDBG Tools] kb_add: failed to notify listeners: ${e}`, "warn");
    }

    // Trigger KB reminder update AFTER KB is saved to disk
    // This must happen after storage.save completes to avoid race conditions
    try {
      const { generateKBReminders } = await import("../../agent/modules/kbReminderGenerator.js");
      log(`[TMDBG Tools] kb_add: triggering KB reminder update after KB save`);
      // Use fire-and-forget to avoid blocking, but ensure it runs after save
      generateKBReminders(false).catch(e => {
        log(`[TMDBG Tools] kb_add: failed to trigger KB reminder update: ${e}`, "warn");
      });
    } catch (e) {
      log(`[TMDBG Tools] kb_add: failed to import/trigger KB reminder update: ${e}`, "warn");
    }

    log(`[TMDBG Tools] kb_add: success`);
    return `Added to knowledge base.`;
  } catch (e) {
    log(`[TMDBG Tools] kb_add failed: ${e}`, "error");
    return { error: String(e || "unknown error in kb_add") };
  }
}


