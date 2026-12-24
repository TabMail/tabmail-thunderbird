/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// ownWords.js: what the user wrote in the chat that can still lead to a draft: every message since the turn that last opened
// one. A draft names the recipients these words do not ask for (compose/modules/draftRecipients.js).

import { userContactAddresses } from "../../agent/modules/userContacts.js";
import { ctx } from "./context.js";
import { toRealId } from "./idTranslator.js";

let written = [];
let draftOpened = false;

/** The user sent a message. The first one after a draft starts over, but an answer to a card belongs to its request. */
function sent(own) {
  if (draftOpened && !ctx.awaitingPid) {
    written = [];
    draftOpened = false;
  }
  written.push(...own);
}

export const userWrote = (text) => sent([text]);

/** A suggestion taken with Tab is a message, but not the user's writing. */
export const suggestionTaken = () => sent([]);

/** The words for a draft that opens now, each contact picked with @ as its addresses. A picked email names nobody. The
 * same turn can open another draft, which has them too. */
export function ownWordsForDraft() {
  draftOpened = true;
  return Promise.all(written.map(async (text) => {
    const picked = [...text.matchAll(/\[Contact\]\(\d+:(\d+)\)/g)].map(([, id]) => toRealId(Number(id)));
    return [text, ...(await Promise.all(picked.map(userContactAddresses))).flat()].join("\n");
  }));
}
