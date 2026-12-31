/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// reminderBuilder.js – Unified ScheduledItem builder (reminders + tasks)
// Thunderbird 145 MV3
//
// ScheduledItem architecture: reminders and tasks are two types flowing through
// one unified system. This module is the single builder that combines all sources:
//   1. Message-based reminders: From summary cache (type: "reminder")
//   2. KB-based reminders: From knowledge base [Reminder] entries (type: "reminder")
//   3. KB-based tasks: From knowledge base [Task] entries (type: "task")
//
// Tasks are a subclass of reminders — they share the same hash scheme
// (DisabledRemindersStore), the same settings UI, and the same Device Sync fields.
// The key difference is resolveContent(): reminders return static text, tasks
// invoke the agent to produce a dynamic response.

import { buildInboxContext } from "./inboxContext.js";
import { parseTasksFromKB, getTaskHash } from "./kbTaskParser.js";
import { getKBReminders, parseRemindersFromKB } from "./kbReminderGenerator.js";
import { readValues } from "./privacyFilter/encoded.js";
import { readView } from "./promptStore.js";
import { gcStaleEntries, getDisabledHashes, getDisabledMap, hashReminder, migrateEntries } from "./reminderStateStore.js";
import { formatGregorianDate } from "./gregorianDate.js";
import { exactAddresses } from "./markdownLinks.js";
import { decodedText, encodedText } from "./storedText.js";
import { getSummaryWithHeaderId } from "./summaryGenerator.js";
import { log, normalizeUnicode } from "./utils.js";

// Re-export setEnabled for convenience (used by background.js message handlers)
export { setEnabled } from "./reminderStateStore.js";

/**
 * Extract message reminders from inbox
 * Scans inbox context and collects reminder from each message's summary
 * @returns {Promise<Array>} Array of reminder objects with source info
 */
async function collectMessageReminders() {
  try {
    log(`[ReminderBuilder] Collecting message reminders from inbox...`, 'debug');

    // Get inbox context (JSON string with array of message summaries)
    const inboxContextJson = await buildInboxContext();
    
    if (!inboxContextJson) {
      log(`[ReminderBuilder] Empty inbox context, no message reminders`, "warn");
      return [];
    }

    // Parse inbox context
    let inboxItems = [];
    try {
      inboxItems = JSON.parse(inboxContextJson);
      if (!Array.isArray(inboxItems)) {
        log(`[ReminderBuilder] Inbox context is not an array: ${typeof inboxItems}`, "error");
        return [];
      }
    } catch (e) {
      log(`[ReminderBuilder] Failed to parse inbox context JSON: ${e}`, "error");
      return [];
    }

    log(`[ReminderBuilder] Found ${inboxItems.length} messages in inbox context`, 'debug');

    // Collect reminders from each message
    const messageReminders = [];
    let skippedReplied = 0;
    
    for (const item of inboxItems) {
      try {
        // Skip messages that have already been replied to
        if (item.replied === true) {
          log(`[ReminderBuilder] Skipping message ${item.uniqueId ?? ""} (already replied)`, 'debug');
          skippedReplied++;
          continue;
        }

        // Get full summary data for this message to access reminder field
        // Use uniqueId (not internalId) as it matches the cache key format
        const uniqueId = item.uniqueId;
        if (!uniqueId) continue;

        const summaryData = await getSummaryWithHeaderId(uniqueId);
        if (!summaryData) {
          log(`[ReminderBuilder] No summary data for message ${uniqueId}`, 'debug');
          continue;
        }
        
        if (!summaryData.reminder) {
          log(`[ReminderBuilder] No reminder field in summary for message ${uniqueId}`, 'debug');
          continue;
        }

        // Reminder should be an object with dueDate and content
        const reminderData = summaryData.reminder;
        
        // Validate reminder structure
        if (typeof reminderData !== "object" || !reminderData.content || reminderData.content.trim() === "") {
          // Invalid or empty reminder, skip
          continue;
        }

        // Extract reminder in standard format
        const reminder = {
          content: reminderData.content.trim(),
          dueDate: reminderData.dueDate || null, // May have due date from summary
          dueTime: reminderData.dueTime || null, // Optional HH:MM time
          source: "message",
          action: item.action || "", // Action classification (reply/archive/delete/"")
          messageId: item.internalId, // Keep internalId for reference
          uniqueId: uniqueId, // Also keep uniqueId
          rfc822MessageId: (item.headerMessageId || "").replace(/[<>]/g, ""), // Cross-platform hash key
          subject: item.subject || "Unknown",
          from: item.from || "Unknown",
        };

        // Its text is the summary's stored text: its entries go with it.
        reminderEntries.set(reminder, readValues(summaryData.values));
        messageReminders.push(reminder);
        log(`[ReminderBuilder] Added message reminder (len=${reminder.content.length}, dueDate: ${Boolean(reminder.dueDate)})`, 'debug');
      } catch (e) {
        log(`[ReminderBuilder] Error processing reminder for message ${item.uniqueId || item.internalId}: ${e}`, "warn");
        continue;
      }
    }

    log(`[ReminderBuilder] Collected ${messageReminders.length} message reminders from ${inboxItems.length} messages (${skippedReplied} already replied)`, 'debug');
    return messageReminders;
  } catch (e) {
    log(`[ReminderBuilder] Error collecting message reminders: ${e}`, "error");
    return [];
  }
}

