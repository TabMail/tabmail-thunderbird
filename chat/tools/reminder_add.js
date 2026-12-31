/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// reminder_add.js – create a reminder in user_kb.md with automatic formatting (TB 145, MV3)

import { SETTINGS } from "../../agent/modules/config.js";
import { editText } from "../../agent/modules/promptStore.js";
import { entryLine, oneLine, storedArgument, storedPiece } from "../../agent/modules/storedText.js";
import { log, normalizeUnicode } from "../../agent/modules/utils.js";
import { itemReferenceError, withEntry } from "../modules/kbEntry.js";

/**
 * Build a formatted KB reminder entry from structured params.
 * Includes the user's IANA timezone when a due date is present, so the
 * reminder remains correct if the user travels across timezones.
 *
 * New format (v1.2.0+): "[Reminder] Due YYYY/MM/DD HH:MM [TZ], text"
 * Old format (legacy): "Reminder: Due YYYY/MM/DD HH:MM [TZ], text"
 * Both formats are recognized by detection code for backward compatibility.
 *
 * @param {string} text - Reminder text
 * @param {string|null} dueDate - Due date in YYYY/MM/DD format
 * @param {string|null} dueTime - Due time in HH:MM format
 * @returns {string} Formatted KB entry (e.g., "[Reminder] Due 2026/02/07 14:00 [America/New_York], Reply to Prof.")
 */
function formatReminderEntry(text, dueDate, dueTime) {
  const tz = dueDate ? Intl.DateTimeFormat().resolvedOptions().timeZone : null;
  const tzSuffix = tz ? ` [${tz}]` : "";
  if (dueDate && dueTime) {
    return `[Reminder] Due ${dueDate} ${dueTime}${tzSuffix}, ${text}`;
  }
  if (dueDate) {
    return `[Reminder] Due ${dueDate}${tzSuffix}, ${text}`;
  }
  return `[Reminder] ${text}`;
}

export { formatReminderEntry as _testFormatReminderEntry };

export async function run(args = {}, options = {}) {
  try {
    const rawText = typeof args?.text === "string" ? args.text : "";
    const text = oneLine(normalizeUnicode(rawText || ""));
    if (!text) {
      log(`[TMDBG Tools] reminder_add: missing or empty 'text'`, "error");
      return { error: "missing text" };
    }
    const refusal = itemReferenceError(text);
    if (refusal) {
      log(`[TMDBG Tools] reminder_add: rejected, the text names a specific item`, "error");
      return { error: refusal };
    }

    // Validate due_date format if provided (YYYY/MM/DD)
    const dueDate = typeof args?.due_date === "string" ? args.due_date.trim() : null;
    if (dueDate) {
      if (!/^\d{4}\/\d{2}\/\d{2}$/.test(dueDate)) {
        log(`[TMDBG Tools] reminder_add: invalid due_date format (len=${String(dueDate).length})`, "error");
        return { error: "invalid due_date format, expected YYYY/MM/DD" };
      }
    }

    // Validate due_time format if provided (HH:MM)
    const dueTime = typeof args?.due_time === "string" ? args.due_time.trim() : null;
    if (dueTime) {
      if (!/^\d{2}:\d{2}$/.test(dueTime)) {
        log(`[TMDBG Tools] reminder_add: invalid due_time format (len=${String(dueTime).length})`, "error");
        return { error: "invalid due_time format, expected HH:MM" };
      }
    }

    // Build the formatted KB entry. Stored AI text: from the model's own form of the text, its ids in place, with
    // their entries.
    const stored = storedArgument(options, "text", text);
    const { text: entry, values: entryValues } = await entryLine(
      formatReminderEntry(oneLine(normalizeUnicode(stored.text)), dueDate, dueTime), stored.values);
    log(`[TMDBG Tools] reminder_add: formatted entry len=${entry.length}`);

    // The KB read, changed and saved in one hold of the prompt store.
    const refused = await editText("kb", "reminder_add", async (current, values) => {
      const added = await withEntry({ text: entry, values: entryValues }, current, values);
      if (added === null) {
        log(`[TMDBG Tools] reminder_add: the entry can't be added`, "error");
        return { error: "failed to update knowledge base" };
      }

      if (added.edit === null) {
        log(`[TMDBG Tools] reminder_add: no-op (duplicate)`);
        return `No change (duplicate reminder).`;
      }
      return added.edit;
    });
    if (refused) return refused;

    // Notify listeners
    try {
      const evt = SETTINGS?.events?.userKBPromptUpdated || "user-kb-prompt-updated";
      await browser.runtime.sendMessage({ command: evt, key: "user_prompts:user_kb.md", source: "reminder_add_tool" });
    } catch (e) {
      log(`[TMDBG Tools] reminder_add: failed to notify listeners: ${e}`, "warn");
    }

    // Trigger KB reminder update
    try {
      const { generateKBReminders } = await import("../../agent/modules/kbReminderGenerator.js");
      generateKBReminders(false).catch(e => {
        log(`[TMDBG Tools] reminder_add: failed to trigger KB reminder update: ${e}`, "warn");
      });
    } catch (e) {
      log(`[TMDBG Tools] reminder_add: failed to import/trigger KB reminder update: ${e}`, "warn");
    }

    log(`[TMDBG Tools] reminder_add: success`);
    // The stored entry, given back with its own entries (its ids carried).
    return { ok: true, reminder: storedPiece(options.privacyRound?.recorder, entry, entryValues) };
  } catch (e) {
    log(`[TMDBG Tools] reminder_add failed: ${e}`, "error");
    return { error: String(e || "unknown error in reminder_add") };
  }
}
