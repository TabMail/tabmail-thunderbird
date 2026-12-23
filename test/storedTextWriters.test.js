/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The writers fence: every write of stored AI text takes its stored form (the model's form, its hidden values as keyed
// ids) and keeps the entries of those ids (`values`) in the same record (privacyFilter/encoded.js). A new write, or a
// changed one, fails the census until its file's row says how it writes. The record writes here are the AI cache in
// IndexedDB (summaries, cached replies, the active precompose), the task cache and the memory index. Other stored AI
// text has its own fences: chat turns (chatTurnsSingleWriter), the knowledge base and the rules (promptStoreFence,
// promptStoreWriters). The readers are in storedTextReaders.

import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parse } from "acorn";
import { describe, expect, it } from "vitest";

/** `source` with its comments blanked. */
function withoutComments(source) {
  const comments = [];
  parse(source, { ecmaVersion: "latest", sourceType: "module", onComment: (_, __, start, end) => comments.push([start, end]) });
  let out = source;
  for (const [start, end] of comments.reverse()) out = out.slice(0, start) + " ".repeat(end - start) + out.slice(end);
  return out;
}

/** The writes counted: an IndexedDB record write, named by its key expression (`idb.set({ [key]: ... })`), and the
 * writers of the task cache, the cached reply and the memory index. */
const WRITES = [
  [/\bidb\.set\(\s*\{\s*\[([^\]]+)\]/g, (match) => `idb.set [${match[1].replace(/\s+/g, " ").trim()}]`],
  [/(?<!function )\bsetCachedResult\(/g, () => "setCachedResult"],
  [/(?<!function )\b_persistReply\(/g, () => "_persistReply"],
  [/(?<!function )\bindexChatTurn\(/g, () => "indexChatTurn"],
];

/** How each file writes, by kind; a file that stores or carries calls on its helper:
 * - stored: stores an answer's stored form with its entries (`assistant_encoded`, or a tool's `storedArgument`);
 * - carry: writes a record read with its entries, `values` copied with its text (a peer's, the reply record's);
 * - draft: an immediate-use answer handed on restored (a draft for the compose window, section 4 of the design),
 *   which keeps no entries;
 * - none: no AI text (timestamps, action labels, tag state, autocomplete context, a whole record moved to a new key). */
const HELPERS = {
  stored: /\bassistant_encoded\b|\bstoredArgument\(/,
  carry: /\w\??\.(?:values|replyValues|privacyValues)\b/,
};

const WRITERS = {
  "agent/modules/actionCache.js": { kinds: ["none"], writes: { "idb.set [tsKey(key)]": 1 } },
  // The reply record's text with its entries, into the active precompose.
  "agent/modules/composeTracker.js": { kinds: ["carry"], writes: { 'idb.set ["activePrecompose:" + tab.id]': 3 } },
  "agent/modules/onMoved.js": { kinds: ["none"], writes: { "idb.set [newKey]": 1 } },
  // A task run's stored answer with its entries.
  "agent/modules/proactiveCheckin.js": { kinds: ["stored"], writes: { setCachedResult: 1 } },
  // The precache reply's stored form, or a peer's reply with the entries sent beside it.
  "agent/modules/replyGenerator.js": { kinds: ["stored", "carry", "none"], writes: { "idb.set [metaKey]": 3, "idb.set [payloadKey]": 1, _persistReply: 2 } },
  // The summary's stored form, or a peer's summary with the entries inside it.
  "agent/modules/summaryGenerator.js": { kinds: ["stored", "carry", "none"], writes: { "idb.set [metaKey]": 1, "idb.set [cacheKey]": 2 } },
  "agent/modules/threadTagGroup.js": { kinds: ["none"], writes: { "idb.set [storeKey]": 1 } },
  // The chat's compose draft, handed to the compose window through the reply cache and the active precompose.
  "chat/fsm/emailCompose.js": { kinds: ["draft", "none"], writes: { "idb.set [replyKey]": 2, "idb.set [replyMetaKey]": 2, 'idb.set ["activePrecompose:" + tabId]': 1 } },
  // A stored answer's turn with its entries, into the memory index.
  "chat/modules/persistentChatStore.js": { kinds: ["carry"], writes: { indexChatTurn: 1 } },
  // The active precompose after first use: its text with its entries.
  "compose/background.js": { kinds: ["carry"], writes: { "idb.set [precomposeKey]": 1 } },
  "compose/modules/autocompleteGenerator.js": { kinds: ["none"], writes: { 'idb.set ["activeHistory:" + sessionId]': 1 } },
  "theme/modules/snippetCache.js": { kinds: ["none"], writes: { "idb.set [idbKey]": 1, "idb.set [newIdbKey]": 1 } },
};

/** The add-on's own sources (tests, scripts and dependencies left out), each with its writes. */
function census() {
  const files = execSync("git ls-files '*.js'", { encoding: "utf8" }).trim().split("\n")
    .filter((file) => !/^(test|scripts|node_modules)\//.test(file) && !file.includes("/vendor/"));
  const found = {};
  for (const file of files) {
    let source = readFileSync(file, "utf8");
    try {
      source = withoutComments(source);
    } catch {
      // Not a module acorn reads: counted with its comments, so no write in it goes unseen.
    }
    for (const [pattern, name] of WRITES) {
      for (const match of source.matchAll(pattern)) {
        const writes = ((found[file] ||= {}));
        writes[name(match)] = (writes[name(match)] ?? 0) + 1;
      }
    }
  }
  return found;
}

describe("the writers fence", () => {
  it("knows every write of stored AI text, with its kind", () => {
    // A new or changed write: store the answer's stored form with its entries, or carry a record's entries with its
    // text, then give its file's row here.
    const listed = Object.fromEntries(Object.entries(WRITERS).map(([file, row]) => [file, row.writes]));
    expect(census()).toEqual(listed);
  });

  it("holds a writer that stores or carries to its helper", () => {
    for (const [file, row] of Object.entries(WRITERS)) {
      const source = withoutComments(readFileSync(file, "utf8"));
      for (const kind of row.kinds) {
        if (HELPERS[kind]) expect(HELPERS[kind].test(source), `${file} ${kind}`).toBe(true);
      }
    }
  });
});
