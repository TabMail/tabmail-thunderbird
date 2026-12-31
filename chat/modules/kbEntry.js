/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// kbEntry.js: an entry a chat tool adds to the knowledge base: whether its text may be saved, and whether it is already there.

import { applyKBPatch } from "../../agent/modules/patchApplier.js";
import { readValues } from "../../agent/modules/privacyFilter/encoded.js";
import { decoderFor, oneLine } from "../../agent/modules/storedText.js";
import { EMAIL_BY_NUMBER } from "./idTranslator.js";

/** The knowledge base (`text` with its `values`) with a tool's finished `entry` in it: { isNew, edit }, `edit` as `editText`
 * takes it. An entry already there, stored the same or reading exactly the same, makes no new line: its line stays as
 * it is and takes the hidden values it lacks (one that reached this computer without them), and `edit` is null when it
 * lacks none. Anything looser would take a corrected password for the old one. (The patch
 * code's own duplicate check does set letter case and quotes aside, but in the stored text, where a hidden value is its
 * id.) Null when the entry can't be added. */
export async function withEntry(entry, text, values) {
  const updated = applyKBPatch(text, `ADD\n${entry.text}`);
  if (updated === null) return null;
  const all = [...values, ...entry.values];
  const decode = await decoderFor(all);
  const read = (line) => oneLine(decode(line));
  const wanted = read(updated.split("\n").at(-1));
  const isThere = updated === text || text.split("\n").some((line) => read(line) === wanted);
  if (!isThere) return { isNew: true, edit: { save: updated, values: all } };
  const held = readValues(values);
  const lacks = readValues(entry.values).some(({ kind, id }) => text.toLowerCase().includes(id)
    && !held.some((value) => value.kind === kind && value.id === id));
  return { isNew: false, edit: lacks ? { save: text, values: all } : null };
}

/** For each kind of item link: what it points to, and what a saved text says in its place. */
const ITEMS = {
  email: ["an email", "the email's subject or the person's name, or what to look for (e.g., 'emails from Alice'),"],
  event: ["an event", "the event's title and day, or what to look for (e.g., 'meetings today'),"],
  contact: ["a contact", "the person's name"],
  template: ["a template", "the template's name"],
};

/**
 * Why a text can't be saved (a reminder, a note, a task's instruction), or null when it can: it names an item by the
 * chat's number or by its ID, as a link ("[Email](2)"), after the ID's name ("unique_id 2") or as "Email 2", which the
 * chat shows as a link too, also in "Email 2 people". The chat's numbers are its own; a saved
 * text is read later, where the same number is another item or none. The answer tells the assistant what to write
 * instead, so the user's wish can still be saved; it is fixed text. A web address may be a link's target, or hold such a name in its query.
 */
export function itemReferenceError(text) {
  const link = text.match(/\[(Email|Event|Contact|Template)\]\((?!https?:)[^)]+\)/i);
  if (link) {
    const [item, instead] = ITEMS[link[1].toLowerCase()];
    return `A saved text must not point to ${item} by its number or ID: a number belongs to this chat and can stand for something else later. Call the tool again with ${instead} instead.`;
  }
  if (/(?<![?&])\b(?:unique|message|event|contact|template|calendar|addressbook)_ids?(?:\s*[:=]\s*\S+|\s+\d)/i.test(text)) {
    return "A saved text must not include item IDs (unique_id, message_id, etc.): they can stand for something else later. Call the tool again with the email's subject, the person's name, or the event's or template's title instead.";
  }
  if (EMAIL_BY_NUMBER.test(text)) {
    return "A saved text must not name an email by its number, also not in plain words like \"Email 2\": it is shown as a link to the email with that number, which can be another one later. Call the tool again with the email's subject or the person's name, or, if you mean a count or a time, with the number in words.";
  }
  return null;
}
