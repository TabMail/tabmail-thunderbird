/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// addedRecipients.js: the recipients the assistant put in a draft that the user's own words do not ask for. The draft
// names them ("Added to Cc: records@example.net"); it never removes one and never blocks Send. In memory only: nothing
// here is stored or leaves the add-on. The rule is the iPhone app's (its ADR-IOS-130), and both apps run the cases of
// `added-recipients-cases.json`.
//
// Recipients are { to, cc, bcc }, each a list of addresses (an entry that names no address, as it stands). A contact is
// { given, family, emails, savedByAssistant }.

import { SETTINGS } from "./config.js";

export const RECIPIENT_FIELDS = ["to", "cc", "bcc"];

const FIELD_NAMES = { to: "To", cc: "Cc", bcc: "Bcc" };

/** Who `now` holds that `before` did not and that `words` do not ask for, field by field, so someone moved from Bcc to
 * Cc is added to Cc: { named, shownInFull }. `before` null: a new email or a forward, which starts from nobody;
 * its one recipient, in To, is `shownInFull` instead of named. `contacts` is read only when an address is not in the
 * words themselves; with no contacts (a failed read) no name asks for anyone. */
export async function findAddedRecipients(now, before, words, contacts) {
  const added = RECIPIENT_FIELDS.flatMap((field) => {
    const held = new Set((before?.[field] ?? []).map((address) => address.toLowerCase()));
    return (now[field] ?? []).filter((address) => !held.has(address.toLowerCase())).map((address) => ({ field, address }));
  });
  let unasked = added.filter(({ address }) => !words.some((text) => holdsAddress(text, address)));
  if (unasked.length === 0) return { named: [], shownInFull: null };
  const book = await contacts();
  unasked = unasked.filter(({ address }) => !asksByName(words, address, book));
  if (before === null && added.length === 1 && added[0].field === "to") {
    return { named: [], shownInFull: unasked[0]?.address ?? null };
  }
  return { named: unasked, shownInFull: null };
}

/** The `entries` still in their field: one the user removed, or moved, is no longer named. */
export function stillHeld(entries, now) {
  return entries.filter(({ field, address }) => (now[field] ?? []).some((held) => held.toLowerCase() === address.toLowerCase()));
}

const WORD = /[\p{L}\p{N}\p{M}]/u;
/** What a local part may hold besides letters and digits (RFC 5322 atext, the dot, and the at sign), but for the
 * apostrophe, so an address in quotes still counts. */
const LOCAL_PART_MARKS = new Set(".!#$%&*+-/=?^_`{|}~@");

/** Whether `text` holds `address` whole: not as the end of a longer local part or the start of a longer domain. */
function holdsAddress(text, address) {
  const said = [...text.toLowerCase()];
  const wanted = [...address.toLowerCase()];
  if (wanted.length === 0) return false;
  for (let start = 0; start + wanted.length <= said.length; start += 1) {
    if (!wanted.every((character, index) => said[start + index] === character)) continue;
    const previous = said[start - 1];
    if (previous !== undefined && (WORD.test(previous) || LOCAL_PART_MARKS.has(previous))) continue;
    // One dot and then more of a name is a longer domain; a dot and a space ends a sentence.
    let end = start + wanted.length;
    while (said[end] === ".") end += 1;
    const next = said[end];
    if (next === undefined || !(WORD.test(next) || next === "-" || next === "@")) return true;
  }
  return false;
}

/** Whether the words hold the first or last name of a contact with `address`, as whole words, and only one contact fits
 * that name. An address in the words asks for itself, not for a name in it. */
function asksByName(words, address, contacts) {
  const said = words.map((text) => nameWords(text.split(/\s+/u).filter((part) => !part.includes("@")).join(" ")));
  const names = (contact) => [contact.given, contact.family].map((name) => nameWords(name ?? "")).filter((name) => name.length > 0);
  const same = (a, b) => a.length === b.length && a.every((word, index) => word === b[index]);
  const isRun = (name, text) => text.some((_, start) => same(name, text.slice(start, start + name.length)));
  return contacts.some((contact) =>
    !contact.savedByAssistant &&
    contact.emails.some((email) => email.toLowerCase() === address.toLowerCase()) &&
    names(contact).some((name) =>
      said.some((text) => isRun(name, text)) &&
      contacts.filter((other) => names(other).some((theirs) => same(theirs, name))).length === 1));
}

/** A text's words for comparing names: accents and letter case dropped, split at everything that is neither a letter nor
 * a digit, so "Kim's" holds "Kim". The accents are the marks Latin, Greek and Cyrillic letters share; another script's
 * marks are part of its words, such as a Hindi vowel sign. */
function nameWords(text) {
  return text.normalize("NFKD").replace(/[\u0300-\u036F]/gu, "").toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
}

/** The line of one field: "Added to Cc: a@example.com, b@example.com, c@example.com and 2 more". */
export function addedLine(field, addresses, showsAll = false) {
  const shown = (showsAll ? addresses : addresses.slice(0, SETTINGS.addedRecipients.addressesShown)).map(shownAddress);
  const more = addresses.length - shown.length;
  return `Added to ${FIELD_NAMES[field]}: ${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

/** An address as the draft shows it: without control, direction and other invisible characters. */
function shownAddress(address) {
  return address.replace(INVISIBLE, "").trim();
}

/** Whether Thunderbird's To shows whose address `mailbox` ({ name, email }) is. It writes "Name <address>" and lets a
 * long one run out of the window, address last; and a name can look like an address, or turn the text around. */
export function showsItsAddress({ name, email }) {
  const text = name ? `${name} <${email}>` : email;
  return !name.includes("@") && text.replace(INVISIBLE, "") === text && text.length <= SETTINGS.addedRecipients.fullyShownCharacters;
}
