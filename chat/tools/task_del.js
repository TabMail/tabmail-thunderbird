/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// task_del.js – delete a [Task] entry from user_kb.md by text match (TB 145, MV3)

import { SETTINGS } from "../../agent/modules/config.js";
import { taskCardLines } from "../../agent/modules/kbTaskParser.js";
import { applyKBPatch } from "../../agent/modules/patchApplier.js";
import { editText, removeShownItem, tryEditText } from "../../agent/modules/promptStore.js";
import { decodedLines, decodedText, storedPiece } from "../../agent/modules/storedText.js";
import { log, normalizeUnicode } from "../../agent/modules/utils.js";
import { askBeforeSaving, CHANGED_MEANWHILE, savedOrDeclined } from "../modules/saveConfirm.js";

// FSM tool: asks the user before it deletes, except from the Tasks tab, where the user pressed Delete (`fsm = true`: core.js never runs it without a chat).
export const fsm = true;
export const completeExecution = savedOrDeclined;

export async function run(args = {}, options = {}) {
  try {
    const rawText = typeof args?.text === "string" ? args.text : "";
    const text = normalizeUnicode(rawText || "").trim();
    if (!text) {
      log(`[TMDBG Tools] task_del: missing or empty 'text'`, "error");
      return { error: "missing text" };
    }

    log(`[TMDBG Tools] task_del: searching for a matching task (len=${text.length})`);

    // `statement` is the task it deletes. From the Tasks tab, `options.labels` are the labels it
    // showed for it: exactly those are deleted (DS-DISPLAYED), never re-found by text. Otherwise the KB is
    // read, changed and saved in one hold of the prompt store.
    // `statement` is the task's line: stored (encoded, decoded by `kbValues`) when found here, the Tasks tab's decoded
    // line when deleted by labels.
    let statement;
    let kbValues = [];
    const shownLabels = Array.isArray(options?.labels);
    if (shownLabels) {
      return await save(() => removeShownItem("kb", "task_del", options.labels), () => ({ statement: text, kbValues }), options);
    }
    const edit = async (current, values) => {
      kbValues = values;
      if (!current) {
        log(`[TMDBG Tools] task_del: knowledge base is empty`, "debug");
        return { error: `No scheduled task found matching '${text}'.` };
      }

      // Optional schedule_time for disambiguation
      const scheduleTime = typeof args?.schedule_time === "string" ? args.schedule_time.trim() : "";

      // Find matching [Task] lines.
      // If text starts with "[Task]", it's an exact rawLine match (from settings UI delete).
      // Otherwise, do substring search optionally filtered by schedule_time.
      // The text (restored words) is matched against each line decoded; the stored line is what is deleted.
      const lines = current.split("\n");
      const decoded = await decodedLines(lines, values);
      const isExactMatch = text.startsWith("[Task]");
      const textLower = text.toLowerCase();
      const matches = [];

      for (const [i, line] of lines.entries()) {
        const trimmed = line.trim();
        if (/^(?:-\s*)?\[Task\]/i.test(trimmed)) {
          const statement = trimmed.replace(/^-\s*/, "");
          const shown = decoded[i].trim();
          if (isExactMatch) {
            if (normalizeUnicode(shown.replace(/^-\s*/, "")).toLowerCase() === textLower) {
              matches.push(statement);
            }
          } else {
            if (normalizeUnicode(shown).toLowerCase().includes(textLower)) {
              // If schedule_time provided, further filter by time
              if (scheduleTime && !trimmed.includes(scheduleTime)) continue;
              matches.push(statement);
            }
          }
        }
      }

      if (matches.length === 0) {
        log(`[TMDBG Tools] task_del: no matching task found (len=${text.length})`, "warn");
        return { error: `No scheduled task found matching '${text}'.` };
      }

      if (matches.length > 1 && !isExactMatch) {
        log(`[TMDBG Tools] task_del: ${matches.length} matching tasks found, returning list for clarification`);
        return {
          error: `Multiple scheduled tasks match '${text}'. Include the schedule time to disambiguate.`,
          matches: matches.map(m => storedPiece(options.privacyRound?.recorder, m.replace(/^\[Task\]\s*(?:Schedule|Once)\s*/, ""), values)),
        };
      }

      // Exactly one match — delete it
      // Once asked, only the task the card showed is deleted.
      if (statement !== undefined && matches[0] !== statement) return { error: CHANGED_MEANWHILE };
      statement = matches[0];
      log(`[TMDBG Tools] task_del: found match, deleting (len=${statement.length})`);

      const patchText = `DEL\n${statement}`;
      const updated = applyKBPatch(current, patchText);
      if (updated == null || updated === current) {
        log(`[TMDBG Tools] task_del: applyKBPatch failed or no change`, "error");
        return { error: "failed to delete scheduled task from knowledge base" };
      }
      return { save: updated };
    };

    const stopped = await tryEditText("kb", "task_del", edit);
    if (stopped) return stopped;
    return askBeforeSaving("task_del", options, {
      title: "I found this scheduled task:",
      lines: taskCardLines(await decodedText(statement, kbValues)),
      question: "Should I go ahead and delete it?",
      done: "Scheduled task deleted.",
    }, () => save(() => editText("kb", "task_del", edit), () => ({ statement, kbValues }), options));
  } catch (e) {
    log(`[TMDBG Tools] task_del failed: ${e}`, "error");
    return { error: String(e || "unknown error in task_del") };
  }
}

