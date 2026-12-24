/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// contacts_add.js – add a contact to the main (default) address book

import { oneLine } from "../../agent/modules/storedText.js";
import { log } from "../../agent/modules/utils.js";
import { addressBookName } from "../modules/contacts.js";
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

function buildVCardFromFields(fields) {
  const fn = (fields.name || `${fields.first_name || ""} ${fields.last_name || ""}`.trim()).trim();
  const nLast = (fields.last_name || "").trim();
  const nFirst = (fields.first_name || "").trim();
  const nickname = (fields.nickname || "").trim();
  const primary = (fields.email || "").trim();
  const second = (fields.second_email || "").trim();
  const lines = [
    "BEGIN:VCARD",
    "VERSION:3.0",
    `FN:${fn}`,
    `N:${nLast};${nFirst};;;`,
  ];
  if (nickname) lines.push(`NICKNAME:${nickname}`);
  if (primary) lines.push(`EMAIL;TYPE=PREF:${primary}`);
  if (second) lines.push(`EMAIL:${second}`);
  lines.push("END:VCARD");
  return lines.join("\n");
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

    const vCard = buildVCardFromFields(norm);
    const name = norm.name || `${norm.first_name || ""} ${norm.last_name || ""}`.trim();
    const lines = [
      { label: "Name", value: name },
      { label: "First name", value: norm.first_name },
      { label: "Last name", value: norm.last_name },
      { label: "Nickname", value: norm.nickname },
      { label: "Email", value: norm.email },
      { label: "Second email", value: norm.second_email },
      { label: "Address book", value: await addressBookName(parentId) },
    ];
    return askBeforeSaving("contacts_add", options, {
      title: "I'm ready to save this contact:",
      lines: lines.filter(({ value }) => value),
      question: "Should I go ahead and save it?",
      done: "Contact saved.",
    }, () => save(parentId, vCard, norm));
  } catch (e) {
    log(`[TMDBG Tools] contacts_add failed: ${e}`, "error");
    return { error: String(e || "unknown error in contacts_add") };
  }
}

async function save(parentId, vCard, norm) {
  try {
    log(
      `[TMDBG Tools] contacts_add: creating contact in addressbookId='${parentId}' with fields ${Object.keys(norm).filter((k) => norm[k]).join(",")}`
    );
    const id = await browser.addressBooks.contacts.create(parentId, vCard);
    log(`[TMDBG Tools] contacts_add: created contact id='${id}'`);
    return `Contact created in address book.`;
  } catch (e) {
    log(`[TMDBG Tools] contacts_add failed: ${e}`, "error");
    return { error: String(e || "unknown error in contacts_add") };
  }
}


