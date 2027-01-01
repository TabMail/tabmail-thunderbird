/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// delete.js – list + delete emails workflow
// Thunderbird 140 MV3

import { ctx } from "../modules/context.js";
import { renderEmailSelectionList, streamText } from "../modules/helpers.js";

import { buildInboxContext } from "../../agent/modules/inboxContext.js";
import { decodedSummary } from "../../agent/modules/storedText.js";
import { getTrashFolderForHeader, log } from "../../agent/modules/utils.js";

import { createNewAgentBubble } from "../chat.js";
import { awaitUserInput } from "../modules/converse.js";
import { emailLines, EMAILS_NOT_FOUND } from "../modules/saveConfirm.js";
import { relayFsmConfirmation, buildEmailListSummary } from "../../chatlink/modules/fsm.js";

export async function runStateDeleteListEmails() {
  const pid = ctx.activePid || ctx.activeToolCallId || 0;
  // Stop can end the call while its emails are looked up or listed; it then shows and asks nothing more.
  const ended = () => (ctx.activePid || ctx.activeToolCallId || 0) !== pid;
  const agentBubble = await createNewAgentBubble("Finding emails to delete...");

  let deleteContextArray = [];
  try {
    const sess = pid ? (ctx.fsmSessions[pid] ||= {}) : {};
    // Set, also empty, when the call named emails; the tagged ones are listed only for a call that named none.
    const overrideIds = sess.overrideInternalIds;
    if (overrideIds) {
      log(
        `[TMDBG DeleteList] Using override internal_ids (count=${overrideIds.length}) to build delete list.`
      );
      const tmp = [];
      for (const id of overrideIds) {
        try {
          const header = await browser.messages.get(id);
          if (!header) {
            log(`[TMDBG DeleteList] No header for override id=${id}`, "warn");
            continue;
          }
          
          // Generate uniqueId for the header
          const { getUniqueMessageKey } = await import("../../agent/modules/utils.js");
          const uniqueId = await getUniqueMessageKey(header);
          
          // Fetch summary if available (cache-only, don't generate)
          let blurb = "";
          let todos = "";
          let values = [];
          try {
            const { getSummary } = await import("../../agent/modules/summaryGenerator.js");
            const summaryObj = await getSummary(header, false, true); // cache only
            blurb = summaryObj?.blurb || "";
            todos = summaryObj?.todos || "";
            values = summaryObj?.values || [];
            log(`[TMDBG DeleteList] Override id=${id} summary: blurb=${!!blurb} todos=${!!todos}`);
          } catch (e) {
            log(`[TMDBG DeleteList] Failed to fetch summary for override id=${id}: ${e}`, "warn");
          }
          
          // The header's own time; the list formats it only where it draws the row.
          const dateMs = header?.date ? new Date(header.date).getTime() : 0;
          
          tmp.push({
            uniqueId: uniqueId,
            internalId: id,
            subject: header?.subject || "(No subject)",
            from: header?.author || "",
            dateMs,
            blurb: blurb,
            todos: todos,
            values,
            action: "delete",
          });
        } catch (e) {
          log(
            `[TMDBG DeleteList] Failed to fetch header for override id=${id}: ${e}`,
            "warn"
          );
        }
      }
      deleteContextArray = tmp;
    } else {
      const fullContextArray = JSON.parse(await buildInboxContext());
      deleteContextArray = fullContextArray.filter(
        (e) => e.action === "delete"
      );
      log(
        `[TMDBG DeleteList] Found ${deleteContextArray.length} message(s) tagged for deletion.`
      );
    }
  } catch (e) {
    log(
      `[TMDBG DeleteList] Failed to build filtered inbox context: ${e}`,
      "error"
    );
  }

  if (ended()) return;

  // One entry per message: a repeated id (e.g. the same unique_id sent twice)
  // would otherwise be moved once and then reported as not moved.
  {
    const seen = new Set();
    deleteContextArray = deleteContextArray.filter((e) => {
      const key = e.uniqueId || e.internalId;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  let assistantText = "";
  if (deleteContextArray.length > 1) {
    assistantText = `${deleteContextArray.length} messages to delete.\n`;
  } else if (deleteContextArray.length === 1) {
    assistantText = "1 message to delete.\n";
  } else {
    assistantText = "No email selected for deletion.\n";
  }

  if (deleteContextArray.length > 0) {
    agentBubble.classList.remove("loading");
    streamText(agentBubble, assistantText);

    try {
      // Shown: the stored blurb and todos, as every screen shows a summary.
      const uiArray = await Promise.all(deleteContextArray.map(async (itm) => ({
        uniqueId: itm.uniqueId,
        messageId: itm.internalId,
        subject: itm.subject,
        from: itm.from,
        dateMs: itm.dateMs,
        ...await decodedSummary({ blurb: itm.blurb || "", todos: itm.todos || "", values: itm.values }),
      })));

      if (ended()) return;
      // Each call keeps its own list: its card shows it, and the confirmed step works through it.
      const emails = ((ctx.fsmSessions[pid] ||= {}).emails = uiArray.map((e) => ({
        uniqueId: e.uniqueId,
        messageId: e.messageId, // Keep for backward compatibility
      })));

      const container = document.getElementById("chat-container");
      await renderEmailSelectionList(container, uiArray, { delay: 45, selection: emails });
    } catch (uiErr) {
      log(`[TMDBG DeleteList] Failed to render UI: ${uiErr}`, "error");
    }

    if (ended()) return;
    assistantText += "[Interactive list of emails to delete]\n\n";

    const confirmBubble = await createNewAgentBubble("Thinking...");
    confirmBubble.classList.remove("loading");
    const bubbleText = "Should I go ahead and delete these emails?";
    streamText(confirmBubble, bubbleText);
    assistantText += bubbleText;

    // Relay confirmation to ChatLink (WhatsApp) if applicable
    try {
      const emailSummary = buildEmailListSummary(deleteContextArray.map(e => ({
        subject: e.subject,
        from: e.from,
      })));
      await relayFsmConfirmation(`${emailSummary}\n\n${bubbleText}`, "yes");
    } catch (e) {
      log(`[DeleteList] ChatLink relay failed (non-fatal): ${e}`, "warn");
    }

    // Default confirmation suggestion
    try {
      ctx.pendingSuggestion = "yes";
      console.log(
        `[TMDBG DeleteList] Set pendingSuggestion='${ctx.pendingSuggestion}'`
      );
      if (window.tmShowSuggestion) window.tmShowSuggestion();
    } catch (_) {}

    awaitUserInput();
  } else {
    // No emails to delete, move back to the initial state.
    agentBubble.classList.remove("loading");
    streamText(agentBubble, assistantText);

    try {
      if (pid) {
        const sess = (ctx.fsmSessions[pid] ||= {});
        const reason = sess.overrideInternalIds ? EMAILS_NOT_FOUND : "The list of emails to delete is empty.";
        sess.failReason = reason;
      }
    } catch (_) {}
    try {
      ctx.state = "exec_fail";
    } catch (_) {}
    try {
      const core = await import("./core.js");
      await core.executeAgentAction();
    } catch (_) {}
  }
}

export async function runStateDeleteExecute() {
  const emails = ctx.fsmSessions[ctx.activePid || ctx.activeToolCallId || 0]?.emails || [];
  const agentBubble = await createNewAgentBubble("Deleting emails...");
  log(
    `[DeleteExecute] Starting deletion of ${emails.length} email(s).`
  );

  let deletedCount = 0;
  const trashCache = new Map();

  const notMoved = [];
  for (const email of emails) {
    const countBefore = deletedCount;
    try {
      try {
        // Resolve uniqueId to internal weID if needed
        let msgId = email.messageId; // Backward compatibility
        if (!msgId && email.uniqueId) {
          const { resolveUniqueMessageKey } = await import("../../agent/modules/utils.js");
          const resolved = await resolveUniqueMessageKey(email.uniqueId);
          if (!resolved) {
            log(
              `[DeleteExecute] Failed to resolve uniqueId '${email.uniqueId}' to one live message`,
              "warn"
            );
            continue;
          }
          msgId = resolved.weID;
        }

        const header = await browser.messages.get(msgId);
        if (!header) {
          log(`[DeleteExecute] No header for msgId ${msgId}`, "warn");
          continue;
        }

        const acctId = header.folder?.accountId;
        let trashFolder = trashCache.get(acctId);
        if (trashFolder === undefined) {
          trashFolder = await getTrashFolderForHeader(header);
          trashCache.set(acctId, trashFolder || null);
        }

        if (trashFolder) {
          await browser.messages.move([msgId], trashFolder.id, {
            isUserAction: true,
          });
          log(
            `[DeleteExecute] Moved message ${msgId} to Trash ${trashFolder.path}.`
          );
          deletedCount++;
        } else {
          log(
            `[DeleteExecute] Trash folder not found for account ${acctId}; skipping ${msgId}.`,
            "warn"
          );
        }
      } catch (err) {
        log(
          `[DeleteExecute] Error processing email (uniqueId: ${
            email.uniqueId || "unknown"
          }, msgId: ${email.messageId || "unknown"}): ${err}`,
          "error"
        );
      }
    } finally {
      if (deletedCount === countBefore) notMoved.push(email.uniqueId);
    }
  }

  agentBubble.classList.remove("loading");
  const resultText =
    deletedCount === 0
      ? "No emails were deleted."
      : deletedCount === 1
      ? "Deleted 1 email."
      : `Deleted ${deletedCount} emails.`;
  streamText(agentBubble, resultText);

  // Record what actually moved so completeExecution reports it truthfully;
  // a run where nothing moved is a failure, not a success.
  const requestedCount = emails.length;
  const execPid = ctx.activePid || ctx.activeToolCallId || 0;
  const execSess = execPid ? ctx.fsmSessions[execPid] : null;
  if (execSess) execSess.deleteResult = { requested: requestedCount, deleted: deletedCount, notMoved };
  if (deletedCount === 0) {
    if (execSess) {
      execSess.failReason = requestedCount === 0
        ? "No emails were selected."
        : `None of the ${requestedCount} selected email(s) could be deleted:\n${emailLines(notMoved)}`;
    }
    ctx.state = "exec_fail";
  } else {
    ctx.state = "exec_success";
  }
  const core = await import("./core.js");
  await core.executeAgentAction();
}
