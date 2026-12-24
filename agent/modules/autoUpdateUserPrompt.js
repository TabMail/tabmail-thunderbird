/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { decoderFor, encodedText } from "./storedText.js";
import { readActionConfig, resolveActionConfig } from "./actionCompactConfig.js";
import { SETTINGS } from "./config.js";
import { origKey as actionOrigKey, userPromptKey as actionUserPromptKey } from "./actionCache.js";
import * as idb from "./idbStorage.js";
import { FENCED_JSON_READER, processJSONResponse, sendChat } from "./llm.js";
import { applyActionPatch } from "./patchApplier.js";
import { readBeforeAI, withoutLackingLines, writeAfterRead } from "./promptStore.js";
import {
    getRealSubject,
    getUniqueMessageKey,
    log,
    saveChatLog
} from "./utils.js";

/**
 * Load action config from storage (set in prompts config page)
 */
async function getActionConfig() {
    try {
        return await readActionConfig();
    } catch (e) {
        log(`[TMDBG AutoPrompt] Failed to load action config, using defaults: ${e}`, "warn");
        return resolveActionConfig(undefined, undefined);
    }
}

// Note: The original agent-assigned action, justification, and user prompt are stored once under keys:
//   "action:orig:<uniqueKey>", "action:justification:<uniqueKey>", and "action:userprompt:<uniqueKey>"
// where <uniqueKey> matches the action cache identifier (e.g., summaryId or header Message-Id).
// These are write-once and should never be updated. Implementation lives in modules/actionGenerator.js 
// (recordOriginalActionOnce, recordOriginalUserPromptOnce).


export async function autoUpdateUserPromptOnMove(messageId, payload = {}) {
    try {
        const { source = "", action = "", beforeId = null, afterId = null, fromFolder = null, toFolder = null, details = null } = payload || {};
        const meta = JSON.stringify({ source, action, beforeId, afterId, fromFolder, toFolder, details });
        log(`[TMDBG AutoPrompt] onMove invoked for message ${messageId}`);
    } catch (e) {
        log(`[TMDBG AutoPrompt] Error in autoUpdateUserPromptOnMove for message ${messageId}: ${e}`, "error");
    }
}

// ----------------------------------------------------------
// Simple serialized queue (semaphore of 1) for onTag updates (DS-REFINE-QUEUE): each refine's backend call
// starts after the last one's write, so it reads what that one saved. The queue holds nothing of the
// prompt store; each refine reads when it runs and writes against the change counter it read (DS-AI).
// ----------------------------------------------------------
let _autoPromptUpdateChain = Promise.resolve();

async function _runExclusively(taskName, fn) {
    const queuedAt = Date.now();
    const runner = async () => {
        const startedAt = Date.now();
        const waitMs = startedAt - queuedAt;
        log(`[TMDBG AutoPrompt] Lock acquired for ${taskName} after ${waitMs}ms wait.`);
        try {
            return await fn();
        } finally {
            const dur = Date.now() - startedAt;
            log(`[TMDBG AutoPrompt] Lock released for ${taskName}; duration=${dur}ms.`);
        }
    };
    // Chain the runner to guarantee single concurrency, regardless of prior errors
    const p = _autoPromptUpdateChain.then(runner, runner);
    _autoPromptUpdateChain = p.catch(() => {});
    return p;
}

