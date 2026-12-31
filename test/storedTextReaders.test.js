/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// storedTextReaders.test.js - reading stored AI text back (agent/modules/storedText.js). Stored AI text is kept encoded,
// each hidden value as its keyed id, with its own entries (`values`) beside it. A screen or an action decodes it from
// them; a request sends it as an encoded text, so its own ids are carried; a tool hands it to the round's recorder.
// The readers fence below holds every reader of stored AI text to one of the three.

import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parse } from "acorn";
import { describe, expect, it, vi } from "vitest";
import { TEXT_READER } from "../agent/modules/privacyFilter/exchange.js";
import { keyedId } from "../agent/modules/privacyFilter/keyedId.js";
import { PrivacyToolRound } from "../agent/modules/privacyFilter/toolRound.js";
import { config, TEST_KEY } from "./helpers/privacyFilter.js";

globalThis.browser = {
  storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) }, onChanged: { addListener: vi.fn() } },
  runtime: { getManifest: () => ({ version: "9.8.7" }) },
};

const { decodeStored, singleLoop } = await import("../agent/modules/privacyLoop.js");
const { decodedSummary, decodedText, encodedText, storedPiece } = await import("../agent/modules/storedText.js");

/** An id made under another account key: a stored text whose id this request's key would not make. */
const OTHER_KEY = TEST_KEY.map((byte) => byte ^ 0x5a);
const ID = keyedId(OTHER_KEY, "CODE", "482193", config.id);
const TOKEN = `[CODE_${ID}]`;
const VALUES = [{ kind: "CODE", id: ID, value: "482193" }];
const STORED = `Use ${TOKEN} to sign in.`;
const PLAIN = "Use 482193 to sign in.";

describe("the read helpers", () => {
  it("decodes a stored text from its own entries, and returns a text with none as it is, reading no config", async () => {
    expect(await decodedText(STORED, VALUES)).toBe(PLAIN);
    vi.mocked(decodeStored).mockClear();
    expect(await decodedText(STORED, [])).toBe(STORED);
    expect(await decodedText(STORED, "malformed")).toBe(STORED);
    expect(vi.mocked(decodeStored)).not.toHaveBeenCalled();
  });

  it("shows a summary decoded, with no entries left on it", async () => {
    const shown = await decodedSummary({ blurb: STORED, detailed: STORED, todos: STORED, reminder: { content: STORED, dueDate: null }, values: VALUES });
    expect(shown).toEqual({ blurb: PLAIN, detailed: PLAIN, todos: PLAIN, reminder: { content: PLAIN, dueDate: null } });
    expect(await decodedSummary(null)).toBe(null);
  });

  it("serializes an encoded text as its text only", () => {
    expect(JSON.stringify({ summary: encodedText(STORED, VALUES) })).toBe(JSON.stringify({ summary: STORED }));
  });

  it("hands a stored text with entries to the round's recorder, and fails closed with none", () => {
    const recorder = new PrivacyToolRound(config);
    expect(storedPiece(recorder, STORED, VALUES)).not.toBe(STORED);
    expect(storedPiece(recorder, STORED, [])).toBe(STORED);
    expect(storedPiece(null, STORED, [])).toBe(STORED);
    expect(() => storedPiece(null, STORED, VALUES)).toThrow(expect.objectContaining({ code: "noRecorder" }));
  });
});

describe("stored text in a request", () => {
  it("carries a stored field's own ids, while a fresh field quoting the same id is a literal", async () => {
    const loop = await singleLoop(TEXT_READER);
    const [sent] = loop.prepare({ messages: [{ role: "system", content: "system_prompt_action", subject: `Re: ${TOKEN}`,
      summary: encodedText(STORED, VALUES) }] }).messages;
    expect(sent.summary).toBe(STORED);
    expect(sent.subject).not.toContain(TOKEN);
    expect(sent.subject).toMatch(/^Re: \[TEXT_[a-z0-9]+\]$/);
  });

  it("sends a reminder tree with encoded texts serialized, its own ids carried and no value in it", async () => {
    const loop = await singleLoop(TEXT_READER);
    const tree = [{ content: encodedText(STORED, VALUES), subject: `About ${TOKEN}`, source: "message", uniqueId: "7", dueDate: null }];
    const [sent] = loop.prepare({ messages: [{ role: "system", content: "system_prompt_agent", user_reminders_json: tree }] }).messages;
    expect(typeof sent.user_reminders_json).toBe("string");
    const [reminder] = JSON.parse(sent.user_reminders_json);
    expect(reminder.content).toBe(STORED);
    expect(reminder.subject).toMatch(/^About \[TEXT_[a-z0-9]+\]$/);
    expect(sent.user_reminders_json).not.toContain("482193");
  });
});

// ---------------------------------------------------------------------------
// The readers fence
// ---------------------------------------------------------------------------

