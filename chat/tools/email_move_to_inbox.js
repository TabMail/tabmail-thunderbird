/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// email_move_to_inbox.js – instant tool to move emails to inbox

import { getInboxForAccount } from "../../agent/modules/inboxContext.js";
import { oneLine } from "../../agent/modules/storedText.js";
import { log } from "../../agent/modules/utils.js";
import { askBeforeSaving, savedOrDeclined, withNotFound } from "../modules/saveConfirm.js";
import { createToolSessions } from "../modules/toolSessions.js";

export const completeExecution = savedOrDeclined;

// How many emails this turn moved without asking: the first one is, the user is asked from the second on, whether they
// come in one call or in several.
const turns = createToolSessions();

async function normalizeArgs(args = {}) {
  const a = args || {};
  const out = { internalIds: [] };

  // Required list of unique_ids to move to inbox
  if (Array.isArray(a.unique_ids) && a.unique_ids.length > 0) {
    try {
      const { resolveUniqueMessageKey } = await import("../../agent/modules/utils.js");
      const resolvedIds = [];
      const notFound = new Set(a.unique_ids);
      
      for (const uniqueId of a.unique_ids) {
        if (uniqueId && typeof uniqueId === 'string') {
          log(`[TMDBG Tools] email_move_to_inbox: Processing unique_id: '${uniqueId}'`);
          const resolved = await resolveUniqueMessageKey(uniqueId);
          if (resolved) {
            resolvedIds.push(resolved.weID);
            notFound.delete(uniqueId);
            log(`[TMDBG Tools] email_move_to_inbox: Resolved unique_id '${uniqueId}' to ${resolved.weID} internal ID`);
          } else {
            log(`[TMDBG Tools] email_move_to_inbox: Failed to resolve unique_id '${uniqueId}'`, "warn");
          }
        } else {
          log(`[TMDBG Tools] email_move_to_inbox: Invalid unique_id: ${JSON.stringify(uniqueId)}`, "warn");
        }
      }
      
      if (resolvedIds.length > 0) {
        out.internalIds = resolvedIds;
        out.notFound = notFound.size;
        log(`[TMDBG Tools] email_move_to_inbox: Resolved ${a.unique_ids.length} unique_ids to ${resolvedIds.length} total internal IDs`);
      }
    } catch (e) {
      log(`[TMDBG Tools] email_move_to_inbox: Error resolving unique_ids: ${e}`, "error");
    }
  }

  return out;
}

export async function run(args = {}, options = {}) {
  try {
    log(`[TMDBG Tools] email_move_to_inbox: Tool called with keys: ${Object.keys(args || {}).join(",")}`);

    // Normalize and resolve internal IDs
    const norm = await normalizeArgs(args);
    
    if (!Array.isArray(norm.internalIds) || norm.internalIds.length === 0) {
      log(`[TMDBG Tools] email_move_to_inbox: No valid unique_ids provided`, "error");
      return { error: "No valid unique_ids provided" };
    }

    const ids = [...new Set(norm.internalIds)];
    const turn = turns.of(options.headlessRun);
    if (ids.length === 1 && !turn.moved) {
      turn.moved = true;
      return withNotFound(await moveToInbox(ids), norm.notFound);
    }
    const one = ids.length === 1;
    return askBeforeSaving("email_move_to_inbox", options, {
      title: `I'm ready to move ${one ? "this email" : `these ${ids.length} emails`} to the inbox:`,
      lines: [{ text: (await Promise.all(ids.map(emailLine))).join("\n") }],
      question: `Should I go ahead and move ${one ? "it" : "them"}?`,
      done: (moved) => moved,
      notFound: norm.notFound,
    }, () => moveToInbox(ids));
  } catch (e) {
    log(`[TMDBG Tools] email_move_to_inbox failed: ${e}`, "error");
    return { error: String(e || "unknown error in email_move_to_inbox") };
  }
}

/** One email of the card: its subject and sender. */
async function emailLine(internalId) {
  const header = await browser.messages.get(internalId);
  return `- ${oneLine(header?.subject || "(No subject)")}, from ${oneLine(header?.author || "(unknown)")}`;
}

async function moveToInbox(internalIds) {
  try {
    log(`[TMDBG Tools] email_move_to_inbox: Processing ${internalIds.length} messages`);

    // Move each message to its account's inbox
    let movedCount = 0;
    let errorCount = 0;
    const errors = [];

    for (const internalId of internalIds) {
      try {
        // Get the message header
        const header = await browser.messages.get(internalId);
        if (!header) {
          log(`[TMDBG Tools] email_move_to_inbox: Could not find message with id ${internalId}`, "warn");
          errorCount++;
          errors.push(`Message ${internalId} not found`);
          continue;
        }

        // Check if already in inbox
        const currentFolder = header.folder;
        if (!currentFolder || !currentFolder.accountId) {
          log(`[TMDBG Tools] email_move_to_inbox: Message ${internalId} has no folder or accountId`, "warn");
          errorCount++;
          errors.push(`Message ${internalId} has no folder`);
          continue;
        }

        // Check if already in inbox
        if (currentFolder.type === 'inbox' || currentFolder.path === '/INBOX') {
          log(`[TMDBG Tools] email_move_to_inbox: Message ${internalId} is already in inbox, skipping`);
          movedCount++; // Count as success since it's already where we want it
          continue;
        }

        // Get the inbox folder for this account
        const inboxFolder = await getInboxForAccount(currentFolder.accountId);
        if (!inboxFolder) {
          log(`[TMDBG Tools] email_move_to_inbox: Could not find inbox for account ${currentFolder.accountId}`, "error");
          errorCount++;
          errors.push(`No inbox found for account ${currentFolder.accountId}`);
          continue;
        }

        log(`[TMDBG Tools] email_move_to_inbox: Moving message ${internalId} from '${currentFolder.path}' to inbox '${inboxFolder.path}'`);

        // Move the message to inbox
        await browser.messages.move([internalId], inboxFolder.id, {
          isUserAction: true,
        });

        log(`[TMDBG Tools] email_move_to_inbox: Successfully moved message ${internalId} to inbox`);
        movedCount++;
      } catch (e) {
        log(`[TMDBG Tools] email_move_to_inbox: Error moving message ${internalId}: ${e}`, "error");
        errorCount++;
        errors.push(`Message ${internalId}: ${String(e)}`);
      }
    }

    // Return result summary
    log(`[TMDBG Tools] email_move_to_inbox: Completed - moved ${movedCount}, errors ${errorCount}`);
    
    if (errorCount === 0) {
      if (movedCount === 1) {
        return `Moved 1 email to inbox.`;
      } else {
        return `Moved ${movedCount} emails to inbox.`;
      }
    } else if (movedCount > 0) {
      return `Moved ${movedCount} email(s) to inbox with ${errorCount} error(s): ${errors.join('; ')}`;
    } else {
      return { error: `Failed to move emails: ${errors.join('; ')}` };
    }
  } catch (e) {
    log(`[TMDBG Tools] email_move_to_inbox failed: ${e}`, "error");
    return { error: String(e || "unknown error in email_move_to_inbox") };
  }
}

/** A new user turn: its first email moves without asking. */
export function resetPaginationSessions() {
  turns.resetTurn();
}