async function save(remove, removed, options) {
  try {
    const refused = await remove();
    if (refused) return refused;
    const { statement, kbValues } = removed();

    // Notify listeners
    try {
      const evt = SETTINGS?.events?.userKBPromptUpdated || "user-kb-prompt-updated";
      await browser.runtime.sendMessage({ command: evt, key: "user_prompts:user_kb.md", source: "task_del_tool" });
    } catch (e) {
      log(`[TMDBG Tools] task_del: failed to notify listeners: ${e}`, "warn");
    }

    // Trigger KB re-parse. generateKBReminders() handles both [Reminder] and [Task]
    // entries — tasks are a subclass of reminders in the ScheduledItem architecture.
    try {
      const { generateKBReminders } = await import("../../agent/modules/kbReminderGenerator.js");
      generateKBReminders(false).catch(e => {
        log(`[TMDBG Tools] task_del: failed to trigger KB re-parse: ${e}`, "warn");
      });
    } catch (e) {
      log(`[TMDBG Tools] task_del: failed to import/trigger KB re-parse: ${e}`, "warn");
    }

    // Clear execution state for the deleted task so it can fire fresh if recreated
    try {
      const { getTaskHash } = await import("../../agent/modules/kbTaskParser.js");
      const { clearExecutionState } = await import("../../agent/modules/taskScheduler.js");
      // Extract instruction from the deleted statement to compute hash
      // The content key is over the decoded line, as the reminders list computes it.
      const shownStatement = await decodedText(statement, kbValues);
      const instrMatch = shownStatement.match(/,\s*(.+)$/);
      if (instrMatch) {
        const hash = getTaskHash({ instruction: instrMatch[1].trim(), rawLine: shownStatement });
        await clearExecutionState(hash);
      }
    } catch (e) {
      log(`[TMDBG Tools] task_del: failed to clear execution state: ${e}`, "warn");
    }

    log(`[TMDBG Tools] task_del: success`);
    // The model gets the stored line with its own entries (its ids carried); the Tasks tab reads only `ok`.
    return { ok: true, removed: Array.isArray(options?.labels) ? statement : storedPiece(options.privacyRound?.recorder, statement, kbValues) };
  } catch (e) {
    log(`[TMDBG Tools] task_del failed: ${e}`, "error");
    return { error: String(e || "unknown error in task_del") };
  }
}
