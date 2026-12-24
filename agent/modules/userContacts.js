/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// userContacts.js: the contacts whose names the user's words may mean (addedRecipients.js): those of the address books
// the user fills. Left out are Thunderbird's "Collected Addresses", which it fills with everyone the user writes to, and
// books on a server that answer only a search. Read for one question, never kept.

import { log } from "./utils.js";

/** The setting that holds the id of "Collected Addresses", whatever its name in the user's language. */
const COLLECTED_ID_SETTING = "ldap_2.servers.history.uid";
/** In storage.session: the ids of the contacts the assistant saved since Thunderbird started. */
const SAVED_BY_ASSISTANT = "contactsSavedByAssistant";

const savedByAssistant = async () => (await browser.storage.session.get(SAVED_BY_ASSISTANT))[SAVED_BY_ASSISTANT] ?? [];

/** A contact the assistant saved or changed is not the user's word for who a name means. */
export async function markSavedByAssistant(contactId) {
  await browser.storage.session.set({ [SAVED_BY_ASSISTANT]: [...new Set([...(await savedByAssistant()), contactId])] });
}

/** The addresses of the contact the user picked by `contactId`; none for one the assistant saved. */
export async function userContactAddresses(contactId) {
  try {
    if ((await savedByAssistant()).includes(contactId)) return [];
    return (await browser.tmContact.read((await browser.addressBooks.contacts.get(contactId)).vCard)).emails;
  } catch (e) {
    log(`[UserContacts] a picked contact could not be read: ${e?.name}`, "error");
    return [];
  }
}

/** Each contact as { given, family, emails, savedByAssistant }. None when a book cannot be read: then no name asks for
 * anyone, and the draft names the recipient. */
export async function userContacts() {
  try {
    const saved = await savedByAssistant();
    const books = await browser.addressBooks.list();
    const collected = await browser.tmPrefs.getStringSafe(COLLECTED_ID_SETTING, "");
    const own = books.filter(({ id, remote }) => !remote && id !== collected);
    const contacts = (await Promise.all(own.map(({ id }) => browser.addressBooks.contacts.list(id)))).flat();
    return await Promise.all(contacts.map(async ({ id, vCard }) => {
      const { first_name, last_name, emails } = await browser.tmContact.read(vCard);
      return { given: first_name, family: last_name, emails, savedByAssistant: saved.includes(id) };
    }));
  } catch (e) {
    log(`[UserContacts] the address books could not be read: ${e?.name}`, "error");
    return [];
  }
}
