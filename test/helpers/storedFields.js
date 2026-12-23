/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// storedFields.js - stored AI text (the knowledge base, the action rules) as the code under test gets and sends it.

import { EncodedText } from '../../agent/modules/privacyFilter/encoded.js';

/** A refine's answer as the send step gives it: the refined text and its stored form (an unflagged answer's has no
 * entries). */
export const kbAnswer = (text) => ({ refined_kb: text, refined_kb_encoded: { text, values: [] } });

/** A text or JSON answer as the send step gives it: the answer and its stored form (an unflagged answer's has no
 * entries). */
export const textAnswer = (text) => ({ assistant: text, assistant_encoded: { text, values: [] } });

/** A request field as its text: stored text (the knowledge base, an answer in the chat history) goes as an encoded
 * text, whose `text` is what the filter reads. */
export const plain = (field) => (typeof field === 'string' ? field : field.text);

/** A field as its getter (`getUserKBPrompt`, `getUserActionPrompt`) returns it: an encoded text. */
export const encoded = (text, values = []) => new EncodedText(text, values);

/** storedText.js in a realm test whose texts hold no ids: a request field is a { text, values } stand-in, a stored
 * text reads as it is, and a tool's argument is stored as the call gave it (kbToolsStoredText.test.js covers the one line of an entry). */
export const storedTextStub = () => ({
  encodedText: (text, values) => ({ text: typeof text === 'string' ? text : '', values: values ?? [] }),
  decodedText: async (text) => text,
  decodedLines: async (lines) => lines,
  decoderFor: async () => (text) => text,
  storedPiece: (recorder, text) => text,
  storedArgument: (options, name, restored) => ({ text: restored, values: [] }),
  oneLine: (text) => text.trim(),
  entryLine: async (text, values) => ({ text, values }),
  encodedTyped: async (line) => ({ text: line, values: [] }),
});
