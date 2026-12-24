/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// contacts_search.js – search Thunderbird address books for contacts by name or email
// Thunderbird 140, MV3

import { log } from "../../agent/modules/utils.js";
import { CHAT_SETTINGS } from "../modules/chatConfig.js";
import { findContactsRawRows, readContacts } from "../modules/contacts.js";

export async function run(args = {}, options = {}) {
  try {
    const queryText = (args?.query || "").trim();
    const limitRaw = args?.limit;
    let limit = Number.isFinite(limitRaw) ? limitRaw : Number(limitRaw);
    if (!Number.isFinite(limit) || limit <= 0) {
      const cfgDefault = Number(CHAT_SETTINGS?.contactsDefaultLimit);
      limit = Number.isFinite(cfgDefault) && cfgDefault > 0 ? cfgDefault : 25;
    }
    const cfgMax = Number(CHAT_SETTINGS?.contactsMaxLimit);
    if (Number.isFinite(cfgMax) && cfgMax > 0 && limit > cfgMax) limit = cfgMax;
    const timeoutMs = Number(CHAT_SETTINGS?.contactsQueryTimeoutMs);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      log(`[TMDBG Tools] contacts_search: invalid timeout config CHAT_SETTINGS.contactsQueryTimeoutMs='${CHAT_SETTINGS?.contactsQueryTimeoutMs}'`, "error");
      return { error: "invalid timeout configuration" };
    }

    if (!queryText) {
      log(`[TMDBG Tools] contacts_search: missing query`, "error");
      return { error: "missing query" };
    }

    log(`[TMDBG Tools] contacts_search: starting query (len=${queryText.length}) limit=${limit} timeoutMs=${timeoutMs}`);

    // Get raw rows first - this ensures we have consistent data source for both candidates and IDs
    const rawRows = await findContactsRawRows(queryText, { timeoutMs });
    log(`[TMDBG Tools] contacts_search: rawRows=${rawRows.length}`);

    if (rawRows.length === 0) {
      log(`[TMDBG Tools] contacts_search: no raw rows found for the query`);
      return "";
    }

    // Each contact once, by its id, and only those with an email
    const seen = new Set();
    const rows = rawRows.filter(({ id }) => !seen.has(id) && seen.add(id));
    const candidates = (await readContacts(rows)).filter(({ emails }) => emails.length > 0);
    log(`[TMDBG Tools] contacts_search: ${candidates.length} of ${rows.length} contacts have an email`);

    // Apply limit and sort by name length (prefer longer names)
    const sortedCandidates = candidates
      .sort((a, b) => b.name.length - a.name.length)
      .slice(0, limit);

    const lines = sortedCandidates.map(({ id, parentId, name, first_name, last_name, nickname, emails: [primary, ...others] }) => {
      log(`[TMDBG Tools] contacts_search: processing id='${id}' addressbookId='${parentId}'`);
      return [
        `name: ${name || "(No name)"}`,
        `email: ${primary}`,
        `primary: ${primary}`,
        `other_emails: ${others.filter((email) => email.toLowerCase() !== primary.toLowerCase()).join(", ")}`,
        `first_name: ${first_name}`,
        `last_name: ${last_name}`,
        `nick_name: ${nickname}`,
        `contact_id: ${id}`,
        `addressbook_id: ${parentId}`,
      ].join("\n");
    });

    const out = lines.join("\n-----\n");
    log(`[TMDBG Tools] contacts_search: returning ${sortedCandidates.length} entries with IDs`);
    
    // Add a note about contact editability if we have contacts from different address books
    const addressbookIds = [...new Set(sortedCandidates.map(c => c.parentId).filter(Boolean))];
    if (addressbookIds.length > 1) {
      log(`[TMDBG Tools] contacts_search: contacts found in ${addressbookIds.length} different address books - only contacts in the default book can be edited/deleted`);
    }
    
    return out;
  } catch (e) {
    log(`[TMDBG Tools] contacts_search failed: ${e}`, "error");
    return { error: String(e || "unknown error in contacts_search") };
  }
}



