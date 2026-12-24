/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// contacts_edit.js – edit a contact in the main (default) address book

import { oneLine } from "../../agent/modules/storedText.js";
import { log } from "../../agent/modules/utils.js";
import { parseVCardBasic, vCardLines } from "../modules/contacts.js";
import { askBeforeSaving, CHANGED_MEANWHILE, savedOrDeclined } from "../modules/saveConfirm.js";

// FSM tool: asks the user before it saves (`fsm = true`: core.js never runs it without a chat).
export const fsm = true;
export const completeExecution = savedOrDeclined;

const EMPTY_VCARD = "BEGIN:VCARD\nVERSION:3.0\nEND:VCARD";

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
    const c = await browser.addressBooks.contacts.get(contactId);
    const parentId = c?.parentId || c?.parentid || c?.parent_id || null;
    if (parentId !== defaultParentId) {
      log(`[TMDBG Tools] contacts_edit: contact '${contactId}' not in default book. parentId='${parentId}' default='${defaultParentId}'`, "error");
      return { ok: false, error: "Contact is not in the default address book." };
    }
    return { ok: true, contact: c };
  } catch (e) {
    log(`[TMDBG Tools] contacts_edit: failed to load contact '${contactId}': ${e}`, "error");
    return { ok: false, error: String(e) };
  }
}

/** The line of `email` in a contact with `lines`. An address it holds already keeps its line; where it now comes first, or no
 * longer does, only that is written anew and the rest (work, home, a label) stays. */
function emailLine(lines, email, first) {
  const held = lines.find(({ name, value }) => name === "EMAIL" && value.toLowerCase() === email.toLowerCase());
  if (held?.value === email && /\bPREF\b/i.test(held.params) === first) return held.raw;
  const kept = (held?.params || "").split(";").filter(Boolean).flatMap((param) => {
    if (/^PREF(=|$)/i.test(param)) return [];
    if (!/^TYPE=/i.test(param)) return [param];
    const types = param.slice("TYPE=".length).replaceAll('"', "").split(",").filter((type) => !/^PREF$/i.test(type.trim()));
    return types.length > 0 ? [`TYPE=${types.join(",")}`] : [];
  });
  return `${held?.group || ""}${["EMAIL", ...kept, ...(first ? ["TYPE=PREF"] : [])].join(";")}:${email}`;
}

/** The contact's vCard with `fields` changed, and each change as { label, before, after }. Only the lines of what changes
 * are rewritten: everything else the contact holds stays, also what a card can't show. */
