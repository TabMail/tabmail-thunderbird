/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// kbRefineAnswer.js - for a test standing in for `sendChat` on a knowledge-base refine.

/** A refine's answer as the send step gives it: the refined text and its stored form (an unflagged answer's has no
 * entries). */
export const kbAnswer = (text) => ({ refined_kb: text, refined_kb_encoded: { text, values: [] } });

/** A request field as its text: stored text (the knowledge base, an answer in the chat history) goes as an encoded
 * text, whose `text` is what the filter reads. */
export const plain = (field) => (typeof field === 'string' ? field : field.text);