/** Gives each listed KB item the label of the ONE bullet it was read from, so a delete from the Tasks or
 * Reminders tab removes exactly that bullet (DS-DISPLAYED). The returned `claim(matches)` takes the first
 * bullet of the KB view `captured` that `matches(text)` picks and no earlier item took: two bullets that read
 * the same once normalized (curly and straight quotes, "Reminder:" and "[Reminder]") are two items, each
 * deleting only its own bullet. Null when the view has none (an unsaved upgrade, or the KB was not read):
 * such an item can't be deleted from the tab. */
function labelClaimer(captured) {
  const unclaimed = captured ? [...captured] : null;
  return (matches) => {
    if (unclaimed === null) return null;
    const index = unclaimed.findIndex(([, text]) => matches(normalizeUnicode(text)));
    return index < 0 ? [] : unclaimed.splice(index, 1);
  };
}

/** Whether the parsed bullet `shown` is the reminder `row`: the same text, due date, time and time zone. Two
 * reminders with the same text and another date are other bullets, with other labels. */
function sameReminder(shown, row) {
  return !!shown && shown.content === row.content && shown.dueDate === row.dueDate && shown.dueTime === row.dueTime && shown.timezone === row.timezone;
}

/**
 * Build complete reminder list by combining message and KB reminders
 * Adds hash to each reminder and syncs state (removing orphaned disabled entries)
 * @param {Object} options - Options for building the list
 * @param {boolean} options.includeDisabled - If true, include disabled reminders (default: false)
 * @returns {Promise<Object>} Object with combined reminders array and metadata
 */
/** Each listed item's own entries (the `values` of the summary or the KB its text was read from; privacyFilter/encoded.js).
 * They are kept beside the item, never on it: the list is serialized and translated into requests, and a field there
 * would send the real values. A copy of an item has none, so a screen that misses `decodedReminders` shows ids. */
const reminderEntries = new WeakMap();

/** `item`'s own entries ([] when it has none, or is a copy). */
export function reminderValues(item) {
  return reminderEntries.get(item) ?? [];
}

/** Copies of `reminders` as a screen shows them or an action matches them: each text decoded from its own entries. */
export async function decodedReminders(reminders) {
  return Promise.all((reminders || []).map(async (item) => {
    const shown = { ...item, content: await decodedText(item.content, reminderValues(item)) };
    if (typeof item.instruction === "string") shown.instruction = await decodedText(item.instruction, reminderValues(item));
    return shown;
  }));
}

/** Copies of `reminders` as the Reminders and Tasks tabs show them: decoded, and in an email's reminder, which the AI
 * wrote, each address as the email has it. An action matches the model's words with `decodedReminders`. */
