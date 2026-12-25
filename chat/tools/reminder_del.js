/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// reminder_del.js – delete a KB reminder or snooze an email-reminder by text match (TB 145, MV3)

import { SETTINGS } from "../../agent/modules/config.js";
import { applyKBPatch } from "../../agent/modules/patchApplier.js";
import { editText, readView, removeShownItem } from "../../agent/modules/promptStore.js";
import { hashReminder } from "../../agent/modules/reminderStateStore.js";
import { decodedLines, decodedText, storedPiece } from "../../agent/modules/storedText.js";
import { log, normalizeUnicode } from "../../agent/modules/utils.js";

/** What the KB edit returns when no KB reminder matches: the email reminders are searched next. */
const NO_KB_MATCH = Symbol("no KB match");

/** Snoozes the one email reminder matching `text`, or says why none was. A reminder's text is matched decoded (as the
 * user and the model read it), both in plain characters like the knowledge base's, and given back stored, through the round's recorder (`recorder`) with its own entries. */
async function deleteEmailReminder(text, recorder) {
  const textLower = text.toLowerCase();
  // No KB match — search email-reminders (message-based) and snooze if found
  log(`[TMDBG Tools] reminder_del: no KB match, searching email-reminders...`);
  try {
    const { buildReminderList, decodedReminders, reminderValues } = await import("../../agent/modules/reminderBuilder.js");
    const { storedPiece } = await import("../../agent/modules/storedText.js");
    const { reminders } = await buildReminderList({ includeDisabled: false });
    const shown = await decodedReminders(reminders);

    const messageMatches = reminders.filter(
      (r, i) => r.source === "message" && normalizeUnicode(shown[i].content || "").toLowerCase().includes(textLower)
    );
    const given = (r) => storedPiece(recorder, r.content, reminderValues(r));

    if (messageMatches.length === 1) {
      return await snoozeEmailReminder(messageMatches[0], given);
    }
    if (messageMatches.length > 1) {
      log(`[TMDBG Tools] reminder_del: ${messageMatches.length} matching email-reminders found`);
      return {
        error: `Multiple email reminders match '${text}'. Please be more specific.`,
        matches: messageMatches.map(given),
      };
    }
  } catch (e) {
    log(`[TMDBG Tools] reminder_del: error searching email-reminders: ${e}`, "warn");
  }

  log(`[TMDBG Tools] reminder_del: no matching reminder found (len=${text.length})`, "warn");
  return { error: `No reminder found matching '${text}'.` };
}

