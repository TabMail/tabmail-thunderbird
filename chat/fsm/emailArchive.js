/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// archive.js – list + archive emails workflow
// Thunderbird 140 MV3

import { ctx } from "../modules/context.js";
import { renderEmailSelectionList, streamText } from "../modules/helpers.js";

import { buildInboxContext } from "../../agent/modules/inboxContext.js";
import { decodedSummary } from "../../agent/modules/storedText.js";
import { getArchiveFolderForHeader, log } from "../../agent/modules/utils.js";

import { createNewAgentBubble } from "../chat.js";
import { awaitUserInput } from "../modules/converse.js";
import { emailLines, EMAILS_NOT_FOUND } from "../modules/saveConfirm.js";
import { relayFsmConfirmation, buildEmailListSummary } from "../../chatlink/modules/fsm.js";

export async function runStateArchiveListEmails() {
  const pid = ctx.activePid || ctx.activeToolCallId || 0;
  // Stop can end the call while its emails are looked up or listed; it then shows and asks nothing more.
  const ended = () => (ctx.activePid || ctx.activeToolCallId || 0) !== pid;
  const agentBubble = await createNewAgentBubble(
    "Finding emails to archive..."
  );

  let archiveContextArray = [];
  try {
    const sess = pid ? (ctx.fsmSessions[pid] ||= {}) : {};
    // Set, also empty, when the call named emails; the tagged ones are listed only for a call that named none.
    const overrideIds = sess.overrideInternalIds;
    log(`[TMDBG ArchiveList] Pre-build diagnostic: overrideIds.length=${overrideIds?.length}`);
    if (overrideIds) {
      log(
        `[TMDBG ArchiveList] Using override internal_ids (count=${overrideIds.length}) to build archive list.`
      );
      const tmp = [];
      for (const id of overrideIds) {
        try {
          const header = await browser.messages.get(id);
          if (!header) {
            log(`[TMDBG ArchiveList] No header for override id=${id}`, "warn");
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
            log(`[TMDBG ArchiveList] Override id=${id} summary: blurb=${!!blurb} todos=${!!todos}`);
          } catch (e) {
            log(`[TMDBG ArchiveList] Failed to fetch summary for override id=${id}: ${e}`, "warn");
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
            action: "archive",
          });
        } catch (e) {
          log(
            `[TMDBG ArchiveList] Failed to fetch header for override id=${id}: ${e}`,
            "warn"
          );
        }
      }
      archiveContextArray = tmp;
    } else {
      const fullContextArray = JSON.parse(await buildInboxContext());
      log(`[TMDBG ArchiveList] buildInboxContext returned ${fullContextArray.length} total items`);
      if (fullContextArray.length > 0) {
        log(`[TMDBG ArchiveList] First item from buildInboxContext:`, "info");
        log(`[TMDBG ArchiveList] uniqueId=${fullContextArray[0].uniqueId} action=${fullContextArray[0].action} hasBlurb=${!!fullContextArray[0].blurb} hasTodos=${!!fullContextArray[0].todos}`, "info");
      }
      archiveContextArray = fullContextArray.filter(
        (e) => e.action === "archive"
      );
      log(
        `[TMDBG ArchiveList] Found ${archiveContextArray.length} message(s) tagged for archiving.`
      );
      if (archiveContextArray.length > 0) {
        log(`[TMDBG ArchiveList] First ARCHIVED item:`, "info");
        log(`[TMDBG ArchiveList] uniqueId=${archiveContextArray[0].uniqueId} hasBlurb=${!!archiveContextArray[0].blurb} hasTodos=${!!archiveContextArray[0].todos}`, "info");
      }
    }
  } catch (e) {
    log(
      `[TMDBG ArchiveList] Failed to build filtered inbox context: ${e}`,
      "error"
    );
  }

  if (ended()) return;

  // One entry per message: a repeated id (e.g. the same unique_id sent twice)
  // would otherwise be moved once and then reported as not moved.
  {
    const seen = new Set();
    archiveContextArray = archiveContextArray.filter((e) => {
      const key = e.uniqueId || e.internalId;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  let assistantText = "";
  if (archiveContextArray.length > 1) {
    assistantText = `${archiveContextArray.length} messages to archive.\n`;
  } else if (archiveContextArray.length === 1) {
    assistantText = "1 message to archive.\n";
  } else {
    assistantText = "No email to archive.\n";
  }

  if (archiveContextArray.length > 0) {
    agentBubble.classList.remove("loading");
    streamText(agentBubble, assistantText);

    try {
      // Shown: the stored blurb and todos, as every screen shows a summary.
      const uiArray = await Promise.all(archiveContextArray.map(async (itm) => ({
        uniqueId: itm.uniqueId,
        messageId: itm.internalId,
        subject: itm.subject,
        from: itm.from,
        dateMs: itm.dateMs,
        ...await decodedSummary({ blurb: itm.blurb || "", todos: itm.todos || "", values: itm.values }),
      })));
      
      // Diagnostic: Log first item to verify data integrity
      if (uiArray.length > 0) {
        log(`[TMDBG ArchiveList] First UI item for tooltip diagnostic:`, "info");
        log(`[TMDBG ArchiveList] uniqueId=${uiArray[0].uniqueId} blurbLength=${uiArray[0].blurb?.length || 0} todosLength=${uiArray[0].todos?.length || 0}`, "info");
      }
      
      if (ended()) return;
      // Each call keeps its own list: its card shows it, and the confirmed step works through it.
      const emails = ((ctx.fsmSessions[pid] ||= {}).emails = uiArray.map((e) => ({
        uniqueId: e.uniqueId,
        messageId: e.messageId, // Keep for backward compatibility
      })));

      const container = document.getElementById("chat-container");
      await renderEmailSelectionList(container, uiArray, { delay: 45, selection: emails });
    } catch (uiErr) {
      log(`[TMDBG ArchiveList] Failed to render UI: ${uiErr}`, "error");
    }

    if (ended()) return;
    assistantText += "[Interactive list of emails to archive]\n\n";
    const confirmBubble = await createNewAgentBubble("Thinking...");
    confirmBubble.classList.remove("loading");
    const bubbleText = "Should I go ahead and archive these emails?";
    streamText(confirmBubble, bubbleText);
    assistantText += bubbleText;

    // Relay confirmation to ChatLink (WhatsApp) if applicable
    try {
      const emailSummary = buildEmailListSummary(archiveContextArray.map(e => ({
        subject: e.subject,
        from: e.from,
      })));
      await relayFsmConfirmation(`${emailSummary}\n\n${bubbleText}`, "yes");
    } catch (e) {
      log(`[ArchiveList] ChatLink relay failed (non-fatal): ${e}`, "warn");
    }

    // Default confirmation suggestion
    try {
      ctx.pendingSuggestion = "yes";
      console.log(
        `[TMDBG ArchiveList] Set pendingSuggestion='${ctx.pendingSuggestion}'`
      );
      if (window.tmShowSuggestion) window.tmShowSuggestion();
    } catch (_) {}

    // Now wait for user input after logging in the action history
    awaitUserInput();
  } else {
    // No emails to archive, move back to the initial state.
    agentBubble.classList.remove("loading");
    streamText(agentBubble, assistantText);

    try {
      if (pid) {
        const sess = (ctx.fsmSessions[pid] ||= {});
        const reason = sess.overrideInternalIds ? EMAILS_NOT_FOUND : "The list of emails to archive is empty.";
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

export async function runStateArchiveExecute() {
  const emails = ctx.fsmSessions[ctx.activePid || ctx.activeToolCallId || 0]?.emails || [];
  const agentBubble = await createNewAgentBubble("Archiving emails...");
  log(
    `[ArchiveExecute] Starting archiving of ${emails.length} email(s).`
  );

  let archivedCount = 0;
  const archiveCache = new Map();

  const notMoved = [];
  for (const email of emails) {
    const countBefore = archivedCount;
    try {
      try {
        // Resolve uniqueId to internal weID if needed
        let msgId = email.messageId; // Backward compatibility
        if (!msgId && email.uniqueId) {
          const { resolveUniqueMessageKey } = await import("../../agent/modules/utils.js");
          const resolved = await resolveUniqueMessageKey(email.uniqueId);
          if (!resolved) {
            log(
              `[ArchiveExecute] Failed to resolve uniqueId '${email.uniqueId}' to one live message`,
              "warn"
            );
            continue;
          }
          msgId = resolved.weID;
        }

        const header = await browser.messages.get(msgId);
        if (!header) {
          log(`[ArchiveExecute] No header for msgId ${msgId}`, "warn");
          continue;
        }

        const acctId = header.folder?.accountId;
        let archiveFolder = archiveCache.get(acctId);
        if (archiveFolder === undefined) {
          archiveFolder = await getArchiveFolderForHeader(header);
          archiveCache.set(acctId, archiveFolder || null);
        }

        if (archiveFolder) {
          await browser.messages.move([msgId], archiveFolder.id, {
            isUserAction: true,
          });
          log(
            `[ArchiveExecute] Moved message ${msgId} to Archive ${archiveFolder.path}.`
          );
          archivedCount++;
        } else {
          log(
            `[ArchiveExecute] Archive folder not found for account ${acctId}; skipping ${msgId}.`,
            "warn"
          );
        }
      } catch (err) {
        log(
          `[ArchiveExecute] Error processing email (uniqueId: ${
            email.uniqueId || "unknown"
          }, msgId: ${email.messageId || "unknown"}): ${err}`,
          "error"
        );
      }
    } finally {
      if (archivedCount === countBefore) notMoved.push(email.uniqueId);
    }
  }

  agentBubble.classList.remove("loading");
  const resultText =
    archivedCount === 0
      ? "No emails were archived."
      : archivedCount === 1
      ? "Archived 1 email."
      : `Archived ${archivedCount} emails.`;
  streamText(agentBubble, resultText);

  // Record what actually moved so completeExecution reports it truthfully;
  // a run where nothing moved is a failure, not a success.
  const requestedCount = emails.length;
  const execPid = ctx.activePid || ctx.activeToolCallId || 0;
  const execSess = execPid ? ctx.fsmSessions[execPid] : null;
  if (execSess) execSess.archiveResult = { requested: requestedCount, archived: archivedCount, notMoved };
  if (archivedCount === 0) {
    if (execSess) {
      execSess.failReason = requestedCount === 0
        ? "No emails were selected."
        : `None of the ${requestedCount} selected email(s) could be archived:\n${emailLines(notMoved)}`;
    }
    ctx.state = "exec_fail";
  } else {
    ctx.state = "exec_success";
  }
  const core = await import("./core.js");
  await core.executeAgentAction();
}
