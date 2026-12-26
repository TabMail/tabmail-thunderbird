/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { endedUnreadable, noteUnreadable } from "./aiRequestLimits.js";
import { formatTimestampForAgent, getSenderName } from "../../chat/modules/helpers.js";
import { executeToolsHeadless } from "../../chat/tools/core.js";
import { SETTINGS } from "./config.js";
import * as idb from "./idbStorage.js";
import { processReplyJson, requestSettings, sendChat, STRUCTURED_JSON_READER } from "./llm.js";
import { readValues } from "./privacyFilter/encoded.js";
import { PRIVACY_REFUSED, PrivacyLoopScope, privacyRefusedJobs } from "./privacyLoop.js";
import { getUserCompositionPrompt, getUserKBPrompt } from "./promptGenerator.js";
import { extractBodyFromParts, formatForLog, getIdentityForMessage, getRealSubject, getUniqueMessageKey, log, safeGetFull, saveChatLog, splitConvertedTextForQuote } from "./utils.js";

export const STORAGE_PREFIX = "reply:";
export const TS_PREFIX = "reply:ts:";
const PFX = "[ReplyGen] ";

/**
 * Removes expired reply entries from idb.
 *
 * The TTL is taken from SETTINGS.replyTTLSeconds. Any entry whose stored
 * timestamp is older than `now - TTL` will be deleted.
 */
export async function purgeExpiredReplyEntries() {
    const ttlMs = SETTINGS.replyTTLSeconds * 1000;
    const cutoff = Date.now() - ttlMs;

    const allKeys = await idb.getAllKeys();
    const payloadsToRemove = new Set();
    const metaToRemove = new Set();

    // Get timestamp entries for reply cache
    const timestampKeys = allKeys.filter(key => key.startsWith(TS_PREFIX));
    const timestampEntries = await idb.get(timestampKeys);

    for (const [key, val] of Object.entries(timestampEntries)) {
        const ts = val?.ts ?? 0;
        if (typeof ts !== "number" || ts < cutoff) {
            // Derive payload key from meta key
            const uniqueKey = key.slice(TS_PREFIX.length);
            const payloadKey = STORAGE_PREFIX + uniqueKey;
            payloadsToRemove.add(payloadKey);
            metaToRemove.add(key);
        }
    }

    // Robustness: handle legacy/buggy cases where payload exists but meta ts key is missing.
    // Treat any payload without a matching TS_PREFIX meta key as expired to prevent unbounded growth.
    const payloadKeys = allKeys.filter(key => key.startsWith(STORAGE_PREFIX) && !key.startsWith(TS_PREFIX));
    for (const payloadKey of payloadKeys) {
        try {
            const uniqueKey = payloadKey.slice(STORAGE_PREFIX.length);
            const metaKey = TS_PREFIX + uniqueKey;
            if (!timestampEntries || !Object.prototype.hasOwnProperty.call(timestampEntries, metaKey)) {
                payloadsToRemove.add(payloadKey);
            }
        } catch (_) {}
    }

    const toRemove = [...payloadsToRemove, ...metaToRemove];
    if (toRemove.length > 0) {
        await idb.remove(toRemove);
        const removedPayload = payloadsToRemove.size;
        const removedMeta = metaToRemove.size;
        const orphanedPayload = Math.max(0, removedPayload - removedMeta);
        log(`${PFX}Purged ${toRemove.length} expired reply entries (payload=${removedPayload}, meta=${removedMeta}, payloadWithoutMeta=${orphanedPayload}).`);
    }
}

