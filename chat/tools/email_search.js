/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// email_search.js – FTS search with optional date range and limit

import { PrivacyFilterError } from "../../agent/modules/privacyFilter/config.js";
import { log, resolveUniqueMessageKey } from "../../agent/modules/utils.js";
import { accountIdOfMsgId, getAttachmentRepairedAccounts } from "../../fts/attachmentFlags.js";
import { ftsRequest } from "../../fts/ftsRequest.js";
import { CHAT_SETTINGS } from "../modules/chatConfig.js";
import { formatMailList, toIsoNoMs } from "../modules/helpers.js";
import { pageSources, recordedExcerpt } from "../modules/searchExcerpts.js";
import { createToolSessions } from "../modules/toolSessions.js";

// Per-argument search sessions: the chat window's turn, or one headless run
const sessions = createToolSessions();

export function resetPaginationSessions() {
  try {
    sessions.resetTurn();
    log(`[TMDBG Tools] email_search: pagination sessions reset`);
  } catch (_) {}
}

export function normalizeArgs(args = {}) {
  const norm = {
    query: (args?.query || "").trim(),
    from_date: args?.from_date || "",
    to_date: args?.to_date || "",
    sort: args?.sort === "date_asc" ? "date_asc" :
          args?.sort === "date_desc" ? "date_desc" : "relevance",
  };
  return norm;
}

export function sessionKey(args) {
  const norm = normalizeArgs(args);
  return JSON.stringify(norm);
}

export function resolvePageSize() {
  const defSize = Number(CHAT_SETTINGS.searchPageSizeDefault) || 5;
  const maxSize = Number(CHAT_SETTINGS.searchPageSizeMax) || 50;
  let size = defSize;
  if (!Number.isFinite(size) || size <= 0) size = 5;
  if (size > maxSize) size = maxSize;
  return size;
}

// Email search using FTS (Full Text Search) backend only

// Each hit carries the index's attachment flag, trusted for accounts whose stale flags have been
// repaired (fts/attachmentFlags.js). The other hits' flags are read from Thunderbird.
async function hitAttachmentFlags(hits) {
  let repaired = new Set();
  try {
    repaired = await getAttachmentRepairedAccounts();
  } catch (e) {
    log(`[TMDBG Tools] email_search: reading the repaired accounts failed: ${e}`, "error");
  }
  const flags = hits.map(hit => (repaired.has(accountIdOfMsgId(hit.uniqueId)) ? Boolean(hit.hasAttachments) : null));
  const askIdx = [];
  hits.forEach((_, i) => { if (flags[i] === null) askIdx.push(i); });
  if (askIdx.length > 0) {
    const asked = await readAttachmentFlags(askIdx.map(i => hits[i]));
    askIdx.forEach((hitIdx, k) => { flags[hitIdx] = asked[k]; });
  }
  return flags;
}

// Reads each hit's flag from Thunderbird's message database. A hit that does not resolve to
// exactly one live message, or whose flag cannot be read, is null ("unknown", never "no").
async function readAttachmentFlags(hits) {
  const flags = hits.map(() => null);
  try {
    const folderInventory = new Map();
    const weIds = [];
    const weIdHit = [];
    for (let i = 0; i < hits.length; i++) {
      const resolved = await resolveUniqueMessageKey(hits[i].uniqueId || "", { folderInventory });
      if (!resolved) continue;
      weIds.push(resolved.weID);
      weIdHit.push(i);
    }
    if (weIds.length === 0) return flags;
    const statuses = await browser.tmHdr.getHasAttachmentBulk(weIds);
    statuses.forEach((hasAttachment, k) => {
      if (typeof hasAttachment === "boolean") flags[weIdHit[k]] = hasAttachment;
    });
  } catch (e) {
    log(`[TMDBG Tools] email_search: reading attachment flags failed: ${e}`, "error");
  }
  return flags;
}