function updateVCard(vCard, fields, currentProps = {}) {
  try {
    const lines = vCardLines(vCard);

    // Parse current values to support preservation behaviour
    const parsed = parseVCardBasic(vCard || "");
    const currentFirst = (currentProps.FirstName || parsed.firstName || "").trim();
    const currentLast = (currentProps.LastName || parsed.lastName || "").trim();
    const currentFN = (parsed.fn || `${currentFirst} ${currentLast}`.trim()).trim();
    const currentNick = (currentProps.NickName || parsed.nickName || "").trim();
    const currentPrimary = (currentProps.PrimaryEmail || parsed.preferredEmail || "").trim();
    const currentOthersRaw = [currentProps.SecondEmail, ...parsed.emails].filter(Boolean);
    const currentOthers = Array.from(new Set(currentOthersRaw.filter((e) => String(e).trim() && String(e).trim().toLowerCase() !== currentPrimary.toLowerCase())));

    // Helper to merge provided scalar field with current, removing only on explicit empty string
    const mergeField = (currentVal, providedVal) => {
      if (typeof providedVal === "undefined") return currentVal;
      if (typeof providedVal === "string" && providedVal === "") return ""; // explicit removal
      return String(providedVal);
    };

    const nextFN = mergeField(currentFN, fields.name);
    const nextFirst = mergeField(currentFirst, fields.first_name);
    const nextLast = mergeField(currentLast, fields.last_name);
    const nextNick = mergeField(currentNick, fields.nickname);
    const nextPrimary = mergeField(currentPrimary, fields.email).trim();

    let nextOthers = currentOthers.slice();
    if (Array.isArray(fields.other_emails)) {
      nextOthers = fields.other_emails.map((e) => String(e || "").trim()).filter(Boolean);
    }
    // Deduplicate and ensure primary is not duplicated among others
    const dedup = new Set();
    const finalOthers = [];
    for (const e of nextOthers) {
      const low = e.toLowerCase();
      if (low && low !== nextPrimary.toLowerCase() && !dedup.has(low)) {
        dedup.add(low);
        finalOthers.push(e);
      }
    }

    const otherEmails = { before: currentOthers.join(", "), after: finalOthers.join(", ") };
    const changes = [
      { label: "Name", before: currentFN, after: nextFN },
      { label: "First name", before: currentFirst, after: nextFirst },
      { label: "Last name", before: currentLast, after: nextLast },
      { label: "Nickname", before: currentNick, after: nextNick },
      { label: "Email", before: currentPrimary, after: nextPrimary },
      { label: "Other emails", ...otherEmails },
    ].filter(({ before, after }) => before !== after);

    // Each changed field: its lines go, and these come in their place.
    const rewritten = {};
    if (nextFN !== currentFN) rewritten.FN = nextFN ? [`FN:${nextFN}`] : [];
    if (nextFirst !== currentFirst || nextLast !== currentLast) {
      rewritten.N = [`N:${[nextLast, nextFirst, ...parsed.restOfName, "", "", ""].slice(0, 5).join(";")}`];
    }
    if (nextNick !== currentNick) rewritten.NICKNAME = nextNick ? [`NICKNAME:${nextNick}`] : [];
    if (nextPrimary !== currentPrimary || otherEmails.before !== otherEmails.after) {
      rewritten.EMAIL = [...(nextPrimary ? [nextPrimary] : []), ...finalOthers].map((email) => emailLine(lines, email, email === nextPrimary));
    }
    const changed = Object.keys(rewritten);
    const body = lines.filter(({ name }) => name !== "BEGIN" && name !== "END" && !changed.includes(name)).map(({ raw }) => raw);
    if (!lines.some(({ name }) => name === "VERSION")) body.unshift("VERSION:3.0");
    const updated = ["BEGIN:VCARD", ...body, ...changed.flatMap((field) => rewritten[field]), "END:VCARD"];
    return { name: currentFN || currentPrimary, changes, vCard: updated.join("\n") };
  } catch (e) {
    log(`[TMDBG Tools] contacts_edit: updateVCard failed: ${e}`, "error");
    throw e;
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

    const currentVCard = check.contact?.vCard || check.contact?.vcard || EMPTY_VCARD;
    const updated = updateVCard(currentVCard, norm, check.contact?.properties || {});
    if (updated.changes.length === 0) return `No change (the contact already reads like that).`;
    return askBeforeSaving("contacts_edit", options, {
      title: "I'm ready to change this contact:",
      lines: [
        { label: "Contact", value: updated.name },
        ...updated.changes.flatMap(({ label, before, after }) => [
          { label: `${label}, now`, value: before || "(none)" },
          { label: `${label}, new`, value: after || "(none)" },
        ]),
      ],
      question: "Should I go ahead and change it?",
      done: "Contact changed.",
    }, () => save(targetId, parentId, currentVCard, updated.vCard));
  } catch (e) {
    log(`[TMDBG Tools] contacts_edit failed: ${e}`, "error");
    return { error: String(e || "unknown error in contacts_edit") };
  }
}

async function save(targetId, parentId, shownVCard, updatedVCard) {
  try {
    // The change was made from the contact the card showed.
    const check = await ensureContactInDefaultBook(targetId, parentId);
    if (!check.ok) return { error: check.error || "Contact not in the specified address book." };
    if ((check.contact?.vCard || check.contact?.vcard || EMPTY_VCARD) !== shownVCard) return { error: CHANGED_MEANWHILE };

    log(`[TMDBG Tools] contacts_edit: updating contact '${targetId}' in address book '${parentId}' (vCard length=${updatedVCard?.length || 0})`);
    // Thunderbird WebExtension API expects a string vCard as the second arg
    await browser.addressBooks.contacts.update(targetId, String(updatedVCard || ""));
    log(`[TMDBG Tools] contacts_edit: updated contact '${targetId}'`);
    return `Contact updated.`;
  } catch (e) {
    log(`[TMDBG Tools] contacts_edit failed: ${e}`, "error");
    return { error: String(e || "unknown error in contacts_edit") };
  }
}