/** Stores a reply as stored AI text: `replyText` with its ids in place, and `values`, the entries of those ids. */
async function _persistReply(key, replyText, values) {
    try {
        const payloadKey = STORAGE_PREFIX + key;
        const metaKey = TS_PREFIX + key;
        const existing = await idb.get(payloadKey);
        const hasKey = existing && Object.prototype.hasOwnProperty.call(existing, payloadKey);
        const entry = hasKey ? existing[payloadKey] : undefined;
        const hasFinalPayload = entry && typeof entry.reply === "string";

        if (hasFinalPayload) {
            // Touch only: update timestamp meta, do not overwrite payload
            await idb.set({ [metaKey]: { ts: Date.now() } });
            log(`${PFX}Touched existing cached reply for ${key} (meta ts updated)`);
            return;
        }

        const payload = {
            reply: replyText,
            values: readValues(values),
            ts: Date.now(),
        };
        await idb.set({ [payloadKey]: payload, [metaKey]: { ts: Date.now() } });
        log(`${PFX}Cached reply stored under ${payloadKey}`);
    } catch (e) {
        log(`${PFX}Failed to persist reply for ${key}: ${e}`, "error");
    }
}

/**
 * Generates a cached reply for the given thread using the local Ollama
 * backend and stores the result in storage.
 *
 * This mirrors the logic previously done by the Python backend workers.
 *
 * @param {string} preSessionKey – Cache key to save the result under.
 * @param {Array<object>} threadHistory – Array of messages (most recent last).
 * @param {object} details – Additional fields: { subject, from, to, cc }
 * @param {string} [windowIdentityId] – The identity an open reply window sends from, when the reply is written for that
 *   window alone: signed as that identity and returned (`{ reply, values }`), never cached or taken from a peer,
 *   since a cached reply is one written for the message's account (#474).
 * @param {{automatic: boolean, held: boolean, ended: boolean, heldOn: string[], unreadable: Set<string>}|null} [job] – The queue job this reply is for (`sendChat`'s `job`).
 */