export async function shownReminders(reminders) {
  const decoded = await decodedReminders(reminders);
  return decoded.map((item) => (item.source === "message" ? { ...item, content: exactAddresses(item.content, { inMarkdownLinks: false }) } : item));
}

/** The list as a request's `user_reminders_json` tree: `translated` (the items made model-facing, as
 * `processToolResultTBtoLLM` gives them, in the same order as `reminders`) with each text an encoded text with its own
 * entries, so its ids are carried. Serialized, it reads as the stored texts. */
export function remindersForRequest(reminders, translated) {
  return translated.map((item, i) => {
    const values = reminderValues(reminders[i]);
    const sent = { ...item, content: encodedText(item.content, values) };
    if (typeof item.instruction === "string") sent.instruction = encodedText(item.instruction, values);
    return sent;
  });
}

/** `item` with `from`'s entries. */
function withEntries(from, item) {
  reminderEntries.set(item, reminderValues(from));
  return item;
}

export async function buildReminderList({ includeDisabled = false } = {}) {
  try {
    log(`[ReminderBuilder] Building complete reminder list (includeDisabled=${includeDisabled})...`, 'debug');

    // Collect reminders from both sources in parallel
    // The KB's text and the labels it shows, read together; not read (the store stayed busy), no KB task
    // is listed and no KB item can be deleted.
    const [messageReminders, kbReminders, disabledHashes, kbView] = await Promise.all([
      collectMessageReminders(),
      getKBReminders(),
      getDisabledHashes(),
      readView("kb").catch((e) => {
        log(`[ReminderBuilder] KB not read: ${e}`, "warn");
        return { content: "", captured: null };
      }),
    ]);
    const kbText = normalizeUnicode(kbView.content.trim());
    const claim = labelClaimer(kbView.captured);

    // Parse task entries from KB text
    const taskEntries = parseTasksFromKB(kbText || "");

    log(`[ReminderBuilder] Collected ${messageReminders.length} message reminders, ${kbReminders.length} KB reminders, ${taskEntries.length} task entries`, 'debug');

    // Add source and type tags to KB reminders
    // KB items carry the KB's entries (its view's `values`).
    const kbValues = readValues(kbView.values);
    const taggedKBReminders = kbReminders.map((r) => {
      const item = {
        ...r,
        type: "reminder",
        source: "kb",
        labels: claim((text) => sameReminder(parseRemindersFromKB(`- ${text}`)[0], r)),
      };
      reminderEntries.set(item, kbValues);
      return item;
    });

    // Content keys (a KB reminder's hash, a task's) are taken on the decoded text: the key a disabled item is stored
    // under stays the same when its bullet is rewritten from plain to encoded, and matches the other app's.
    const kbKeys = new Map(await Promise.all(taggedKBReminders.map(async (r) => [r, hashReminder({ ...r, content: await decodedText(r.content, kbValues) })])));
    const taskKeys = await Promise.all(taskEntries.map(async (task) => getTaskHash({
      ...task,
      instruction: await decodedText(task.instruction, kbValues),
      rawLine: await decodedText(task.rawLine, kbValues),
    })));

    // Build task items in the unified shape
    const taskItems = taskEntries.map((task, i) => ({
      type: "task",
      kind: task.kind,
      content: task.instruction,
      instruction: task.instruction,
      scheduleDays: task.scheduleDays,
      scheduleDate: task.scheduleDate,
      scheduleTime: task.scheduleTime,
      timezone: task.timezone,
      dueDate: null,
      dueTime: null,
      source: "kb",
      hash: taskKeys[i],
      enabled: !disabledHashes.has(taskKeys[i]),
      rawLine: task.rawLine,
      labels: claim((text) => text === task.rawLine.replace(/^-\s*/, "")),
    }));
    for (const item of taskItems) reminderEntries.set(item, kbValues);

    // Combine all reminders and add hash + enabled status
    // Also migrate old platform-specific hashes to new shared hashes
    const disabledMap = await getDisabledMap();
    const migrationEntries = {}; // Accumulated migrations to write in one batch
    const allRemindersRaw = [...messageReminders.map((r) => withEntries(r, { ...r, type: "reminder" })), ...taggedKBReminders].map((r) => {
      const hash = kbKeys.get(r) ?? hashReminder(r);

      // Migrate old platform-specific hash → new shared hash
      if (r.source === "message" && r.rfc822MessageId && r.uniqueId) {
        const oldHash = `m:${r.uniqueId}`;
        if (oldHash !== hash && disabledHashes.has(oldHash)) {
          const oldEntry = disabledMap[oldHash];
          const isDisabled = oldEntry ? !oldEntry.enabled : true;
          migrationEntries[hash] = { enabled: !isDisabled, ts: new Date().toISOString() };
          if (isDisabled) disabledHashes.add(hash);
          log(`[ReminderBuilder] Migrated disabled hash: ${oldHash} → ${hash}`, 'debug');
        }
      }

      return withEntries(r, {
        ...r,
        hash,
        enabled: !disabledHashes.has(hash),
      });
    });

    // Write all migrations in one atomic batch (avoids async race from calling setEnabled per-item)
    if (Object.keys(migrationEntries).length > 0) {
      migrateEntries(migrationEntries).catch((e) => {
        log(`[ReminderBuilder] Migration merge error (non-fatal): ${e}`, "warn");
      });
    }

    // Append task items (already have hash + enabled set above)
    allRemindersRaw.push(...taskItems);

    // Time-based GC of stale disabled entries (async, non-blocking)
    const freshHashes = new Set(allRemindersRaw.map((r) => r.hash));
    gcStaleEntries(freshHashes).catch((e) => {
      log(`[ReminderBuilder] GC error (non-fatal): ${e}`, "warn");
    });

    // Filter out disabled reminders unless includeDisabled is true
    let allReminders = allRemindersRaw;
    let disabledCount = allRemindersRaw.filter((r) => !r.enabled).length;
    
    if (!includeDisabled && disabledCount > 0) {
      allReminders = allRemindersRaw.filter((r) => r.enabled);
      log(`[ReminderBuilder] Filtered out ${disabledCount} disabled reminders`, 'debug');
    }

    // Sort: reminders by due date+time (dates first, then null dates), tasks after all reminders
    allReminders.sort((a, b) => {
      // Tasks always sort after reminders
      if (a.type === "task" && b.type !== "task") return 1;
      if (a.type !== "task" && b.type === "task") return -1;

      // Items with due dates come first
      if (a.dueDate && !b.dueDate) return -1;
      if (!a.dueDate && b.dueDate) return 1;

      // Both have due dates - sort by date, then time
      if (a.dueDate && b.dueDate) {
        const dateCmp = a.dueDate.localeCompare(b.dueDate);
        if (dateCmp !== 0) return dateCmp;
        // Same date — compare time (null time sorts after specific time)
        if (a.dueTime && !b.dueTime) return -1;
        if (!a.dueTime && b.dueTime) return 1;
        if (a.dueTime && b.dueTime) return a.dueTime.localeCompare(b.dueTime);
        return 0;
      }

      // Both null - maintain original order (stable sort)
      return 0;
    });

    const messageCount = allReminders.filter((r) => r.source === "message").length;
    const kbCount = allReminders.filter((r) => r.source === "kb" && r.type !== "task").length;
    const taskCount = allReminders.filter((r) => r.type === "task").length;

    log(`[ReminderBuilder] Built reminder list with ${allReminders.length} total items (${messageCount} message + ${kbCount} KB + ${taskCount} task, ${disabledCount} disabled)`, 'debug');

    return {
      reminders: allReminders,
      counts: {
        total: allReminders.length,
        message: messageCount,
        kb: kbCount,
        task: taskCount,
        disabled: disabledCount,
      },
      generatedAt: Date.now(),
    };
  } catch (e) {
    log(`[ReminderBuilder] Error building reminder list: ${e}`, "error");
    return {
      reminders: [],
      counts: { total: 0, message: 0, kb: 0, task: 0, disabled: 0 },
      generatedAt: Date.now(),
    };
  }
}

