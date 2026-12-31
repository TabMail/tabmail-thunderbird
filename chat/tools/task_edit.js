/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// task_edit.js – edit an existing [Task] entry in user_kb.md (TB 145, MV3)
// Finds the task by substring match, then replaces with updated values.
// Only provided fields are changed; omitted fields keep their current values.

import { SETTINGS } from "../../agent/modules/config.js";
import { taskCardLines } from "../../agent/modules/kbTaskParser.js";
import { applyKBPatch } from "../../agent/modules/patchApplier.js";
import { editText, tryEditText } from "../../agent/modules/promptStore.js";
import { decodedLines, decodedText, entryLine, oneLine, storedArgument, storedPiece } from "../../agent/modules/storedText.js";
import { log, normalizeUnicode } from "../../agent/modules/utils.js";
import { itemReferenceError } from "../modules/kbEntry.js";
import { askBeforeSaving, CHANGED_MEANWHILE, savedOrDeclined } from "../modules/saveConfirm.js";

// FSM tool: asks the user before it saves (`fsm = true`: core.js never runs it without a chat).
export const fsm = true;
export const completeExecution = savedOrDeclined;

const TASK_SCHEDULE_REGEX = /^\[Task\]\s*Schedule\s+([\w,]+)\s+(\d{2}:\d{2})(?:\s+\[([^\]]+)\])?,\s*(.+)$/i;
const TASK_ONCE_REGEX = /^\[Task\]\s*Once\s+(\d{4}\/\d{2}\/\d{2})\s+(\d{2}:\d{2})(?:\s+\[([^\]]+)\])?,\s*(.+)$/i;

export async function run(args = {}, options = {}) {
  try {
    const findText = normalizeUnicode(typeof args?.find_text === "string" ? args.find_text : "").trim();
    if (!findText) {
      return { error: "missing find_text" };
    }

    const idRefError = args.text ? itemReferenceError(oneLine(normalizeUnicode(String(args.text)))) : null;
    if (idRefError) {
      log(`[TMDBG Tools] task_edit: rejected, the new instruction names a specific item`, "error");
      return { error: idRefError };
    }

    // Stored AI text: a new instruction is the model's own form of the text, its ids in place, with their entries.
    const argument = args.text ? storedArgument(options, "text", args.text) : null;
    const stored = argument && await entryLine(normalizeUnicode(argument.text), argument.values);
    if (stored && !stored.text) return { error: "missing text" };

    // Sets the task it replaces and the new one. Each is stored (encoded); `entries` decode them: the KB's and the new
    // text's.
    let oldStatement, currentInstruction, newInstruction, newEntry;
    let entries = [];
    const edit = async (current, values) => {
      entries = [...values, ...(stored?.values ?? [])];
      // Load current KB and find matching task. The find text (restored words) is matched against each line
      // decoded; the stored line is what is replaced.
      const lines = current.split("\n");
      const decoded = await decodedLines(lines, values);
      const findLower = findText.toLowerCase();
      const matches = [];

      for (const [i, line] of lines.entries()) {
        const trimmed = line.trim();
        if (/^(?:-\s*)?\[Task\]/i.test(trimmed) && normalizeUnicode(decoded[i].trim()).toLowerCase().includes(findLower)) {
          matches.push(trimmed);
        }
      }

      if (matches.length === 0) {
        return { error: `No scheduled task found matching '${findText}'.` };
      }
      if (matches.length > 1) {
        return {
          error: `Multiple tasks match '${findText}'. Please be more specific.`,
          matches: matches.map(m => storedPiece(options.privacyRound?.recorder, m.replace(/^-\s*/, "").replace(/^\[Task\]\s*/, ""), values)),
        };
      }

      const found = matches[0].replace(/^-\s*/, "");
      // Once asked, only the task the card showed is changed.
      if (oldStatement !== undefined && found !== oldStatement) return { error: CHANGED_MEANWHILE };
      oldStatement = found;

      // Parse the existing task to extract current values
      let currentDays = null, currentDate = null, currentTime = null, currentTz = null;
      currentInstruction = null;
      let isOneOff = false;

      const schedMatch = oldStatement.match(TASK_SCHEDULE_REGEX);
      const onceMatch = oldStatement.match(TASK_ONCE_REGEX);

      if (schedMatch) {
        currentDays = schedMatch[1];
        currentTime = schedMatch[2];
        currentTz = schedMatch[3] || null;
        currentInstruction = schedMatch[4].trim();
      } else if (onceMatch) {
        isOneOff = true;
        currentDate = onceMatch[1];
        currentTime = onceMatch[2];
        currentTz = onceMatch[3] || null;
        currentInstruction = onceMatch[4].trim();
      } else {
        return { error: "Could not parse the existing task format." };
      }

      // Apply updates — only change provided fields
      newInstruction = stored ? stored.text : currentInstruction;
      const newTime = args.schedule_time || currentTime;
      const newTz = currentTz || Intl.DateTimeFormat().resolvedOptions().timeZone;

      if (args.schedule_date) {
        // Switching to one-off
        newEntry = `[Task] Once ${args.schedule_date} ${newTime} [${newTz}], ${newInstruction}`;
      } else if (args.schedule_days) {
        // Switching to or keeping recurring
        newEntry = `[Task] Schedule ${args.schedule_days} ${newTime} [${newTz}], ${newInstruction}`;
      } else if (isOneOff) {
        // Keeping one-off
        newEntry = `[Task] Once ${currentDate} ${newTime} [${newTz}], ${newInstruction}`;
      } else {
        // Keeping recurring
        newEntry = `[Task] Schedule ${currentDays} ${newTime} [${newTz}], ${newInstruction}`;
      }

      newEntry = oneLine(newEntry);

      // Apply as DEL + ADD
      const delPatch = `DEL\n${oldStatement}`;
      const afterDel = applyKBPatch(current, delPatch);
      if (afterDel == null || afterDel === current) {
        return { error: "Failed to remove old task entry." };
      }
      const addPatch = `ADD\n${newEntry}`;
      const updated = applyKBPatch(afterDel, addPatch);
      if (updated == null) {
        return { error: "Failed to add updated task entry." };
      }
      return { save: updated, values: entries };
    };

    const stopped = await tryEditText("kb", "task_edit", edit);
    if (stopped) return stopped;
    const [before, after] = await Promise.all([oldStatement, newEntry].map((text) => decodedText(text, entries)));
    return askBeforeSaving("task_edit", options, {
      title: "I'm ready to change this scheduled task. It runs by itself, also when nobody is there:",
      lines: [{ label: "Now:" }, ...taskCardLines(before), { label: "New:" }, ...taskCardLines(after)],
      question: "Should I go ahead and change it?",
      done: "Scheduled task changed.",
    }, () => save(edit, () => ({ oldStatement, currentInstruction, newInstruction, newEntry, entries }), options));
  } catch (e) {
    log(`[TMDBG Tools] task_edit failed: ${e}`, "error");
    return { error: String(e || "unknown error in task_edit") };
  }
}