export async function cacheReply(uniqueMessageKey, messageHeader, details = {}, ignoreSemaphore = false, windowIdentityId = "", job = null) {

    // Device sync probe: fire non-blocking early, race with body fetch + setup.
    // Don't block on the 2s WebSocket timeout — overlap device sync latency with body I/O.
    let deviceSyncProbePromise = null;
    if (!windowIdentityId) try {
        const { probeAIEntry } = await import("./deviceSync.js");
        deviceSyncProbePromise = probeAIEntry(messageHeader.headerMessageId, "reply");
    } catch (probeErr) {
        log(`${PFX}Device sync probe init failed for ${uniqueMessageKey}: ${probeErr}`, "warn");
    }

    // Load user composition instructions
    const userCompositionPrompt = await getUserCompositionPrompt();

    // Load user knowledge base content
    let userKBContent = "";
    try {
        userKBContent = await getUserKBPrompt();
        console.log(`[Compose/edit] Loaded user KB content (${userKBContent.text.length} chars) for new conversation.`);
    } catch (e) {
        console.log(`[Compose/edit] Failed to load user KB content: ${e}`, "warn");
        userKBContent = ""; // fallback to empty if loading fails
    }

    // Signed as the identity the reply goes from: its window's, or before any window exists, the message's account's (#472)
    const userName = await getSenderName(windowIdentityId || (await getIdentityForMessage(messageHeader))?.identityId);

    // Get the body from the full message to send to the LLM
    const full = await safeGetFull(messageHeader.id, messageHeader);
    let bodyHtml = await extractBodyFromParts(full, messageHeader.id);
    const plainBody = bodyHtml || "";

    // Check if device sync resolved during body fetch + setup (natural ~50-500ms window).
    if (deviceSyncProbePromise) {
        try {
            const peerReply = await Promise.race([
                deviceSyncProbePromise,
                new Promise((r) => setTimeout(() => r(null), 500)),
            ]);
            if (peerReply) {
                log(`${PFX}Device sync cache HIT for ${uniqueMessageKey} — using peer reply (LLM skipped)`);
                // Stored as the peer stored it, with the entries the peer sent beside it.
                await _persistReply(uniqueMessageKey, peerReply.reply, peerReply.replyValues);
                return;
            }
        } catch (probeErr) {
            log(`${PFX}Device sync probe failed for ${uniqueMessageKey}: ${probeErr}`, "warn");
        }
    }

    // Format recipients for the reply we're writing (who we're sending to)
    const replyTo = details.to || "";
    const replyCc = details.cc || "";
    const recipientLines = [];
    if (replyTo) recipientLines.push(`To: ${replyTo}`);
    if (replyCc) recipientLines.push(`Cc: ${replyCc}`);
    const recipientsFormatted = recipientLines.join("\n");

    // Split original email body into message + quotes on client side
    const splitBody = splitConvertedTextForQuote(plainBody);

    // Build single consolidated message that backend will process
    // Uses the same flow as edit_reply for consistency
    const systemMsg = {
        role: "system",
        content: "system_prompt_compose",
        mode: "precache_reply",
        user_name: userName,
        user_composition_prompt: userCompositionPrompt || "",
        // Variables for email_edit_common.md
        recipients_formatted: recipientsFormatted,
        current_subject: details.subject || "",
        current_body: "", // Empty - we're generating from scratch
        user_request: "Write a reply to this email.", // Default request for precache
        user_kb_content: userKBContent,
        current_time: formatTimestampForAgent(),
        // Variables for email_edit_reply.md (original email metadata)
        // Client-side split: send message + quotes separately (no backend heuristic needed)
        message: splitBody.main,
        quotes_section: splitBody.quote,
        related_date: details.related_date || "",
        related_subject: details.related_subject || "",
        related_from: details.related_from || "",
        related_to: details.related_to || "",
        related_cc: details.related_cc || "",
    };

    // Create an isolated ID translation context so concurrent reply generations
    // don't contaminate each other's or the proactive check-in's idMap.
    let idContext;
    try {
        const { createIsolatedContext } = await import("../../chat/modules/idTranslator.js");
        idContext = createIsolatedContext();
    } catch (e) {
        log(`${PFX}Failed to create isolated idContext: ${e}`, "warn");
    }

    // Use sendChat with headless tool executor for reply generation
    // Backend will filter tools based on system_prompt_compose config
    const scopedExecutor = (toolCalls, tokenUsage, round) => executeToolsHeadless(toolCalls, tokenUsage, idContext, round);
    // A reply a privacy stop ended is not asked for again in this process.
    if (privacyRefusedJobs.has("reply", uniqueMessageKey)) {
        log(`${PFX}Reply for ${uniqueMessageKey} was stopped by the privacy filter earlier in this process; not sent again`, "debug");
        return;
    }
    const settings = await requestSettings();
    const ask = { prompt: systemMsg.content, key: uniqueMessageKey, byok: settings.byok, job };
    if (await endedUnreadable(ask)) return;
    // The job's chain, on a fresh context of its own: every tool round's output filters on it.
    const response = await sendChat([systemMsg], {
        disableTools: false,
        ignoreSemaphore,
        job,
        settings,
        onToolExecution: scopedExecutor,
        privacyScope: (engine) => PrivacyLoopScope.job(engine),
        privacyReader: STRUCTURED_JSON_READER,
    });
    if (response?.[PRIVACY_REFUSED]) privacyRefusedJobs.add("reply", uniqueMessageKey);

    // Handle error response
    if (response?.err) {
        // A privacy stop is logged only with debug logging on.
        log(`${PFX}LLM error for reply key ${uniqueMessageKey} (len=${String(response.err).length})`, response[PRIVACY_REFUSED] ? "debug" : "error");
        return;
    }

    const assistantResp = response?.assistant || "";
    if (!assistantResp) {
        log(`${PFX}LLM returned empty response for reply key ${uniqueMessageKey}`, "error");
        await noteUnreadable(ask, response);
        return;
    }

    // The stored form (`assistant_encoded`) is read: its ids in place, with the entries of those ids, which the record keeps.
    const answer = response.assistant_encoded;
    const replyBody = processReplyJson(answer.text);
    if (!replyBody) {
        // Not a reply with a body: store nothing, never the raw answer.
        log(`${PFX}LLM reply for key ${uniqueMessageKey} is not a readable reply`, "error");
        await noteUnreadable(ask, response);
        return;
    }

    // Persist final reply only.
    if (!windowIdentityId) await _persistReply(uniqueMessageKey, replyBody, answer.values);

    // Save chat log for debugging/auditing.
    try {
        await saveChatLog("tabmail_reply", uniqueMessageKey, [systemMsg], assistantResp);
    } catch (e) {
        log(`${PFX}Failed to save chat log: ${e}`, "error");
    }

    // Final confirmation
    log(`${PFX}Reply generation completed for key ${uniqueMessageKey}`);
    if (windowIdentityId) return { reply: replyBody, values: readValues(answer.values) };
}

