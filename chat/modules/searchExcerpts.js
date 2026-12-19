/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// searchExcerpts.js - a search result page's excerpts, written through the tool round's privacy recorder.
//
// A search snippet is a cut of a longer text, so the privacy filter reads the text it came from (its sources) to know
// whether a value runs across the snippet's edge. The helper reads a page's sources in one or more byte-bounded
// requests (`readSources`, native-fts ADR-NF-028); each excerpt is then recorded on the round with them, and the round's
// one filter call aligns and filters it, or withholds it when it cannot be found in them.

import { log } from "../../agent/modules/utils.js";
import { ftsRequest } from "../../fts/ftsRequest.js";
import { CHAT_SETTINGS } from "./chatConfig.js";

// The columns an email snippet can come from (`snippet(..., -1, ...)` reads any of them), as `readSources` names them.
// `msgId` is indexed too, so a snippet can be cut from it; each result carries it as its id.
const EMAIL_SOURCE_COLUMNS = ["msgId", "subject", "from_", "to_", "cc", "bcc", "body", "attachmentNames"];

const KINDS = {
  email: { idsKey: "msgIds", idKey: "msgId", columns: EMAIL_SOURCE_COLUMNS },
  memory: { idsKey: "memIds", idKey: "memId", columns: ["content"] },
};

/**
 * The sources of one result page's hits (`kind` "email" or "memory"), as a Map from id to its texts. An id the helper
 * could not answer with text (gone since the search, longer than `maxUnits`, a helper without the command, a failed
 * request) is not in it, so its excerpt is withheld. Asks again from the reply's `next` until every id is answered.
 */
export async function pageSources(kind, ids, maxUnits) {
  const { idsKey, idKey, columns } = KINDS[kind];
  const sources = new Map();
  const chunk = CHAT_SETTINGS.readSourcesMaxIds;
  let rest = [...new Set(ids.filter(Boolean))];
  while (rest.length > 0) {
    const fields = { [idsKey]: rest.slice(0, chunk), maxUnits };
    let reply;
    try {
      reply = await ftsRequest("readSources", fields, ({ ftsSearch }) => ftsSearch.readSources(fields));
    } catch (e) {
      log(`[searchExcerpts] readSources failed: ${e}`, "warn");
      reply = null;
    }
    const results = Array.isArray(reply?.results) ? reply.results : [];
    if (results.length === 0) break;
    for (const result of results) {
      if (result?.missing || result?.tooLong) continue;
      sources.set(result?.[idKey], columns.map((column) => (typeof result?.[column] === "string" ? result[column] : "")));
    }
    const next = Number.isInteger(reply.next) && reply.next > 0 ? reply.next : results.length;
    rest = rest.slice(Math.min(next, fields[idsKey].length));
  }
  return sources;
}

/**
 * A hit's excerpt as the tool writes it: recorded on `round` with its `sources` (a handle in its place, which the round's
 * filter call replaces with the aligned, filtered excerpt or the withheld note). An empty excerpt stays empty. An excerpt
 * of stored AI text (a memory row) gives the row's entries (`values`), so its own ids are carried.
 */
export function recordedExcerpt(round, excerpt, sources, values = []) {
  if (!excerpt) return "";
  return round.excerpt(excerpt, sources ?? [], CHAT_SETTINGS.searchExcerptMarks, round.config.toolSources.notes.excerptWithheld, values);
}