export async function run(args = {}, options = {}) {
  // Its excerpts reach the model only through the round's privacy recorder: without one the call fails closed, before
  // any search, as every tool that sends a cut of a text does.
  const round = options.privacyRound?.recorder;
  if (!round) throw new PrivacyFilterError("noRecorder");
  try {
    const searchSessions = sessions.of(options.headlessRun);
    const norm = normalizeArgs(args);
    const rawQuery = norm.query;
    const sort = norm.sort;
    const pageSize = resolvePageSize();
    // The search sorts every match before it takes this many (native-fts #46).
    const fetchLimit = Math.max(1, Number(CHAT_SETTINGS.emailSearchMaxResults) || 1);

    // Date range handling
    const toDateStr = norm.to_date || "";
    const fromDateStr = norm.from_date || "";
    let toDate = null;
    let fromDate = null;
    if (toDateStr) {
      const t = new Date(toDateStr);
      if (!Number.isNaN(t.getTime())) toDate = t;
    }
    if (fromDateStr) {
      const f = new Date(fromDateStr);
      if (!Number.isNaN(f.getTime())) fromDate = f;
    }

    const sKey = sessionKey({
      query: norm.query,
      from_date: norm.from_date,
      to_date: norm.to_date,
      sort: norm.sort,
    });
    if (!searchSessions[sKey]) {
      log(`[TMDBG Tools] email_search: using FTS search backend (new session)`);
      
      let hits = [];
      try {
        const ignoreDate = (!fromDate && !toDate); // Ignore date filtering when no dates provided
        const fromIso = ignoreDate ? "" : fromDate ? toIsoNoMs(fromDate) : "";
        const toIso = ignoreDate ? "" : toDate ? toIsoNoMs(toDate) : "";
        const t0 = Date.now();
        
        log(
          `[TMDBG Tools] email_search: FTS QUERY len=${String(rawQuery||"").length}`
        );
        log(
          `[TMDBG Tools] email_search: effective dates from_date len=${String(norm.from_date ?? '').length} to_date len=${String(norm.to_date ?? '').length} → fromIso='${fromIso || "-"}' toIso='${toIso || "-"}' ignoreDate=${ignoreDate} limit=${fetchLimit} sort=${sort}`
        );
        
        // Search through ftsRequest: a runtime message from a page, a direct
        // engine call in the background (#170). Retry while the response is
        // `undefined` — that means no listener handled the message (the
        // background has not attached its FTS handler yet: startup or
        // hot-reload race). A real result, an empty
        // array, or an `{error}` object all exit the loop immediately.
        const readyTimeoutMs = Math.max(
          0,
          Number(CHAT_SETTINGS.ftsReadinessTimeoutMs) || 0
        );
        const readyRetryDelayMs = Math.max(
          1,
          Number(CHAT_SETTINGS.ftsReadinessRetryDelayMs) || 250
        );
        const readyDeadline = Date.now() + readyTimeoutMs;
        let readyAttempts = 0;
        // Headless runs call this in the background, which owns the helper; a
        // message it sends would never reach its own FTS handler (#170). There
        // a failed search answers { error }, as the handler answers a page,
        // instead of throwing into the not-ready retry below.
        const fields = { q: rawQuery, from: fromIso, to: toIso, limit: fetchLimit, ignoreDate, sort, marks: true };
        const { q, ...searchOptions } = fields;
        const search = async ({ ftsSearch }) => {
          try {
            return await ftsSearch.search(q, searchOptions);
          } catch (e) {
            return { error: String(e?.message || e) };
          }
        };
        while (true) {
          readyAttempts += 1;
          try {
            hits = await ftsRequest("search", fields, search);
          } catch (sendErr) {
            // A THROWN sendMessage (no receiving end yet — boot/hot-reload
            // race) is the same "not ready" condition as an undefined
            // response: keep retrying until the deadline instead of failing
            // the tool call instantly (observed 2026-07-03).
            log(`[TMDBG Tools] email_search: FTS message send failed (attempt ${readyAttempts}): ${sendErr}`);
            hits = undefined;
          }
          if (typeof hits !== "undefined") break;
          if (Date.now() >= readyDeadline) {
            log(
              `[TMDBG Tools] email_search: FTS backend not ready after ${readyAttempts} attempts (${readyTimeoutMs}ms budget) — giving up`,
              "error"
            );
            break;
          }
          log(
            `[TMDBG Tools] email_search: FTS backend not ready (attempt ${readyAttempts}) — retrying in ${readyRetryDelayMs}ms`
          );
          await new Promise((r) => setTimeout(r, readyRetryDelayMs));
        }
        
        // Check if FTS backend returned an error object instead of array
        if (hits && typeof hits === 'object' && hits.error) {
          log(`[TMDBG Tools] email_search: FTS backend returned an error (len=${String(hits.error).length})`, "error");
          return { error: `fts search failed: ${hits.error}` };
        }
        
        // Ensure hits is an array
        if (!Array.isArray(hits)) {
          log(`[TMDBG Tools] email_search: FTS backend returned non-array result: ${typeof hits}`, "error");
          return { error: "fts search failed: invalid response format" };
        }
        
        const dt = Date.now() - t0;
        log(
          `[TMDBG Tools] email_search: FTS QUERY returned ${hits.length} items in ${dt}ms (from='${fromIso || "-"}' to='${
            toIso || "-"
          }') limit=${fetchLimit}`
        );
        
      } catch (fe) {
        log(`[TMDBG Tools] email_search: FTS backend failed: ${fe}`, "error");
        return { error: "fts search failed" };
      }

      log(
        `[TMDBG Tools] email_search: processed ${hits.length} FTS hits`
      );

      searchSessions[sKey] = {
        key: sKey,
        hits: hits,
        pageSize,
        total: hits.length,
      };
      log(
        `[TMDBG Tools] email_search: session created pageSize=${pageSize} totalItems=${hits.length}`
      );
    }

    const session = searchSessions[sKey];
    const { hits, pageSize: pSize, total } = session;
    const totalPages = Math.max(1, Math.ceil((total || 0) / pSize));

    const pageIndexArg = Number.isFinite(args?.page_index)
      ? Number(args.page_index)
      : 1;
    const pageIndex = Math.max(0, pageIndexArg - 1); // 0-based index
    const safeIndex = Math.min(pageIndex, totalPages - 1);

    const start = safeIndex * pSize;
    const end = start + pSize;
    const slice = hits.slice(start, end);

    // Check if there are no results at all
    let result = null;
    if (total === 0) {
      result = {
        results: "No emails found with the query. Use a different query.",
        page: 1,
        totalPages: 1,
        pageCount: 0,
        totalItems: 0,
      };
    } else {
      const hasAttachmentStatuses = await hitAttachmentFlags(slice);
      // Each page's excerpts go through the round's privacy recorder with the texts they came from, recorded afresh on
      // every call, so a page served from the session gets this round's handles.
      const snippetSources = slice.some((hit) => hit.snippet)
        ? await pageSources("email", slice.filter((hit) => hit.snippet).map((hit) => hit.uniqueId), round.config.toolSources.excerptSourceMaximumUnits)
        : new Map();

      // Map FTS hits directly to formatMailList format - use uniqueId directly from FTS
      const formatted = formatMailList(
        slice.map((hit, i) => ({
          uniqueId: hit.uniqueId || "", // Use uniqueId directly from FTS (msgId = folderUri:headerID)
          date: hit.dateMs ? toIsoNoMs(new Date(hit.dateMs)) : "",
          from: hit.author || "",
          subject: hit.subject || "(No subject)",
          hasAttachments: hasAttachmentStatuses[i],
          snippet: recordedExcerpt(round, hit.snippet || "", snippetSources.get(hit.uniqueId)),
          // Search results always return empty for these fields
          action: "",
          todos: "",
          blurb: ""
        }))
      );
      result = {
        results: formatted,
        page: safeIndex + 1,
        totalPages: totalPages,
        // pageCount: slice.length,
        totalItems: total,
      };
    }

    if (safeIndex + 1 < totalPages) {
      result.comment = `There are more pages of results. To get the next page, call this tool again with page_index: ${
        safeIndex + 2
      }`;
    }

    log(
      `[TMDBG Tools] email_search: returning page ${
        safeIndex + 1
      } of ${totalPages} (pageCount=${slice.length} totalItems=${total})`
    );
    return result;
  } catch (e) {
    log(`[TMDBG Tools] email_search failed: ${e}`, "error");
    return { error: String(e || "unknown error in email_search") };
  }
}