/**
 * True when a reply window sending from `identityId` signs with the name cached replies to this message are signed
 * with, its account's (#474). Thunderbird's own Reply picks the identity the message was addressed to.
 */
export async function cachedReplyFitsIdentity(messageId, identityId) {
    if (!identityId) return true;
    const own = await getIdentityForMessage(messageId);
    if (own?.identityId === identityId) return true;
    return (await getSenderName(own?.identityId)) === (await getSenderName(identityId));
}

/** Writes a reply for one open window, signed as the identity it sends from; `{ reply, values }`, or nothing on failure. */
export async function createReplyForWindow(messageId, identityId) {
    return await sendReplyRequest(messageId, await browser.messages.get(messageId), true, identityId);
}

/**
 * A set to keep track of message IDs for which a reply request is
 * currently being prepared or sent. This prevents duplicate requests
 * from being fired if the proactive scan runs again before the previous
 * one has fully completed.
 */
const replyRequestsInFlight = new Set();

/**
 * Builds the thread history and sends a reply request to the backend.
 * This can be triggered proactively or reactively with priority.
 * @param {number} messageId - The ID of the message to start from.
 * @param {boolean} isPriority - If true, tells the backend to prioritize this job.
 * @param {{automatic: boolean, held: boolean, ended: boolean, heldOn: string[], unreadable: Set<string>}|null} [job] - See `cacheReply`.
 */
export async function createReply(messageId, isPriority = false, job = null) {
    if (replyRequestsInFlight.has(messageId)) {
        log(`- Info: Reply request for message ${messageId} is already in flight. Skipping.`);
        return;
    }

    // Use in-memory de-duplication only; avoid IDB stubs to prevent stale entries.
    log(`- Info: Starting in-memory in-flight reply generation for message ${messageId}.`);

    try {
        // Before marking in-flight, perform a stub-independent existence check in IDB.
        const preSessionKey = await getUniqueMessageKey(messageId);
        if (!preSessionKey) {
            log(`- WARN: Could not create reply key for message ${messageId}. Aborting reply creation.`);
            throw new Error(`Could not create reply key for message ${messageId}`);
        }
        const replyKey = STORAGE_PREFIX + preSessionKey;
        try {
            const existing = await idb.get(replyKey);
            const hasFinal = existing && Object.prototype.hasOwnProperty.call(existing, replyKey) && typeof existing[replyKey]?.reply === "string";
            if (hasFinal) {
                log(`[Reply] Cache HIT for message ${messageId} (${formatForLog(preSessionKey, SETTINGS.logTruncateLength)}). Skipping creation.`);
                // Touch the cache entry by updating its timestamp
                const metaKey = TS_PREFIX + preSessionKey;
                await idb.set({ [metaKey]: { ts: Date.now() } });
                return;
            }
            log(`[Reply] Cache MISS for message ${messageId} (${formatForLog(preSessionKey, SETTINGS.logTruncateLength)}) - generating via LLM...`);
        } catch (e) {
            log(`- WARN: IDB existence check failed for message ${messageId}: ${e}`);
        }

        replyRequestsInFlight.add(messageId);

        // Check cache again after adding to in-flight set (in case another call populated it)
        try {
            const existingAfterInFlight = await idb.get(replyKey);
            const hasFinalAfterInFlight = existingAfterInFlight && Object.prototype.hasOwnProperty.call(existingAfterInFlight, replyKey) && typeof existingAfterInFlight[replyKey]?.reply === "string";
            if (hasFinalAfterInFlight) {
                log(`[Reply] Cache HIT after in-flight check for message ${messageId} (${formatForLog(preSessionKey, SETTINGS.logTruncateLength)}). Skipping creation.`);
                // Touch the cache entry by updating its timestamp
                const metaKey = TS_PREFIX + preSessionKey;
                await idb.set({ [metaKey]: { ts: Date.now() } });
                return;
            }
        } catch (e) {
            log(`- WARN: IDB existence check after in-flight failed for message ${messageId}: ${e}`);
        }

        // --------------------------------------------------------------
        // New logic: just send the email id and header and base on full email content
        // --------------------------------------------------------------

        const messageHeader = await browser.messages.get(messageId);

        await sendReplyRequest(messageId, messageHeader, isPriority, "", job);

    } catch (e) {
        log(`- Error preparing reply request for message ${messageId}: ${e}`);
    } finally {
        replyRequestsInFlight.delete(messageId);
    }
}

