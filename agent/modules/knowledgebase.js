/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { formatTimestampForAgent, renderToPlainText } from "../../chat/modules/helpers.js";
import { SETTINGS } from "./config.js";
import { sendChat } from "./llm.js";
import { EncodedText } from "./privacyFilter/encoded.js";
import { readBeforeAI, writeAfterRead } from "./promptStore.js";
import { encodedText } from "./storedText.js";
import {
    log,
    saveChatLog
} from "./utils.js";


// ----------------------------------------------------------
// Configuration for KB operations
// ----------------------------------------------------------
const KB_CONFIG = {
    llmTimeoutMs: 120000, // 120 seconds timeout (backend does multiple LLM calls)
    // Defaults for KB (can be overridden by user config in prompts page)
    defaultReminderRetentionDays: 14,
    defaultMaxBullets: 200,
};

// `[USER]:` or `[AGENT]:` as a reader could take it: any case, with anything between its characters that is no visible ASCII one:
// white space, characters that show nothing, letters of other scripts. (U+017F and U+212A are an s and a k in any case.) Same rule on iOS: `KBRefinementService.chatMark`.
const CHAT_MARK = (() => {
    const gap = String.raw`[^\x21-\x7E\u017F\u212A]*`;
    const words = ["USER", "AGENT"].map((word) => [...word].join(gap)).join("|");
    return new RegExp(String.raw`\[(${gap}(?:${words})${gap})\](?=${gap}:)`, "giu");
})();

/** One turn of the chat the refine reads. The backend and the model tell the turns apart by the mark in front of each, so
 *  inside a turn that mark is written with round brackets. Only this copy changes, never the stored or shown chat. */
function chatTurn(role, text) {
    return `[${role}]: ${text.replace(CHAT_MARK, "($1)")}`;
}

/**
 * Load KB config from storage (set in prompts config page)
 */
async function getKbConfig() {
    try {
        const key = "user_prompts:kb_config";
        const obj = await browser.storage.local.get(key);
        const config = obj[key] || {};
        return {
            reminder_retention_days: config.reminder_retention_days || KB_CONFIG.defaultReminderRetentionDays,
            max_bullets: config.max_bullets || KB_CONFIG.defaultMaxBullets,
        };
    } catch (e) {
        log(`-- KB -- Failed to load KB config, using defaults: ${e}`, "warn");
        return {
            reminder_retention_days: KB_CONFIG.defaultReminderRetentionDays,
            max_bullets: KB_CONFIG.defaultMaxBullets,
        };
    }
}

// ----------------------------------------------------------
// Simple serialized queue (semaphore of 1) for kb updates (DS-REFINE-QUEUE): each refine's backend call
// starts after the last one's write, so it reads what that one saved. The queue holds nothing of the
// prompt store; each refine reads when it runs and writes against the change counter it read (DS-AI).
// ----------------------------------------------------------
let _kbUpdateChain = Promise.resolve();

async function _runExclusively(taskName, fn) {
    const queuedAt = Date.now();
    const runner = async () => {
        const startedAt = Date.now();
        const waitMs = startedAt - queuedAt;
        log(`-- KB -- Lock acquired for ${taskName} after ${waitMs}ms wait.`);
        try {
            return await fn();
        } finally {
            const dur = Date.now() - startedAt;
            log(`-- KB -- Lock released for ${taskName}; duration=${dur}ms.`);
        }
    };
    // Chain the runner to guarantee single concurrency, regardless of prior errors
    const p = _kbUpdateChain.then(runner, runner);
    _kbUpdateChain = p.catch(() => {});
    return p;
}

/**
 * What the debug file keeps of an answer: a refined knowledge base's whole answer without its error text, and
 * of a failed one only its code and kind. A provider's error text is for the user to read, never for a file.
 */
function answerForDebugFile(response) {
    if (!response) return null;
    if (response.err || typeof response.refined_kb !== "string") {
        return { failed: response.connection_lost ? "connection_lost" : "error", error_code: response.error_code };
    }
    const { error_detail: _providerText, ...kept } = response;
    return kept;
}

/** What a Compress the user started says when the knowledge base changed during its backend call (DS-AI). */
export const KB_CHANGED_MEANWHILE = "The knowledge base changed while it was being compressed, so nothing was saved. Try again.";

/**
 * Compress/refine the KB without chat history.
 * Triggered manually from the prompts config page.
 * Returns { ok, error }.
 */