/**
 * Get a subset of reminders based on filters
 * @param {Object} options - Filter options
 * @param {number} options.maxCount - Maximum number of reminders to return
 * @param {boolean} options.urgentOnly - Only return reminders with due dates
 * @param {string} options.source - Filter by source ("message", "kb", or null for all)
 * @returns {Promise<Array>} Filtered array of reminders
 */
export async function getFilteredReminders({ maxCount = null, urgentOnly = false, source = null } = {}) {
  try {
    const reminderData = await buildReminderList();
    let filtered = reminderData.reminders;

    // Filter by source if specified
    if (source) {
      filtered = filtered.filter((r) => r.source === source);
    }

    // Filter by urgency if specified
    if (urgentOnly) {
      filtered = filtered.filter((r) => r.dueDate !== null);
    }

    // Limit count if specified
    if (maxCount && maxCount > 0) {
      filtered = filtered.slice(0, maxCount);
    }

    log(`[ReminderBuilder] Filtered reminders: ${filtered.length} of ${reminderData.reminders.length} (maxCount=${maxCount}, urgentOnly=${urgentOnly}, source=${source})`, 'debug');

    return filtered;
  } catch (e) {
    log(`[ReminderBuilder] Error getting filtered reminders: ${e}`, "error");
    return [];
  }
}