async function _autoUpdateUserPromptOnTagImpl(messageId, action, extra = {}) {
    try {
        const { source = "manual-tag" } = extra || {};
        const meta = JSON.stringify({ source, action, ...extra });
        log(`[TMDBG AutoPrompt] onTag invoked for message ${messageId} with ${meta}`);

        // Resolve unique header-key and load message header for metadata
        const uniqueKey = await getUniqueMessageKey(messageId);
        let header = null;
        try { header = await browser.messages.get(messageId); } catch (_) {}

        // Attempt to load cached summary data; do NOT compute fallbacks here
        const summaryKey = "summary:" + uniqueKey;
        const summaryObj = await idb.get(summaryKey);
        const summary = summaryObj?.[summaryKey] || null;
        if (!summary) {
            log(`[TMDBG AutoPrompt] No summary cached for ${uniqueKey}; skipping guideline update.`);
            return;
        }

        // Original agent action (write-once record)
        const origKey = actionOrigKey(uniqueKey);
        const origObj = await idb.get(origKey);
        const originalAgentAction = (origObj && origObj[origKey]) || "";
        if (!originalAgentAction) {
            log(`[TMDBG AutoPrompt] Original agent action missing for ${uniqueKey}; continuing with empty.`);
        }

        // Original user action prompt (write-once record)
        const userPromptKey = actionUserPromptKey(uniqueKey);
        const userPromptObj = await idb.get(userPromptKey);
        // Stored AI text, { text, values }: sent with its own entries so its ids are carried. A record written before
        // entries were kept is the plain string, read as a text with none.
        const originalRecord = userPromptObj?.[userPromptKey];
        const originalUserActionPrompt = typeof originalRecord === "string"
            ? encodedText(originalRecord, [])
            : encodedText(originalRecord?.text, originalRecord?.values);
        if (!originalUserActionPrompt.text) {
            log(`[TMDBG AutoPrompt] Original user action prompt missing for ${uniqueKey}; continuing with empty.`);
        }

        // Skip update if the original action is the same as the current action.
        if (originalAgentAction === action) {
            log(`[TMDBG AutoPrompt] Original agent action is the same as the current action for ${uniqueKey}; skipping.`);
            return;
        }

        // Current user_action.md, its labels and the change counter, read before the backend call (DS-AI)
        const read = await readBeforeAI("action", "autoUpdateUserPromptOnTag");
        // Untrimmed: the device's own lines around the rules are kept as they are (DS-SKELETON).
        const currentUserActionMd = read.content;
        if (!currentUserActionMd.trim()) {
            log(`[TMDBG AutoPrompt] user_action.md empty or missing; skipping.`);
            return;
        }

        // Load action config (user-configurable compaction threshold)
        const actionConfig = await getActionConfig();
        log(`[TMDBG AutoPrompt] Using action config: compact_threshold=${actionConfig.compact_threshold}`);

        // Build single consolidated message that backend will process
        const systemMsg = {
            role: "system",
            content: "system_prompt_action_refine",
            subject: (header ? await getRealSubject(header) : null) || summary?.subject || "Not Available",
            from_sender: header?.author || summary?.fromSender || "Unknown",
            // Stored AI text, sent with its own entries so its ids are carried.
            summary_blurb: encodedText(summary?.blurb || "", summary?.values),
            todos: encodedText(summary?.todos || "", summary?.values),
            original_agent_action: originalAgentAction,
            original_user_action_prompt: encodedText(withoutLackingLines(originalUserActionPrompt.text, originalUserActionPrompt.values), originalUserActionPrompt.values),
            user_manual_tag: action || "",
            current_user_action_md: encodedText(currentUserActionMd, read.values),
            action_compact_threshold: actionConfig.compact_threshold,
            action_compact_threshold_chars: actionConfig.compact_threshold_chars,
        };

        const messages = [systemMsg];
        // The patch is read with processJSONResponse: its strings are restored after that parse (the fenced reader).
        const resp = await sendChat(messages, { privacyReader: FENCED_JSON_READER });
        if (!resp?.assistant) {
            log(`[TMDBG AutoPrompt] LLM returned empty patch for ${uniqueKey}`, "warn");
            return;
        }

        // Parse strict JSON: { patch: "..." }. The stored form (`assistant_encoded`): its ids in place, as the stored
        // rules it is matched against hold them, with their entries saved beside them.
        const answer = resp.assistant_encoded;
        const parsed = processJSONResponse(answer.text) || {};
        const patchText = typeof parsed.patch === "string" ? parsed.patch.trim() : "";
        if (!patchText) {
            log(`[TMDBG AutoPrompt] No patch provided for ${uniqueKey}; skipping.`);
            // Still persist chat for debugging
            saveChatLog("tabmail_action_update", uniqueKey, messages, resp.assistant);
            return;
        }

        // Apply action patch, matching each line as a person reads it (the rules' and the answer's entries decoded).
        const values = [...(read.values ?? []), ...answer.values];
        const updated = applyActionPatch(currentUserActionMd, patchText, await decoderFor(values));
        if (updated == null) {
            log(`[TMDBG AutoPrompt] Failed to apply action patch for ${uniqueKey}; leaving guideline unchanged.`, "warn");
            saveChatLog("tabmail_action_update", uniqueKey, messages, resp.assistant);
            return;
        }
        if (updated === currentUserActionMd) {
            log(`[TMDBG AutoPrompt] Action patch applied produced no change for ${uniqueKey}.`);
            saveChatLog("tabmail_action_update", uniqueKey, messages, resp.assistant);
            return;
        }

        // Saved against the read before the backend call. Dropped, with nothing saved, when the rules
        // changed during the call (an edit, a sync, another refine) or the store stayed busy.
        try {
            await writeAfterRead("action", read, updated, "autoUpdateUserPromptOnTag", values);
            log(`[TMDBG AutoPrompt] user_action.md updated (len ${updated.length}) for ${uniqueKey}.`);
        } catch (e) {
            log(`[TMDBG AutoPrompt] ${e?.changed || e?.busy ? "SKIP" : "Failed to persist updated user_action.md"}: ${e} (${uniqueKey})`, e?.changed || e?.busy ? "info" : "error");
            saveChatLog("tabmail_action_update", uniqueKey, messages, resp.assistant);
            return;
        }

        // Notify listeners (e.g., config page) that action prompt was updated
        try {
            const evt = (SETTINGS && SETTINGS.events && SETTINGS.events.userActionPromptUpdated) || "user-action-prompt-updated";
            await browser.runtime.sendMessage({ command: evt, key: "user_prompts:user_action.md", uniqueKey, source });
        } catch (e) {
            log(`[TMDBG AutoPrompt] Failed to send update notification: ${e}`, "warn");
        }

        // Save full chat log for auditing
        saveChatLog("tabmail_action_update", uniqueKey, messages, resp.assistant);
    } catch (e) {
        log(`[TMDBG AutoPrompt] Error in autoUpdateUserPromptOnTag for message ${messageId}: ${e}`, "error");
    }
}

