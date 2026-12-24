/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// draftRecipients.js: which recipients each open draft names as added by the assistant (addedRecipients.js), and the
// user's own words for that draft. Kept in storage.session: in memory only, and still there after the background slept.
// The draft's window shows the lines below the text (the tmComposeRecipients experiment).

import { addedLine, findAddedRecipients, RECIPIENT_FIELDS, showsItsAddress, stillHeld } from "../../agent/modules/addedRecipients.js";
import { userContacts } from "../../agent/modules/userContacts.js";
import { log } from "../../agent/modules/utils.js";

const keyOf = (tabId) => `draftRecipients:${tabId}`;

// One change at a time: each reads what is kept, may wait, and writes it back.
let turn = Promise.resolve();
function inTurn(work) {
  turn = turn.then(work).catch((e) => log(`[DraftRecipients] failed: ${e?.name}`, "error"));
  return turn;
}

async function load(tabId) {
  const key = keyOf(tabId);
  return (await browser.storage.session.get(key))[key] ?? { words: [], named: [] };
}

const save = (tabId, draft) => browser.storage.session.set({ [keyOf(tabId)]: draft });

const addressesOf = (recipients) =>
  Object.fromEntries(RECIPIENT_FIELDS.map((field) => [field, recipients[field].map(({ name, email }) => email || name)]));

function linesOf(named) {
  return RECIPIENT_FIELDS.flatMap((field) => {
    const addresses = named.filter((entry) => entry.field === field).map(({ address }) => address);
    return addresses.length > 0 ? [{ line: addedLine(field, addresses), all: addedLine(field, addresses, true) }] : [];
  });
}

/** Shown before it is kept: what is kept has been shown, so that Close takes no line the user could not see. */
async function name(tabId, draft, named) {
  await browser.tmComposeRecipients.showLines(tabId, linesOf(named));
  await save(tabId, { ...draft, named });
}

/** The user's own words about this draft: an edit's instructions, and the chat messages that led to it. */
export const addWords = (tabId, words) => inTurn(async () => {
  const draft = await load(tabId);
  await save(tabId, { ...draft, words: [...draft.words, ...words] });
});

/** Names the recipients the draft has now, did not have `before` (as `tmComposeRecipients.read` gives them; null for
 * a new email or a forward), and the user's words do not ask for. Those named earlier stay. */
export const nameAdded = (tabId, before) => inTurn(async () => {
  const draft = await load(tabId);
  await browser.tmComposeRecipients.watch(tabId);
  const recipients = await browser.tmComposeRecipients.read(tabId);
  const now = addressesOf(recipients);
  const { named, shownInFull } = await findAddedRecipients(now, before && addressesOf(before), draft.words, userContacts);
  if (shownInFull !== null && !showsItsAddress(recipients.to[0])) named.push({ field: "to", address: shownInFull });
  await name(tabId, draft, [...stillHeld(draft.named, now), ...named]);
});

/** One the user took out of the draft, or moved to another field, is no longer named. */
export const recipientsChanged = (tabId) => inTurn(async () => {
  const draft = await load(tabId);
  if (draft.named.length === 0) return;
  const named = stillHeld(draft.named, addressesOf(await browser.tmComposeRecipients.read(tabId)));
  if (named.length < draft.named.length) await name(tabId, draft, named);
});

/** The user closed the lines. Only what they showed goes: a change that is waiting for its turn, or has it, can add more. */
export function close(tabId) {
  const shown = load(tabId);
  return inTurn(async () => {
    const closed = (await shown).named;
    const draft = await load(tabId);
    await name(tabId, draft, draft.named.filter((entry) => !closed.some(({ field, address }) => field === entry.field && address === entry.address)));
  });
}

export const forget = (tabId) => inTurn(() => browser.storage.session.remove(keyOf(tabId)));