export async function kbCompress() {
    return _runExclusively("kbCompress", async () => {
        try {
            const read = await readBeforeAI("kb", "kbCompress");
            const kbText = read.content.trim();
            if (!kbText) {
                return { ok: true };
            }

            const kbConfig = await getKbConfig();
            const currentTime = formatTimestampForAgent();

            // Stored AI text: sent with its own entries, so its ids are carried.
            const systemMsg = {
                role: "system",
                content: "system_prompt_kb_refine",
                current_user_kb_md: encodedText(kbText, read.values),
                chat_history: "",
                current_time: currentTime,
                reminder_retention_days: kbConfig.reminder_retention_days,
                max_bullets: kbConfig.max_bullets,
            };

            log(`-- KB -- Starting manual KB compress (${kbText.split('\n').filter(l => l.trim()).length} entries)`);

            const response = await Promise.race([
                sendChat([systemMsg], { ignoreSemaphore: true }),
                new Promise((_, reject) => setTimeout(() => reject(new Error("KB compress timeout")), KB_CONFIG.llmTimeoutMs)),
            ]);

            saveChatLog("tabmail_kb_compress", Date.now(), [systemMsg], answerForDebugFile(response));

            if (!response || response.err) {
                const errMsg = response?.err || "empty response";
                log(`-- KB -- KB compress error (len=${String(errMsg).length})`, "warn");
                return { ok: false, error: errMsg };
            }

            if (typeof response.refined_kb !== "string") {
                log(`-- KB -- No refined_kb in compress response`);
                return { ok: false, error: "No refined KB returned" };
            }

            // Stored encoded, with the entries of its ids.
            const updatedKb = response.refined_kb_encoded;
            let kbChanged = false;
            try {
                kbChanged = (await writeAfterRead("kb", read, updatedKb.text, "kbCompress", updatedKb.values)).outcome === "saved";
            } catch (e) {
                if (!e?.changed) throw e;
                // The user started this: they are told, and can run it again on the knowledge base as it is now.
                log(`-- KB -- Compressed KB dropped: ${e.message}`);
                return { ok: false, error: KB_CHANGED_MEANWHILE };
            }

            if (kbChanged) {
                log(`-- KB -- Compressed KB saved (${updatedKb.text.split('\n').filter(l => l.trim()).length} entries)`);

                // Trigger reminder extraction after KB save
                try {
                    const { generateKBReminders } = await import("./kbReminderGenerator.js");
                    generateKBReminders(false).catch(e => {
                        log(`-- KB -- Failed to trigger KB reminder extraction after compress: ${e}`, "warn");
                    });
                } catch (e) {
                    log(`-- KB -- Failed to import KB reminder extraction: ${e}`, "warn");
                }
            } else {
                log(`-- KB -- No changes after compress`);
            }

            // The page shows what was saved by reading the store again (the text and its labels together).
            const result = { ok: true };
            if (response.debug_steps) {
                result.debug_steps = response.debug_steps;
            }
            return result;
        } catch (e) {
            log(`-- KB -- Error in kbCompress: ${e}`, "error");
            saveChatLog("tabmail_kb_compress_failed", Date.now(), [], `ERROR: ${e}`);
            return { ok: false, error: e instanceof Error ? e.message : String(e) };
        }
    });
}

// ----------------------------------------------------------
// Periodic KB update for infinite chat (cursor-based, chunked)
// ----------------------------------------------------------
const KB_PERIODIC = {
    minPendingExchanges: 3,       // minimum exchanges before running
    cooldownMs: 5 * 60 * 1000,    // 5 minutes between updates
    chunkSize: 10,                 // exchanges per LLM call
    chunkOverlap: 2,               // overlapping exchanges between chunks
};

/**
 * Periodic KB refinement from the chat's turns, at a session boundary.
 * Processes unprocessed turns (after cursor) in overlapping chunks.
 * FTS indexing is NOT done here — it's immediate per-turn in converse.js.
 *
 * @param {object[]} turns - The stored turns as they were before the new session's break was stored: storing
 *   it lets the store trim the session that ended, so turns read after it can lack that session's first ones.
 * @param {object} meta - The window's own chat metadata (ctx.chatMeta), never a second copy: it is saved whole,
 *   so the window's next save would put a cursor kept in another copy back to its old value.
 */
export async function periodicKbUpdate(turns, meta) {
    return _runExclusively("periodicKbUpdate", () => _periodicKbUpdateImpl(turns, meta));
}