/**
 * Get random reminders for display (prioritizes urgent ones)
 * @param {number} count - Number of reminders to return
 * @returns {Promise<Object>} Object with selected reminders and counts
 */
export async function getRandomReminders(count = 2) {
  try {
    log(`[ReminderBuilder] Getting ${count} random reminders...`, 'debug');

    const reminderData = await buildReminderList();
    // Filter out task entries — they're background tasks, not chat-display reminders
    const allReminders = reminderData.reminders.filter((r) => r.type !== "task");

    if (allReminders.length === 0) {
      log(`[ReminderBuilder] No reminders available (excluding ${reminderData.counts.task} tasks)`, 'debug');
      return {
        reminders: [],
        urgentCount: 0,
        totalCount: 0,
      };
    }

    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    // Separate reminders into urgent (overdue/today/tomorrow) and others
    const urgentReminders = [];
    const otherReminders = [];

    for (const reminder of allReminders) {
      if (reminder.dueDate) {
        try {
          // Parse YYYY-MM-DD format explicitly to ensure year is included
          const dateParts = reminder.dueDate.split("-");
          if (dateParts.length !== 3) {
            log(`[ReminderBuilder] Invalid date format (len=${String(reminder.dueDate).length})`, "warn");
            otherReminders.push(reminder);
            continue;
          }
          
          const dueYear = parseInt(dateParts[0], 10);
          const dueMonth = parseInt(dateParts[1], 10) - 1; // Month is 0-indexed
          const dueDay = parseInt(dateParts[2], 10);
          
          // Create date objects at midnight in local timezone for accurate comparison
          const dueDateMidnight = new Date(dueYear, dueMonth, dueDay);
          const todayTimestamp = today.getTime();
          const tomorrowTimestamp = tomorrow.getTime();
          const dueDateTimestamp = dueDateMidnight.getTime();
          
          // Verify the parsed date matches the input (sanity check)
          if (dueDateMidnight.getFullYear() !== dueYear || 
              dueDateMidnight.getMonth() !== dueMonth || 
              dueDateMidnight.getDate() !== dueDay) {
            log(`[ReminderBuilder] Date parsing mismatch (len=${String(reminder.dueDate).length})`, "warn");
            otherReminders.push(reminder);
            continue;
          }
          
          // Check if overdue, due today, or due tomorrow
          if (dueDateTimestamp <= todayTimestamp || dueDateTimestamp === tomorrowTimestamp) {
            urgentReminders.push(reminder);
            const status = dueDateTimestamp < todayTimestamp ? "overdue" : 
                          dueDateTimestamp === todayTimestamp ? "today" : "tomorrow";
            log(`[ReminderBuilder] Urgent reminder found (${status}, len=${reminder.content.length})`, 'debug');
            continue;
          }
        } catch (e) {
          log(
            `[ReminderBuilder] Failed to parse due date (len=${String(reminder.dueDate).length})`,
            "warn"
          );
        }
      }
      otherReminders.push(reminder);
    }

    log(
      `[ReminderBuilder] Found ${urgentReminders.length} urgent (overdue/today/tomorrow), ${otherReminders.length} other reminders`,
      'debug'
    );

    // Start with all urgent reminders
    const selectedReminders = [...urgentReminders];

    // If we haven't reached count, randomly add from others
    const remainingSlots = count - selectedReminders.length;
    if (remainingSlots > 0 && otherReminders.length > 0) {
      // Shuffle and pick random reminders
      const shuffled = [...otherReminders];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }

      const additionalCount = Math.min(remainingSlots, shuffled.length);
      selectedReminders.push(...shuffled.slice(0, additionalCount));
    }

    log(
      `[ReminderBuilder] Selected ${selectedReminders.length} reminders (${
        urgentReminders.length
      } urgent + ${
        selectedReminders.length - urgentReminders.length
      } random) from ${allReminders.length} total`,
      'debug'
    );

    return {
      reminders: selectedReminders,
      urgentCount: urgentReminders.length,
      totalCount: allReminders.length,
    };
  } catch (e) {
    log(`[ReminderBuilder] Error getting random reminders: ${e}`, "error");
    return {
      reminders: [],
      urgentCount: 0,
      totalCount: 0,
    };
  }
}