export async function run(args = {}, options = {}) {
  try {
    const rawText = typeof args?.text === "string" ? args.text : "";
    const text = normalizeUnicode(rawText || "").trim();
    if (!text) {
      log(`[TMDBG Tools] reminder_del: missing or empty 'text'`, "error");
      return { error: "missing text" };
    }

    log(`[TMDBG Tools] reminder_del: searching for a matching reminder (len=${text.length})`);

    // `statement` is the reminder it deletes. From the Reminders tab, `options.labels` are the labels it
    // showed for it: exactly those are deleted (DS-DISPLAYED), never re-found by text. Otherwise the KB is
    // read, changed and saved in one hold of the prompt store.
    // `statement` is stored AI text (encoded); `kbValues` are the knowledge base's entries, which decode it.
    let statement;
    let kbValues = [];
    const shownLabels = Array.isArray(options?.labels);
    if (shownLabels) {
      statement = normalizeUnicode(options.labels[0]?.[1] ?? text);
      kbValues = (await readView("kb")).values ?? [];
    }
    const refused = shownLabels ? await removeShownItem("kb", "reminder_del", options.labels) : await editText("kb", "reminder_del", async (current, values) => {
      kbValues = values;
      if (!current) {
        log(`[TMDBG Tools] reminder_del: knowledge base is empty, will check email-reminders`, "debug");
      }

      // Find lines matching reminders that contain the search text
      // Supports both old format "- Reminder:" and new format "- [Reminder]"
      // The text (restored words) is matched against each line decoded; the stored line is what is deleted.
      const lines = current.split("\n");
      const decoded = await decodedLines(lines, values);
      const textLower = text.toLowerCase();
      const matches = [];

      for (const [i, line] of lines.entries()) {
        const trimmed = line.trim();
        // Match lines that start with "- Reminder:" or "- [Reminder]" (KB list format)
        if (/^-\s*(?:Reminder:|\[Reminder\])/i.test(trimmed)) {
          // Check if the reminder content contains the search text (case-insensitive)
          if (normalizeUnicode(decoded[i].trim()).toLowerCase().includes(textLower)) {
            // Extract the raw statement (without leading "- ")
            const statement = trimmed.replace(/^-\s*/, "");
            matches.push(statement);
          }
        }
      }

      // No KB match: the email reminders are searched after this hold (they read the KB themselves).
      if (matches.length === 0) return NO_KB_MATCH;

      if (matches.length > 1) {
        log(`[TMDBG Tools] reminder_del: ${matches.length} matching reminders found, returning list for clarification`);
        return {
          error: `Multiple reminders match '${text}'. Please be more specific.`,
          matches: matches.map(m => storedPiece(options.privacyRound?.recorder, m.replace(/^(?:Reminder:\s*|\[Reminder\]\s*)/, ""), values)),
        };
      }

      // Exactly one match — delete it
      statement = matches[0];
      log(`[TMDBG Tools] reminder_del: found match, deleting (len=${statement.length})`);

      const patchText = `DEL\n${statement}`;
      const updated = applyKBPatch(current, patchText);
      if (updated == null || updated === current) {
        log(`[TMDBG Tools] reminder_del: applyKBPatch failed or no change`, "error");
        return { error: "failed to delete reminder from knowledge base" };
      }
      return { save: updated };
    });
    if (refused === NO_KB_MATCH) return await deleteEmailReminder(text, options.privacyRound?.recorder);
    if (refused) return refused;

    // Notify listeners
    try {
      const evt = SETTINGS?.events?.userKBPromptUpdated || "user-kb-prompt-updated";
      await browser.runtime.sendMessage({ command: evt, key: "user_prompts:user_kb.md", source: "reminder_del_tool" });
    } catch (e) {
      log(`[TMDBG Tools] reminder_del: failed to notify listeners: ${e}`, "warn");
    }

    // Trigger KB reminder update
    try {
      const { generateKBReminders } = await import("../../agent/modules/kbReminderGenerator.js");
      generateKBReminders(false).catch(e => {
        log(`[TMDBG Tools] reminder_del: failed to trigger KB reminder update: ${e}`, "warn");
      });
    } catch (e) {
      log(`[TMDBG Tools] reminder_del: failed to import/trigger KB reminder update: ${e}`, "warn");
    }

    // Clear reached_out flag for this specific reminder only.
    // Parse the statement the same way kbReminderGenerator does to extract
    // the plain content (without [Reminder]/Due prefix), then hash that.
    try {
      const withDateRegex = /^(?:\[Reminder\]|Reminder:)\s*Due\s+\d{4}\/\d{2}\/\d{2}(?:\s+\d{2}:\d{2})?(?:\s+\[[^\]]+\])?,\s*(.+)$/i;
      const noDueRegex = /^(?:\[Reminder\]|Reminder:)\s*(?!Due\s)(.+)$/i;
      const dateMatch = statement.match(withDateRegex);
      const noDueMatch = statement.match(noDueRegex);
      // The content key is over the decoded text, as the reminders list computes it.
      const reminderContent = (await decodedText((dateMatch?.[1] || noDueMatch?.[1] || "").trim(), kbValues)).trim();

      if (reminderContent) {
        const deletedHash = hashReminder({ source: "kb", content: reminderContent });
        const stored = await browser.storage.local.get({ "notifications.reached_out_ids": {} });
        const reachedOutIds = stored["notifications.reached_out_ids"] || {};
        if (reachedOutIds[deletedHash]) {
          delete reachedOutIds[deletedHash];
          await browser.storage.local.set({ "notifications.reached_out_ids": reachedOutIds });
          log(`[TMDBG Tools] reminder_del: cleared reached_out flag for ${deletedHash}`);
        }
      }
    } catch (e) {
      log(`[TMDBG Tools] reminder_del: failed to clear reached_out flags: ${e}`, "warn");
    }

    log(`[TMDBG Tools] reminder_del: success`);
    // The model gets the stored line with its own entries (its ids carried); the Reminders tab reads only `ok`.
    return { ok: true, removed: shownLabels ? statement : storedPiece(options.privacyRound?.recorder, statement, kbValues) };
  } catch (e) {
    log(`[TMDBG Tools] reminder_del failed: ${e}`, "error");
    return { error: String(e || "unknown error in reminder_del") };
  }
}

/**
 * Snooze (disable) an email-reminder via the reminder state store.
 * Same mechanism as the GUI "don't show again" button.
 */
async function snoozeEmailReminder(reminder, given) {
  // The text it gives back, made first: a refused piece snoozes nothing.
  const snoozed = given(reminder);
  log(`[TMDBG Tools] reminder_del: found email-reminder, snoozing (len=${reminder.content.length})`);

  try {
    const { setEnabled } = await import("../../agent/modules/reminderStateStore.js");
    await setEnabled(reminder.hash, false);
  } catch (e) {
    log(`[TMDBG Tools] reminder_del: failed to disable email-reminder: ${e}`, "error");
    // A busy store's notice tells the model to try again in a moment (DS-NO-BUSY-UI).
    return { error: e?.busy === true ? e.message : "failed to disable email reminder" };
  }

  log(`[TMDBG Tools] reminder_del: success (email-reminder snoozed)`);
  return { ok: true, snoozed, source: "email" };
}
