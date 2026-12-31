/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// kb_add.js – append a single knowledge statement to user_kb.md (TB 141+, MV3)

import { SETTINGS } from "../../agent/modules/config.js";
import { editText } from "../../agent/modules/promptStore.js";
import { decodedText, entryLine, oneLine, storedArgument } from "../../agent/modules/storedText.js";
import { log, normalizeUnicode } from "../../agent/modules/utils.js";
import { itemReferenceError, withEntry } from "../modules/kbEntry.js";
import { askBeforeSaving, savedOrDeclined } from "../modules/saveConfirm.js";

// FSM tool: asks the user before it saves (`fsm = true`: core.js never runs it without a chat).
export const fsm = true;
export const completeExecution = savedOrDeclined;

/** What the edit returns when the entry is not there yet: it is added only once the user has confirmed. */
const NEW_ENTRY = Symbol("new entry");
const NO_CHANGE = "No change (duplicate or unchanged).";
const ADDED = "Added to knowledge base.";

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
    const refusal = itemReferenceError(statement);
    if (refusal) {
      log(`[TMDBG Tools] kb_add: rejected, the statement names a specific item`, "error");
      return { error: refusal };
    }

    log(`[TMDBG Tools] kb_add: starting with statement len=${statement.length}`);
    // Stored AI text: the model's own form of the statement, its ids in place, with their entries.
    const stored = storedArgument(options, "statement", statement);
    const entry = await entryLine(pinnedEntry(oneLine(normalizeUnicode(stored.text))), stored.values);

    const edit = (confirmed) => async (current, values) => {
      if (!current) {
        log(`[TMDBG Tools] kb_add: current KB is empty or missing`, "warn");
      }

      const added = await withEntry(entry, current, values);
      if (added === null) {
        log(`[TMDBG Tools] kb_add: the entry can't be added`, "error");
        return { error: "failed to update knowledge base" };
      }

      if (added.isNew && !confirmed) return NEW_ENTRY;
      if (added.edit === null) {
        log(`[TMDBG Tools] kb_add: no-op (duplicate or unchanged)`);
        return NO_CHANGE;
      }
      return added.edit;
    };

    // An entry already there is not asked about: at most its line takes the hidden values it lacks.
    const present = await save(edit(false));
    if (present !== NEW_ENTRY) return present === ADDED ? NO_CHANGE : present;
    return askBeforeSaving("kb_add", options, {
      title: "I'm ready to add this to your knowledge base:",
      lines: [{ text: await decodedText(entry.text, entry.values) }],
      question: "Should I go ahead and save it?",
      done: "Added to your knowledge base.",
    }, () => save(edit(true)));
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
    return ADDED;
  } catch (e) {
    log(`[TMDBG Tools] kb_add failed: ${e}`, "error");
    return { error: String(e || "unknown error in kb_add") };
  }
}