export async function autoUpdateUserPromptOnTag(messageId, action, extra = {}) {
    return _runExclusively("autoUpdateUserPromptOnTag", () => _autoUpdateUserPromptOnTagImpl(messageId, action, extra));
}

// ----------------------------------------------------------
// Manual "Compact now" — runs compaction-only refine
// ----------------------------------------------------------

/**
 * Count DEL + ADD ops in a patch text.
 * Each op starts with a line that is exactly "DEL" or "ADD".
 */
function _countPatchOps(patchText) {
    if (!patchText) return 0;
    return patchText.split("\n").filter(l => l === "DEL" || l === "ADD").length;
}

async function _compactActionRulesNowImpl() {
    log("[TMDBG AutoPrompt] compactActionRulesNow: start");

    const read = await readBeforeAI("action", "compactActionRulesNow");
    // Untrimmed: the device's own lines around the rules are kept as they are (DS-SKELETON).
    const currentUserActionMd = read.content;
    if (!currentUserActionMd.trim()) {
        log("[TMDBG AutoPrompt] compactActionRulesNow: user_action.md empty; nothing to compact.");
        return { ok: true, applied: 0 };
    }

    const actionConfig = await getActionConfig();
    log(`[TMDBG AutoPrompt] compactActionRulesNow: compact_threshold=${actionConfig.compact_threshold}, compact_threshold_chars=${actionConfig.compact_threshold_chars}`);

    // Build the compact-only system message — email metadata fields are empty strings for template safety
    const systemMsg = {
        role: "system",
        content: "system_prompt_action_refine",
        subject: "",
        from_sender: "",
        summary_blurb: "",
        todos: "",
        original_agent_action: "",
        original_user_action_prompt: "",
        user_manual_tag: "",
        // Stored AI text, sent with its own entries so its ids are carried.
        current_user_action_md: encodedText(currentUserActionMd, read.values),
        action_compact_threshold: actionConfig.compact_threshold,
        action_compact_threshold_chars: actionConfig.compact_threshold_chars,
        action_compact_only: true,
    };

    const resp = await sendChat([systemMsg], { privacyReader: FENCED_JSON_READER });
    if (!resp?.assistant) {
        log("[TMDBG AutoPrompt] compactActionRulesNow: LLM returned empty response.", "warn");
        return { ok: false, error: "LLM returned empty response" };
    }

    // The stored form (`assistant_encoded`): its ids in place, as the stored rules it is matched against hold them.
    const answer = resp.assistant_encoded;
    const parsed = processJSONResponse(answer.text) || {};
    const patchText = typeof parsed.patch === "string" ? parsed.patch.trim() : "";
    if (!patchText) {
        // The backend attaches a machine-readable reason to empty-patch exits
        // (guard trip / non-applying ops / model failure) so a discarded merge
        // is distinguishable from a genuinely clean rules file.
        const reason = typeof parsed.reason === "string" ? parsed.reason : "";
        log(`[TMDBG AutoPrompt] compactActionRulesNow: empty patch; reason len=${reason.length}.`);
        return { ok: true, applied: 0, reason };
    }

    // Each line matched as a person reads it (the rules' and the answer's entries decoded).
    const values = [...(read.values ?? []), ...answer.values];
    const updated = applyActionPatch(currentUserActionMd, patchText, await decoderFor(values));
    if (updated == null) {
        log("[TMDBG AutoPrompt] compactActionRulesNow: applyActionPatch failed (null).", "warn");
        return { ok: false, error: "patch apply failed" };
    }
    if (updated === currentUserActionMd) {
        log("[TMDBG AutoPrompt] compactActionRulesNow: patch produced no change.");
        return { ok: true, applied: 0 };
    }

    // Saved against the read before the backend call (DS-AI). Dropped when the rules changed meanwhile.
    try {
        await writeAfterRead("action", read, updated, "compactActionRulesNow", values);
        log(`[TMDBG AutoPrompt] compactActionRulesNow: user_action.md updated (len ${updated.length}).`);
    } catch (e) {
        if (e?.changed) {
            log(`[TMDBG AutoPrompt] compactActionRulesNow: SKIP — user_action.md changed during backend call.`);
            return { ok: false, reason: "drift" };
        }
        log(`[TMDBG AutoPrompt] compactActionRulesNow: Failed to persist: ${e}`, "error");
        return { ok: false, error: String(e) };
    }

    // Notify listeners (e.g., prompts page)
    try {
        const evt = (SETTINGS && SETTINGS.events && SETTINGS.events.userActionPromptUpdated) || "user-action-prompt-updated";
        await browser.runtime.sendMessage({ command: evt, key: "user_prompts:user_action.md", source: "compact-now" });
    } catch (e) {
        log(`[TMDBG AutoPrompt] compactActionRulesNow: Failed to send update notification: ${e}`, "warn");
    }

    const opCount = _countPatchOps(patchText);
    log(`[TMDBG AutoPrompt] compactActionRulesNow: done, applied ${opCount} ops.`);
    return { ok: true, applied: opCount };
}

export async function compactActionRulesNow() {
    return _runExclusively("compactActionRulesNow", () => _compactActionRulesNowImpl());
}