/**
 * Sends a request to the backend to generate and cache a reply draft for a specific email.
 * @param {number} messageId - The ID of the message to generate a reply for.
 * @param {object} messageHeader - The header object of the message to reply to.
 * @param {boolean} isPriority - If true, the backend should prioritize this reply generation.
 * @param {string} [windowIdentityId] - See `cacheReply`.
 * @param {{automatic: boolean, held: boolean, ended: boolean, heldOn: string[], unreadable: Set<string>}|null} [job] - See `cacheReply`.
 *
 * This function prepares all necessary metadata and context, then triggers the backend
 * to generate a reply draft using the full message content and relevant user/account info.
 * Logs are used throughout for debugging and traceability.
 */
async function sendReplyRequest(messageId, messageHeader, isPriority = false, windowIdentityId = "", job = null) {
    const preSessionKey = await getUniqueMessageKey(messageId);
    if (!preSessionKey) {
        log(`Could not generate a unique reply key for message ${messageId}. Aborting reply request.`);
        return;
    }

    // Extract metadata from messageHeader for prompt variables
    const lastMessage = messageHeader;
    let fromAddress = "";

    // This logic is crucial for the LLM to know who it is replying "as".
    if (lastMessage.accountId) {
        try {
            const account = await browser.accounts.get(lastMessage.accountId);
            let identity;
            
            if (account) {
                // Find the default identity. The `email` property on the account
                // object corresponds to the email of the default identity.
                identity = account.identities?.find(id => id.email === account.email);
                
                // If we couldn't find a matching default, just take the first one.
                if (!identity && account.identities?.length > 0) {
                    identity = account.identities[0];
                }
            }

            if (identity) {
                // Format the address like "Display Name <email@example.com>" if a name is available.
                if (identity.name) {
                    fromAddress = `"${identity.name}" <${identity.email}>`;
                } else {
                    fromAddress = identity.email;
                }
            }
            // log(`- From address: ${fromAddress}`);
        } catch (e) {
            log(`- WARN: Could not retrieve account for message ${messageId}. Error: ${e}`);
        }
    }
    
    // Fallback for safety.
    if (!fromAddress) {
        fromAddress = (lastMessage.recipients || []).join(', ');
    }

    const realSubject = await getRealSubject(lastMessage);
    const details = {
        subject: realSubject.startsWith("Re: ") ? realSubject : `Re: ${realSubject}`,
        from: fromAddress,
        to: lastMessage.author || lastMessage.from || "",
        cc: (lastMessage.recipients || []).join(', '),
        // Original email metadata for context
        related_date: lastMessage.date ? formatTimestampForAgent(new Date(lastMessage.date)) : "",
        related_subject: realSubject || "",
        related_from: lastMessage.author || lastMessage.from || "",
        related_to: (lastMessage.recipients || []).join(', '),
        related_cc: (lastMessage.ccList || []).join(', '),
    };

    log(`Generating in-addon reply for key: ${formatForLog(preSessionKey, SETTINGS.logTruncateLength)} (Priority: ${isPriority})`);

    try {
        return await cacheReply(preSessionKey, messageHeader, details, isPriority, windowIdentityId, job);
    } catch (e) {
        log(`CRITICAL: cacheReply failed for key ${preSessionKey}: ${e}`, 'error');
    }
}