async function save(edit, edited, options) {
  try {
    // The KB read, changed and saved in one hold of the prompt store.
    const refused = await editText("kb", "task_edit", edit);
    if (refused) return refused;
    const { oldStatement, currentInstruction, newInstruction, newEntry, entries } = edited();

    // Notify listeners
    try {
      const evt = SETTINGS?.events?.userKBPromptUpdated || "user-kb-prompt-updated";
      await browser.runtime.sendMessage({ command: evt, key: "user_prompts:user_kb.md", source: "task_edit_tool" });
    } catch (e) {
      log(`[TMDBG Tools] task_edit: notify failed: ${e}`, "warn");
    }

    // Trigger KB re-parse
    try {
      const { generateKBReminders } = await import("../../agent/modules/kbReminderGenerator.js");
      generateKBReminders(false).catch(() => {});
    } catch {}
    // Clear execution state — the edited task should fire fresh at its new time
    try {
      const { getTaskHash } = await import("../../agent/modules/kbTaskParser.js");
      const { clearExecutionState } = await import("../../agent/modules/taskScheduler.js");
      // Clear for both old and new hash (instruction may have changed). Content keys are over the decoded text.
      const shown = (text) => decodedText(text, entries);
      const oldHash = getTaskHash({ instruction: await shown(currentInstruction), rawLine: await shown(oldStatement) });
      const newHash = getTaskHash({ instruction: await shown(newInstruction), rawLine: await shown(newEntry) });
      await clearExecutionState(oldHash);
      if (newHash !== oldHash) await clearExecutionState(newHash);
    } catch (e) {
      log(`[TMDBG Tools] task_edit: clear exec state failed: ${e}`, "warn");
    }

    log(`[TMDBG Tools] task_edit: success (len ${oldStatement.length} → ${newEntry.length})`);
    // The stored lines, given back with their own entries (their ids carried).
    const given = (text) => storedPiece(options.privacyRound?.recorder, text, entries);
    return { ok: true, previous: given(oldStatement), updated: given(newEntry) };
  } catch (e) {
    log(`[TMDBG Tools] task_edit failed: ${e}`, "error");
    return { error: String(e || "unknown error in task_edit") };
  }
}
