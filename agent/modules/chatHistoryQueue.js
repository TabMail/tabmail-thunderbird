/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * The old session-based chat history queue. Nothing writes it any more; the
 * one-time memory migration (fts/memoryIndexer.js) still reads what an old
 * version stored.
 */

import { log } from "./utils.js";

const STORAGE_KEY = "chat_history_queue";

/**
 * Sanitize text to ensure valid UTF-8 for JSON serialization.
 * Removes null bytes, control characters, and other problematic chars.
 * @param {string} text - Input text
 * @returns {string} - Sanitized text
 */
function sanitizeForJson(text) {
    if (!text || typeof text !== 'string') return '';
    // Remove null bytes and control characters (except newline, tab, carriage return)
    // eslint-disable-next-line no-control-regex
    return text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
}

/**
 * Load the chat history queue from storage
 * Also sanitizes message content to fix any previously corrupted data
 */
export async function loadChatHistoryQueue() {
    try {
        const result = await browser.storage.local.get(STORAGE_KEY);
        const queue = result[STORAGE_KEY];
        if (Array.isArray(queue)) {
            // Sanitize all message content on load to fix any corrupted data
            for (const session of queue) {
                if (Array.isArray(session.messages)) {
                    for (const msg of session.messages) {
                        if (msg.content && typeof msg.content === 'string') {
                            msg.content = sanitizeForJson(msg.content);
                        }
                    }
                }
            }
            log(`[ChatHistoryQueue] Loaded ${queue.length} sessions from storage`);
            return queue;
        }
    } catch (e) {
        log(`[ChatHistoryQueue] Failed to load queue: ${e}`, "warn");
    }
    return [];
}