/**
 * Format task schedule for display (e.g., "Weekdays at 09:00").
 * @param {string} scheduleDays - Raw days string: "daily", "weekdays", "weekends", or "mon,wed,fri"
 * @param {string} scheduleTime - "HH:MM"
 * @returns {string} Human-readable schedule label
 */
function formatTaskSchedule(scheduleDays, scheduleTime) {
  const time = scheduleTime || "??:??";
  const days = (scheduleDays || "").toLowerCase().trim();

  // Handle preset keywords directly
  if (days === "daily") return `Daily at ${time}`;
  if (days === "weekdays") return `Weekdays at ${time}`;
  if (days === "weekends") return `Weekends at ${time}`;

  // Comma-separated day abbreviations — capitalize each
  const parts = days.split(",").map((d) => d.trim()).filter(Boolean);
  if (parts.length === 0) return `At ${time}`;
  const dayLabels = parts.map((d) => d.charAt(0).toUpperCase() + d.slice(1));
  return `${dayLabels.join(", ")} at ${time}`;
}

/**
 * Format reminders for display in chat
 * Includes a "don't show again" button for each reminder
 * @param {Array} reminders - Array of reminder objects (must have matchKey for disable functionality)
 * @returns {string} Formatted reminder text for display
 */
export function formatRemindersForDisplay(reminders) {
  if (!reminders || reminders.length === 0) {
    return "";
  }

  // Sort reminders by due date (nulls last)
  const sortedReminders = [...reminders].sort((a, b) => {
    if (!a.dueDate && !b.dueDate) return 0;
    if (!a.dueDate) return 1; // a goes after b
    if (!b.dueDate) return -1; // b goes after a
    return a.dueDate.localeCompare(b.dueDate); // Earlier dates first
  });

  const now = new Date();
  const dateOptions = { weekday: "long", month: "long", day: "numeric" };
  const dateStr = formatGregorianDate(now, dateOptions);

  /**
   * Format a due date (and optional time) for display
   * @param {string|null} dueDateStr - Date string in YYYY-MM-DD format or null
   * @param {string|null} dueTimeStr - Time string in HH:MM format or null
   * @returns {string} Formatted date label (never null - returns empty string for missing dates)
   */
  const formatDueDate = (dueDateStr, dueTimeStr = null) => {
    if (!dueDateStr) return "";

    try {
      // Parse YYYY-MM-DD format explicitly to ensure year is included
      const dateParts = dueDateStr.split("-");
      if (dateParts.length !== 3) {
        log(`[ReminderBuilder] Invalid date format in formatDueDate (len=${String(dueDateStr).length})`, "warn");
        return "";
      }
      
      const dueYear = parseInt(dateParts[0], 10);
      const dueMonth = parseInt(dateParts[1], 10) - 1; // Month is 0-indexed
      const dueDay = parseInt(dateParts[2], 10);
      
      // Create date objects at midnight in local timezone for accurate comparison
      const dueDateMidnight = new Date(dueYear, dueMonth, dueDay);
      const today = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate()
      );
      const tomorrow = new Date(today);
      tomorrow.setDate(tomorrow.getDate() + 1);

      // Verify the parsed date matches the input (sanity check)
      if (dueDateMidnight.getFullYear() !== dueYear || 
          dueDateMidnight.getMonth() !== dueMonth || 
          dueDateMidnight.getDate() !== dueDay) {
        log(`[ReminderBuilder] Date parsing mismatch in formatDueDate (len=${String(dueDateStr).length})`, "warn");
        return "";
      }

      // Compare dates by their midnight timestamps for accuracy
      const dueDateTimestamp = dueDateMidnight.getTime();
      const todayTimestamp = today.getTime();
      const tomorrowTimestamp = tomorrow.getTime();

      const timeSuffix = dueTimeStr ? ` at ${dueTimeStr}` : "";
      if (dueDateTimestamp === todayTimestamp) return `**Today${timeSuffix}**`;
      if (dueDateTimestamp === tomorrowTimestamp) return `**Tomorrow${timeSuffix}**`;
      
      // Calculate days overdue for past dates
      if (dueDateTimestamp < todayTimestamp) {
        const msPerDay = 24 * 60 * 60 * 1000;
        const daysOverdue = Math.floor((todayTimestamp - dueDateTimestamp) / msPerDay);
        if (daysOverdue === 1) {
          return "**Overdue (1 day)**";
        }
        return `**Overdue (${daysOverdue} days)**`;
      }

      // Format as "Due Mon, Nov 5" or "Due Mon, Nov 5 at 14:00"
      const options = {
        weekday: "short",
        month: "short",
        day: "numeric",
      };
      const formatted = formatGregorianDate(dueDateMidnight, options);
      return `Due ${formatted}${timeSuffix}`;
    } catch (e) {
      log(
        `[ReminderBuilder] Failed to format due date (len=${String(dueDateStr).length})`,
        "warn"
      );
      return "";
    }
  };

  // Build the formatted output
  const lines = [];
  
  // Header
  lines.push(`📅 **${dateStr}** — Today's Reminders\n\n`);

  // Each reminder with [reminder] marker for special rendering
  // Format: [reminder] **Due Label**: Content
  // The markdown renderer detects this and creates a styled card with dismiss button
  // Hashes are stored separately and linked post-hoc by index
  sortedReminders.forEach((reminder) => {
    if (reminder.type === "task") {
      // Format task schedule description (e.g., "Weekdays at 09:00")
      const scheduleDesc = formatTaskSchedule(reminder.scheduleDays, reminder.scheduleTime);
      lines.push(`[repeated] ${scheduleDesc}: ${reminder.content}\n\n`);
    } else {
      const dueDateLabel = formatDueDate(reminder.dueDate, reminder.dueTime);
      const prefix = dueDateLabel ? `${dueDateLabel}: ` : "";
      // [reminder] prefix tells the renderer to create a reminder card
      lines.push(`[reminder] ${prefix}${reminder.content}\n\n`);
    }
  });

  // Store the hashes in order for post-hoc linking by the markdown renderer
  // This is accessed via getDisplayedReminderHashes()
  lastDisplayedReminderHashes = sortedReminders.map(r => r.hash || "");

  return lines.join("");
}

// Module-level storage for reminder hashes displayed in the last formatRemindersForDisplay call
let lastDisplayedReminderHashes = [];

/**
 * Get the hashes of reminders from the last formatRemindersForDisplay call
 * Used by the markdown renderer to link dismiss buttons to the correct reminder
 * @returns {string[]} Array of hashes in display order
 */
export function getDisplayedReminderHashes() {
  return [...lastDisplayedReminderHashes];
}

