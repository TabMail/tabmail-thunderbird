/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// email_move_to_inbox.js – instant tool to move emails to inbox

import { getInboxForAccount } from "../../agent/modules/inboxContext.js";
import { oneLine } from "../../agent/modules/storedText.js";
import { log } from "../../agent/modules/utils.js";
import { idLine } from "../modules/idTranslator.js";
import { askBeforeSaving, savedOrDeclined, withNotFound } from "../modules/saveConfirm.js";
import { createToolSessions } from "../modules/toolSessions.js";

export const completeExecution = savedOrDeclined;

// How many emails this turn moved without asking: the first one is, the user is asked from the second on, whether they
// come in one call or in several.
const turns = createToolSessions();

async function normalizeArgs(args = {}) {
  const a = args || {};
  const out = { emails: [] };

  // Required list of unique_ids to move to inbox
  if (Array.isArray(a.unique_ids) && a.unique_ids.length > 0) {
    try {
      const { resolveUniqueMessageKey } = await import("../../agent/modules/utils.js");
      const found = [];
      const notFound = new Set(a.unique_ids);
      
      for (const uniqueId of a.unique_ids) {
        if (uniqueId && typeof uniqueId === 'string') {
          log(`[TMDBG Tools] email_move_to_inbox: Processing unique_id: '${uniqueId}'`);
          const resolved = await resolveUniqueMessageKey(uniqueId);
          if (resolved) {
            found.push({ internalId: resolved.weID, uniqueId });
            notFound.delete(uniqueId);
            log(`[TMDBG Tools] email_move_to_inbox: Resolved unique_id '${uniqueId}' to ${resolved.weID} internal ID`);
          } else {
            log(`[TMDBG Tools] email_move_to_inbox: Failed to resolve unique_id '${uniqueId}'`, "warn");
          }
        } else {
          log(`[TMDBG Tools] email_move_to_inbox: Invalid unique_id: ${JSON.stringify(uniqueId)}`, "warn");
        }
      }
      
      if (found.length > 0) {
        out.emails = found;
        out.notFound = notFound.size;
        log(`[TMDBG Tools] email_move_to_inbox: Resolved ${a.unique_ids.length} unique_ids to ${found.length} total internal IDs`);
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
    
    if (norm.emails.length === 0) {
      log(`[TMDBG Tools] email_move_to_inbox: No valid unique_ids provided`, "error");
      return { error: "No valid unique_ids provided" };
    }

    const emails = [...new Map(norm.emails.map((email) => [email.internalId, email])).values()];
    const turn = turns.of(options.headlessRun);
    if (emails.length === 1 && !turn.moved) {
      turn.moved = true;
      return withNotFound((await moveToInbox(emails)).answer, norm.notFound);
    }
    const one = emails.length === 1;
    let shown;
    return askBeforeSaving("email_move_to_inbox", options, {
      title: `I'm ready to move ${one ? "this email" : `these ${emails.length} emails`} to the inbox:`,
      lines: [{ text: (await Promise.all(emails.map(emailLine))).join("\n") }],
      question: `Should I go ahead and move ${one ? "it" : "them"}?`,
      done: () => shown,
      failed: () => shown,
      notFound: norm.notFound,
    }, async () => {
      const moved = await moveToInbox(emails);
      shown = moved.shown;
      return moved.answer;
    });
  } catch (e) {
    log(`[TMDBG Tools] email_move_to_inbox failed: ${e}`, "error");
    return { error: "The emails could not be moved." };
  }
}

/** One email of the card: its subject and sender. */
async function emailLine({ internalId }) {
  const header = await browser.messages.get(internalId);
  return `- ${oneLine(header?.subject || "(No subject)")}, from ${oneLine(header?.author || "(unknown)")}`;
}

/** Moves `emails`: the `answer` for the assistant, which names them by their IDs, and what is `shown` to the user. */
async function moveToInbox(emails) {
  try {
    log(`[TMDBG Tools] email_move_to_inbox: Processing ${emails.length} messages`);

    // Move each message to its account's inbox
    let movedCount = 0;
    let errorCount = 0;
    const errors = [];
    const shownErrors = [];
    const failed = (reason, uniqueId, shown) => {
      errorCount++;
      errors.push(`${reason}:\n${idLine("unique_id", uniqueId)}`);
      shownErrors.push(shown);
    };

    for (const { internalId, uniqueId } of emails) {
      try {
        // Get the message header
        const header = await browser.messages.get(internalId);
        if (!header) {
          log(`[TMDBG Tools] email_move_to_inbox: Could not find message with id ${internalId}`, "warn");
          failed("Not found", uniqueId, `Message ${internalId} not found`);
          continue;
        }

        // Check if already in inbox
        const currentFolder = header.folder;
        if (!currentFolder || !currentFolder.accountId) {
          log(`[TMDBG Tools] email_move_to_inbox: Message ${internalId} has no folder or accountId`, "warn");
          failed("In no folder", uniqueId, `Message ${internalId} has no folder`);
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
          failed("No inbox in its account", uniqueId, `No inbox found for account ${currentFolder.accountId}`);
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
        failed("Could not be moved", uniqueId, `Message ${internalId}: ${String(e)}`);
      }
    }

    // Return result summary
    log(`[TMDBG Tools] email_move_to_inbox: Completed - moved ${movedCount}, errors ${errorCount}`);
    
    if (errorCount === 0) {
      const answer = movedCount === 1 ? "Moved 1 email to inbox." : `Moved ${movedCount} emails to inbox.`;
      return { answer, shown: answer };
    } else if (movedCount > 0) {
      const moved = `Moved ${movedCount} email(s) to inbox with ${errorCount} error(s):`;
      return { answer: `${moved}\n${errors.join("\n")}`, shown: `${moved} ${shownErrors.join("; ")}` };
    } else {
      const failure = "Failed to move emails:";
      return { answer: { error: `${failure}\n${errors.join("\n")}` }, shown: `${failure} ${shownErrors.join("; ")}` };
    }
  } catch (e) {
    log(`[TMDBG Tools] email_move_to_inbox failed: ${e}`, "error");
    return { answer: { error: "The emails could not be moved." }, shown: String(e || "unknown error in email_move_to_inbox") };
  }
}

/** A new user turn: its first email moves without asking. */
export function resetPaginationSessions() {
  turns.resetTurn();
}