async function _periodicKbUpdateImpl(turns, meta) {
    try {
        const { getTurnsAfterCursor, advanceCursor, saveMeta, indexTurnToFTS, sendableTurn } =
            await import("../../chat/modules/persistentChatStore.js");

        if (!turns.length) {
            log(`-- KB Periodic -- No turns, skipping`);
            return;
        }

        // Get unprocessed turns
        const pending = getTurnsAfterCursor(turns, meta);

        // Count exchanges (user+assistant pairs)
        const pendingExchanges = Math.floor(
            pending.filter(t => t.role === "user" || t.role === "assistant").length / 2
        );

        if (pendingExchanges < KB_PERIODIC.minPendingExchanges) {
            log(`-- KB Periodic -- Only ${pendingExchanges} pending exchanges (min ${KB_PERIODIC.minPendingExchanges}), skipping`);
            return;
        }

        // Time guard (skip if recently updated)
        if (meta.lastKbUpdateTs) {
            const sinceLastUpdate = Date.now() - meta.lastKbUpdateTs;
            if (sinceLastUpdate < KB_PERIODIC.cooldownMs) {
                log(`-- KB Periodic -- Last update ${Math.round(sinceLastUpdate / 60000)}min ago (cooldown ${KB_PERIODIC.cooldownMs / 60000}min), skipping`);
                return;
            }
        }

        log(`-- KB Periodic -- Starting: ${pendingExchanges} exchanges to process`);

        // Build message pairs from pending turns
        const messagePairs = [];
        for (let i = 0; i < pending.length; i++) {
            const t = pending[i];
            if (t.role === "user") {
                const next = pending[i + 1];
                if (next && next.role === "assistant") {
                    messagePairs.push({ user: t, assistant: next });
                    i++; // skip paired assistant
                }
            }
        }

        if (messagePairs.length === 0) {
            log(`-- KB Periodic -- No complete exchange pairs found, skipping`);
            return;
        }

        // --- Deferred FTS indexing: index pending turns now (before KB refinement) ---
        // FTS stores plain text (rendered via markdown pipeline) — no idMap needed.
        // FTS upserts by memId, so re-indexing on retry is safe.
        try {
            let ftsIndexed = 0;
            for (const pair of messagePairs) {
                try {
                    await indexTurnToFTS(pair.user, pair.assistant);
                    ftsIndexed++;
                } catch (e) {
                    log(`-- KB Periodic -- FTS index failed for turn ${pair.assistant._id}: ${e}`, "warn");
                }
            }
            // Also index standalone assistant turns (welcome_back, proactive, greeting)
            // that aren't part of user+assistant pairs
            const pairedTurnIds = new Set();
            for (const pair of messagePairs) {
                pairedTurnIds.add(pair.user._id);
                pairedTurnIds.add(pair.assistant._id);
            }
            for (const t of pending) {
                if (t.role === "assistant" && !pairedTurnIds.has(t._id) && t._type !== "separator") {
                    try {
                        await indexTurnToFTS(null, t);
                        ftsIndexed++;
                    } catch (e) {
                        log(`-- KB Periodic -- FTS index failed for standalone turn ${t._id}: ${e}`, "warn");
                    }
                }
            }
            if (ftsIndexed > 0) {
                log(`-- KB Periodic -- Indexed ${ftsIndexed} entries to FTS`);
            }
        } catch (e) {
            log(`-- KB Periodic -- FTS batch indexing failed (non-fatal): ${e}`, "warn");
        }

        // Process in overlapping chunks
        const { chunkSize, chunkOverlap } = KB_PERIODIC;
        const advance = chunkSize - chunkOverlap;

        let chunkStart = 0;
        let chunkIndex = 0;

        while (chunkStart < messagePairs.length) {
            const chunkEnd = Math.min(chunkStart + chunkSize, messagePairs.length);
            const chunk = messagePairs.slice(chunkStart, chunkEnd);
            chunkIndex++;

            log(`-- KB Periodic -- Chunk ${chunkIndex}: exchanges ${chunkStart + 1}-${chunkEnd} of ${messagePairs.length}`);

            // Build chat history text from chunk
            // Render through markdown pipeline so [Email](id) becomes stable subject text
            // An answer is stored AI text: its part keeps its own entries, so its ids are carried (EncodedText.joined).
            const chatHistoryParts = [];
            for (const pair of chunk) {
                const userText = pair.user.user_message || pair.user.content || "";
                // An answer stored before entries existed is left out (sendableTurn): the chunk keeps the user's line.
                const assistantText = sendableTurn(pair.assistant) ? pair.assistant.content || "" : "";
                if (userText) chatHistoryParts.push(chatTurn("USER", await renderToPlainText(userText)));
                if (assistantText) chatHistoryParts.push(encodedText(chatTurn("AGENT", await renderToPlainText(assistantText)), pair.assistant.values));
            }
            const chatHistory = EncodedText.joined(chatHistoryParts.flatMap((part, index) => (index === 0 ? [part] : ["\n\n", part])));

            // The KB as it is now, its labels and the change counter (DS-AI). A failed read ends the run
            // here, the cursor where the last chunk left it.
            let read;
            try {
                read = await readBeforeAI("kb", "periodicKbUpdate");
            } catch (e) {
                log(`-- KB Periodic -- Chunk ${chunkIndex}: KB not read, stopping: ${e}`, "warn");
                return;
            }

            // Send to backend for KB refinement
            try {
                // Stored AI text: sent with its own entries, so its ids are carried.
                const currentUserKBMd = encodedText(read.content.trim(), read.values);
                const kbConfig = await getKbConfig();
                const currentTime = formatTimestampForAgent();

                const systemMsg = {
                    role: "system",
                    content: "system_prompt_kb_refine",
                    current_user_kb_md: currentUserKBMd,
                    chat_history: chatHistory,
                    current_time: currentTime,
                    reminder_retention_days: kbConfig.reminder_retention_days,
                    max_bullets: kbConfig.max_bullets,
                };

                const requestStartTime = Date.now();
                const timeoutPromise = new Promise((_, reject) =>
                    setTimeout(() => reject(new Error("KB periodic chunk timeout")), KB_CONFIG.llmTimeoutMs)
                );
                const sendChatPromise = sendChat([systemMsg], { ignoreSemaphore: true });
                const response = await Promise.race([sendChatPromise, timeoutPromise]);

                const requestDuration = Date.now() - requestStartTime;
                log(`-- KB Periodic -- Chunk ${chunkIndex} completed in ${requestDuration}ms`);

                if (response && typeof response.refined_kb === "string") {
                    // Stored encoded, with the entries of its ids.
                    const refinedKb = response.refined_kb_encoded;

                    // Saved against the read before the backend call. Dropped when the knowledge base changed
                    // during the call or the store stayed busy: the run stops (below), the cursor where the
                    // chunk before this one left it, so the next run refines this chunk again.
                    const key = "user_prompts:user_kb.md";
                    if ((await writeAfterRead("kb", read, refinedKb.text, "periodicKbUpdate", refinedKb.values)).outcome === "saved") {
                        log(`-- KB Periodic -- Chunk ${chunkIndex}: KB updated (${refinedKb.text.length} chars)`);

                        // Notify listeners
                        try {
                            const evt = (SETTINGS?.events?.userKBPromptUpdated) || "user-kb-prompt-updated";
                            await browser.runtime.sendMessage({ command: evt, key, source: "periodic_kb_update" });
                        } catch (_) {}

                        // Trigger KB reminder extraction
                        try {
                            const { generateKBReminders } = await import("./kbReminderGenerator.js");
                            generateKBReminders(false).catch(() => {});
                        } catch (_) {}
                    } else {
                        log(`-- KB Periodic -- Chunk ${chunkIndex}: no KB changes`);
                    }
                }

                saveChatLog("tabmail_kb_periodic", Date.now(), [systemMsg], answerForDebugFile(response));
                // A failed request stops the run, the cursor where the chunk before this one left it: moved past
                // it, these turns would never reach the knowledge base.
                if (typeof response?.refined_kb !== "string") {
                    log(`-- KB Periodic -- Chunk ${chunkIndex}: no refined_kb in response, stopping`, "warn");
                    return;
                }
            } catch (e) {
                if (e?.changed || e?.busy) log(`-- KB Periodic -- Chunk ${chunkIndex}: refined KB dropped, stopping: ${e.message}`);
                else log(`-- KB Periodic -- Chunk ${chunkIndex} failed, stopping: ${e}`, "error");
                return;
            }

            // Advance cursor to last pair in this chunk
            const lastPairInChunk = chunk[chunk.length - 1];
            advanceCursor(meta, lastPairInChunk.assistant._id);

            // Move to next chunk (advance by chunkSize - overlap)
            chunkStart += advance;
        }

        // Update lastKbUpdateTs
        meta.lastKbUpdateTs = Date.now();
        saveMeta(meta);

        // Record timestamp so init.js can filter out KB-summarized turns
        // from agentConverseMessages (avoids sending redundant history to backend)
        try {
            await browser.storage.local.set({ kb_last_summarized_ts: Date.now() });
            log(`-- KB Periodic -- Set kb_last_summarized_ts for chat history filtering`);
        } catch (e) {
            log(`-- KB Periodic -- Failed to set kb_last_summarized_ts: ${e}`, "warn");
        }

        log(`-- KB Periodic -- Complete: processed ${chunkIndex} chunk(s), ${messagePairs.length} exchanges`);
    } catch (e) {
        log(`-- KB Periodic -- Error: ${e}`, "error");
    }
}

