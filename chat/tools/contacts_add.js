/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// contacts_add.js – add a contact to the main (default) address book

import { oneLine } from "../../agent/modules/storedText.js";
import { markSavedByAssistant } from "../../agent/modules/userContacts.js";
import { log } from "../../agent/modules/utils.js";
import { addressBookName, changedContact } from "../modules/contacts.js";
import { idLine } from "../modules/idTranslator.js";
import { askBeforeSaving, savedOrDeclined } from "../modules/saveConfirm.js";

// FSM tool: asks the user before it saves (`fsm = true`: core.js never runs it without a chat).
export const fsm = true;
export const completeExecution = savedOrDeclined;

function normalizeArgs(args = {}) {
  const a = args || {};
  const out = {};
  if (typeof a.addressbook_id === "string") out.addressbook_id = a.addressbook_id.trim();
  if (typeof a.name === "string") out.name = oneLine(a.name);
  if (typeof a.email === "string") out.email = oneLine(a.email);
  if (typeof a.second_email === "string") out.second_email = oneLine(a.second_email);
  if (typeof a.first_name === "string") out.first_name = oneLine(a.first_name);
  if (typeof a.last_name === "string") out.last_name = oneLine(a.last_name);
  if (typeof a.nickname === "string") out.nickname = oneLine(a.nickname);
  return out;
}

async function getDefaultAddressBookId() {
  try {
    const { defaultAddressBookId } = await browser.storage.local.get({ defaultAddressBookId: null });
    if (!defaultAddressBookId) {
      log("[TMDBG Tools] contacts_add: no defaultAddressBookId set in storage", "error");
      try {
        const books = await browser.addressBooks.list();
        const bookInfo = (books || []).map((b) => {
          try {
            const id = b?.id || "";
            const name = b?.name || b?.properties?.dirName || "";
            const type = b?.type || b?.addressBookType || "";
            return `${name || id}(${type || ""})#${id}`;
          } catch (_) {
            return "<unknown>";
          }
        });
        log(`[TMDBG Tools] contacts_add: available address books: ${bookInfo.join(", ")}`);
      } catch (e) {
        log(`[TMDBG Tools] contacts_add: failed to list address books: ${e}`, "warn");
      }
      return null;
    }
    return defaultAddressBookId;
  } catch (e) {
    log(`[TMDBG Tools] contacts_add: failed to read defaultAddressBookId: ${e}`, "error");
    return null;
  }
}

export async function run(args = {}, options = {}) {
  try {
    const norm = normalizeArgs(args);
    
    // Use provided addressbook_id or fall back to default
    let parentId = norm.addressbook_id;
    if (!parentId) {
      parentId = await getDefaultAddressBookId();
      if (!parentId) {
        return {
          error: "No addressbook_id provided and no default address book configured. Please set a default address book in TabMail Settings.",
        };
      }
    }

    if (!norm.name && !norm.email && !norm.first_name && !norm.last_name) {
      log("[TMDBG Tools] contacts_add: missing required name/email fields", "error");
      return { error: "Provide at least a name or an email to add a contact." };
    }

    const { first_name = "", last_name = "", nickname, email, second_email } = norm;
    const contact = await changedContact("", {
      name: norm.name || `${first_name} ${last_name}`.trim(), first_name, last_name, nickname, email, other_emails: second_email ? [second_email] : undefined,
    });
    if (contact.error) return contact;
    const lines = Object.entries({ ...contact.after, "Address book": await addressBookName(parentId) }).map(([label, value]) => ({ label, value }));
    let shown;
    return askBeforeSaving("contacts_add", options, {
      title: "I'm ready to save this contact:",
      lines: lines.filter(({ value }) => value),
      question: "Should I go ahead and save it?",
      done: "Contact saved.",
      failed: () => shown,
    }, async () => {
      const saved = await save(parentId, contact.vCard, norm);
      shown = saved.shown;
      return saved.answer;
    });
  } catch (e) {
    log(`[TMDBG Tools] contacts_add failed: ${e}`, "error");
    return { error: "The contact could not be saved." };
  }
}

/** Saves the contact: the `answer` for the assistant, which names the address book by its ID, and, when it failed, what is `shown` to the user. */
async function save(parentId, vCard, norm) {
  try {
    log(
      `[TMDBG Tools] contacts_add: creating contact in addressbookId='${parentId}' with fields ${Object.keys(norm).filter((k) => norm[k]).join(",")}`
    );
    const id = await browser.addressBooks.contacts.create(parentId, vCard);
    await markSavedByAssistant(id);
    log(`[TMDBG Tools] contacts_add: created contact id='${id}'`);
    return { answer: `Contact created in address book.` };
  } catch (e) {
    log(`[TMDBG Tools] contacts_add failed: ${e}`, "error");
    return { answer: { error: `The contact could not be saved.\n${idLine("addressbook_id", parentId)}` }, shown: String(e || "unknown error in contacts_add") };
  }
}