/** The accessors of stored AI text: a call (or a key prefix read) outside comments. */
const ACCESSORS = {
  getSummary: /(?<!function )\bgetSummary\(/g,
  getSummaryWithHeaderId: /(?<!function )\bgetSummaryWithHeaderId\(/g,
  summaryKey: /["'`]summary:["'`]\s*\+|\bSUMMARY_PREFIX\s*\+/g,
  replyKey: /["'`]reply:["'`]|\bSTORAGE_PREFIX\s*\+/g,
  precomposeKey: /["'`]activePrecompose:["'`]/g,
  buildInboxContext: /(?<!function )\bbuildInboxContext\(/g,
  buildReminderList: /(?<!function )\bbuildReminderList\(/g,
  getRandomReminders: /(?<!function )\bgetRandomReminders\(/g,
  getFilteredReminders: /(?<!function )\bgetFilteredReminders\(/g,
  loadTurns: /(?<!function )\bloadTurns\(/g,
  // A stored turn's display snapshot (rendered from its stored text, so it holds ids): read, not set.
  rendered: /\._rendered\b(?!\s*=[^=])/g,
  turnsToLLMMessages: /(?<!function )\bturnsToLLMMessages\(/g,
  getCachedResult: /(?<!function )\bgetCachedResult\(/g,
  // The knowledge base and the action rules, through the prompt store and its getters.
  readBeforeAI: /(?<!function )\breadBeforeAI\(/g,
  readView: /(?<!function |\.)\breadView\(/g,
  readText: /(?<!function |\.)\breadText\(/g,
  getUserKBPrompt: /(?<!function )\bgetUserKBPrompt\(/g,
  getUserActionPrompt: /(?<!function )\bgetUserActionPrompt\(/g,
  // Memory rows, through the search helper's read and search commands (each row with its `privacyValues`).
  memoryRows: /["'`]memory(?:Search|Read)["'`]/g,
};

/** How each file reads stored AI text, by kind; a file that decodes, encodes or records calls that helper:
 * - decode: a screen or an action, decoded from the record's own `values` (decodedText, decodedSummary, decodedReminders,
 *   shownReminders);
 * - encode: a request, sent as encoded texts with their entries (encodedText, remindersForRequest);
 * - record: a tool's result, through the round's recorder (storedPiece; a search excerpt with its row's entries,
 *   recordedExcerpt);
 * - carry: hands the record with its `values` to a reader of one of the kinds above;
 * - none: no text read (a store's own cache, existence checks, key moves, purges, recomputes);
 * The getters `getUserKBPrompt` and `getUserActionPrompt` return encoded texts: a request that sends one encodes. */
const HELPERS = {
  decode: /\b(decodedText|decodedLines|decodedSummary|decodedReminders|shownReminders|shownSnapshot|shownSnapshots)\(/,
  encode: /\b(encodedText|remindersForRequest|getUserKBPrompt|getUserActionPrompt)\(/,
  record: /\b(storedPiece|recordedExcerpt)\(/,
};

const READERS = {
  "agent/background.js": { kinds: ["decode", "none"], calls: { replyKey: 2, precomposeKey: 1, buildReminderList: 1 } },
  "agent/modules/actionGenerator.js": { kinds: ["encode"], calls: { getSummary: 1, getUserActionPrompt: 1 } },
  "agent/modules/autoUpdateUserPrompt.js": { kinds: ["encode"], calls: { summaryKey: 1, readBeforeAI: 2 } },
  "agent/modules/composeTracker.js": { kinds: ["carry", "none"], calls: { replyKey: 1, precomposeKey: 5 } },
  "agent/modules/contextMenus.js": { kinds: ["none"], calls: { getSummary: 1 } },
  "agent/modules/inboxContext.js": { kinds: ["carry"], calls: { getSummary: 1 } },
  "agent/modules/kbReminderGenerator.js": { kinds: ["carry"], calls: { getUserKBPrompt: 1 } },
  "agent/modules/knowledgebase.js": { kinds: ["encode"], calls: { readBeforeAI: 2 } },
  "agent/modules/messageProcessor.js": { kinds: ["none"], calls: { getSummary: 2, precomposeKey: 1 } },
  "agent/modules/onMoved.js": { kinds: ["none"], calls: { replyKey: 1 } },
  "agent/modules/proactiveCheckin.js": { kinds: ["decode", "encode", "none"], calls: { buildReminderList: 4, loadTurns: 1, getCachedResult: 1, getUserKBPrompt: 2 } },
  "agent/modules/promptGenerator.js": { kinds: ["encode", "none"], calls: { readText: 1, readView: 1 } },
  "agent/modules/reminderBuilder.js": { kinds: ["carry", "decode", "encode"], calls: { getSummaryWithHeaderId: 1, buildInboxContext: 1, buildReminderList: 2, readView: 1 } },
  "agent/modules/replyGenerator.js": { kinds: ["encode", "none"], calls: { replyKey: 4, getUserKBPrompt: 1 } },
  "agent/modules/summary.js": { kinds: ["decode"], calls: { getSummary: 2 } },
  "agent/modules/summaryGenerator.js": { kinds: ["encode", "none"], calls: { summaryKey: 4, getUserKBPrompt: 1 } },
  "agent/modules/threadTooltip.js": { kinds: ["decode"], calls: { getSummaryWithHeaderId: 1 } },
  "chat/fsm/emailArchive.js": { kinds: ["decode"], calls: { getSummary: 1, buildInboxContext: 1 } },
  "chat/fsm/emailCompose.js": { kinds: ["none"], calls: { replyKey: 2, precomposeKey: 1 } },
  "chat/fsm/emailDelete.js": { kinds: ["decode"], calls: { getSummary: 1, buildInboxContext: 1 } },
  "chat/modules/converse.js": { kinds: ["encode"], calls: { buildReminderList: 1, getUserKBPrompt: 1 } },
  "chat/modules/init.js": { kinds: ["carry", "decode", "encode", "none"], calls: { buildInboxContext: 1, buildReminderList: 1, getRandomReminders: 2, loadTurns: 2, turnsToLLMMessages: 1, getUserKBPrompt: 1, rendered: 4 } },
  "chat/modules/persistentChatStore.js": { kinds: ["encode"], calls: { loadTurns: 1, turnsToLLMMessages: 3 } },
  "chat/modules/storedSnapshot.js": { kinds: ["decode"], calls: { rendered: 2 } },
  "chat/tools/inbox_read.js": { kinds: ["record"], calls: { buildInboxContext: 1 } },
  "chat/tools/memory_read.js": { kinds: ["record"], calls: { memoryRows: 2 } },
  "chat/tools/memory_search.js": { kinds: ["record"], calls: { memoryRows: 1 } },
  "chat/tools/reminder_del.js": { kinds: ["decode", "record"], calls: { buildReminderList: 1, readView: 1 } },
  "compose/background.js": { kinds: ["decode", "encode"], calls: { summaryKey: 1, precomposeKey: 1 } },
  "compose/modules/edit.js": { kinds: ["encode"], calls: { getUserKBPrompt: 1 } },
  // The helper's commands, routed: rows are passed on as they came.
  "fts/engine.js": { kinds: ["none"], calls: { memoryRows: 2 } },
  "fts/nativeEngine.js": { kinds: ["none"], calls: { memoryRows: 2 } },
  // The listing and search show rows decoded; the delete-old pass reads ids only.
  "prompts/modules/history.js": { kinds: ["decode", "none"], calls: { memoryRows: 2 } },
  "prompts/prompts.js": { kinds: ["decode"], calls: { readView: 1 } },
};

/** `source` with its comments blanked. */
function withoutComments(source) {
  const comments = [];
  parse(source, { ecmaVersion: "latest", sourceType: "module", onComment: (_, __, start, end) => comments.push([start, end]) });
  let out = source;
  for (const [start, end] of comments.reverse()) out = out.slice(0, start) + " ".repeat(end - start) + out.slice(end);
  return out;
}

/** The add-on's own sources (tests, scripts and dependencies left out), each with its accessor calls. */
function census() {
  const files = execSync("git ls-files '*.js'", { encoding: "utf8" }).trim().split("\n")
    .filter((file) => !/^(test|scripts|node_modules)\//.test(file) && !file.includes("/vendor/"));
  const found = {};
  for (const file of files) {
    const raw = readFileSync(file, "utf8");
    let source = raw;
    try {
      source = withoutComments(raw);
    } catch {
      // Not a module acorn reads: counted with its comments, so no reader in it goes unseen.
    }
    for (const [name, pattern] of Object.entries(ACCESSORS)) {
      const count = (source.match(pattern) || []).length;
      if (count) (found[file] ||= {})[name] = count;
    }
  }
  return found;
}

describe("the readers fence", () => {
  const found = census();

  it("knows every reader of stored AI text, with its calls", () => {
    // A new or changed call: decode it for a screen, send it with encodedText for a request, or record it with
    // storedPiece for a tool, then give its file's row here.
    const listed = Object.fromEntries(Object.entries(READERS).map(([file, row]) => [file, row.calls]));
    expect(found).toEqual(listed);
  });

  it("holds a reader that decodes, encodes or records to its helper", () => {
    for (const [file, row] of Object.entries(READERS)) {
      const source = withoutComments(readFileSync(file, "utf8"));
      for (const kind of row.kinds) {
        if (HELPERS[kind]) expect(HELPERS[kind].test(source), `${file} ${kind}`).toBe(true);
      }
    }
  });
});
