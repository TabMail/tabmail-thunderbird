/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// contacts_edit.js – edit a contact in the main (default) address book

import { oneLine } from "../../agent/modules/storedText.js";
import { markSavedByAssistant } from "../../agent/modules/userContacts.js";
import { log } from "../../agent/modules/utils.js";
import { changedContact } from "../modules/contacts.js";
import { idLine } from "../modules/idTranslator.js";
import { askBeforeSaving, CHANGED_MEANWHILE, savedOrDeclined } from "../modules/saveConfirm.js";

// FSM tool: asks the user before it saves (`fsm = true`: core.js never runs it without a chat).
export const fsm = true;
export const completeExecution = savedOrDeclined;

function normalizeArgs(args = {}) {
  const a = args || {};
  const out = {};
  if (typeof a.contact_id === "string") out.contact_id = a.contact_id.trim();
  if (typeof a.addressbook_id === "string") out.addressbook_id = a.addressbook_id.trim();
  if (typeof a.name === "string") out.name = oneLine(a.name);
  if (typeof a.email === "string") out.email = oneLine(a.email);
  if (Array.isArray(a.other_emails)) {
    out.other_emails = a.other_emails.filter(Boolean).map((s) => oneLine(String(s))).filter(Boolean);
  }
  if (typeof a.first_name === "string") out.first_name = oneLine(a.first_name);
  if (typeof a.last_name === "string") out.last_name = oneLine(a.last_name);
  if (typeof a.nickname === "string") out.nickname = oneLine(a.nickname);
  return out;
}

const vCardOf = (contact) => contact?.vCard || contact?.vcard || "";

async function getDefaultAddressBookId() {
  try {
    const { defaultAddressBookId } = await browser.storage.local.get({ defaultAddressBookId: null });
    if (!defaultAddressBookId) {
      log("[TMDBG Tools] contacts_edit: no defaultAddressBookId set in storage", "error");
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
        log(`[TMDBG Tools] contacts_edit: available address books: ${bookInfo.join(", ")}`);
      } catch (e) {
        log(`[TMDBG Tools] contacts_edit: failed to list address books: ${e}`, "warn");
      }
      return null;
    }
    return defaultAddressBookId;
  } catch (e) {
    log(`[TMDBG Tools] contacts_edit: failed to read defaultAddressBookId: ${e}`, "error");
    return null;
  }
}

async function ensureContactInDefaultBook(contactId, defaultParentId) {
  try {
    // Not contacts.get: for a contact created since Thunderbird started, Thunderbird 140 answers it with the text before
    // the last change, and the next change would undo that one. The list is always current, and it loads the book, which is
    // what makes contacts.get in save() current too: without this read, that one is not safe.
    const c = (await browser.addressBooks.contacts.list(defaultParentId)).find(({ id }) => id === contactId);
    if (!c) {
      log(`[TMDBG Tools] contacts_edit: contact '${contactId}' not in book '${defaultParentId}'`, "error");
      return { ok: false, error: "Contact is not in the default address book." };
    }
    return { ok: true, contact: c };
  } catch (e) {
    log(`[TMDBG Tools] contacts_edit: failed to load contact '${contactId}': ${e}`, "error");
    return { ok: false, error: `The address book could not be read.\n${idLine("addressbook_id", defaultParentId)}` };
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
        return { error: "No addressbook_id provided and no default address book configured. Please set it in TabMail Settings." };
      }
    }
    
    const targetId = norm.contact_id || null;
    if (!targetId) {
      log("[TMDBG Tools] contacts_edit: missing contact_id (email lookup disabled by design)", "error");
      return { error: "Provide contact_id to edit." };
    }
    
    const check = await ensureContactInDefaultBook(targetId, parentId);
    if (!check.ok) return { error: check.error || "Contact not in the specified address book." };

    const vCard = vCardOf(check.contact);
    const changed = await changedContact(vCard, norm);
    if (changed.error) return changed;
    const { before, after } = changed;
    const labels = Object.keys(after).filter((label) => before[label] !== after[label]);
    if (labels.length === 0) return `No change (the contact already reads like that).`;
    let shown;
    return askBeforeSaving("contacts_edit", options, {
      title: "I'm ready to change this contact:",
      lines: [
        { label: "Contact", value: before.Name || before.Email },
        ...labels.flatMap((label) => [
          { label: `${label}, now`, value: before[label] || "(none)" },
          { label: `${label}, new`, value: after[label] || "(none)" },
        ]),
      ],
      question: "Should I go ahead and change it?",
      done: "Contact changed.",
      failed: () => shown,
    }, async () => {
      const saved = await save(targetId, parentId, vCard, changed.vCard);
      shown = saved.shown;
      return saved.answer;
    });
  } catch (e) {
    log(`[TMDBG Tools] contacts_edit failed: ${e}`, "error");
    return { error: "The contact could not be changed." };
  }
}

/** Saves the change: the `answer` for the assistant, which names the contact by its ID, and, when it failed, what is `shown` to the user. */
async function save(targetId, parentId, shownVCard, updatedVCard) {
  let could = "found";
  try {
    // The change was made from the contact the card showed. contacts.get is current here only because run() has listed the
    // book (ensureContactInDefaultBook); a second list would freeze Thunderbird 140 once more with a large book.
    const contact = await browser.addressBooks.contacts.get(targetId);
    if (contact.parentId !== parentId || vCardOf(contact) !== shownVCard) return { answer: { error: CHANGED_MEANWHILE }, shown: CHANGED_MEANWHILE };
    could = "changed";

    log(`[TMDBG Tools] contacts_edit: updating contact '${targetId}' in address book '${parentId}' (vCard length=${updatedVCard.length})`);
    // Thunderbird WebExtension API expects a string vCard as the second arg
    await browser.addressBooks.contacts.update(targetId, updatedVCard);
    await markSavedByAssistant(targetId);
    log(`[TMDBG Tools] contacts_edit: updated contact '${targetId}'`);
    return { answer: `Contact updated.` };
  } catch (e) {
    log(`[TMDBG Tools] contacts_edit failed: ${e}`, "error");
    return { answer: { error: `The contact could not be ${could}.\n${idLine("contact_id", targetId)}` }, shown: String(e || "unknown error in contacts_edit") };
  }
}


