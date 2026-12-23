/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// In debug mode an AI request and its answer are saved to a local file. Of a
// failed answer the file keeps the code and the kind, never the AI provider's
// error text.
//
// Real here: the knowledge base's Compress and refinement, the request with its
// answer's reading, and the file's writer. Stand-ins: the network, the prompt
// store and the stored turns.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../agent/modules/config.js", async (importOriginal) => ({
  ...(await importOriginal()),
  getBackendUrl: async () => "https://backend.example.com",
}));
vi.mock("../agent/modules/supabaseAuth.js", () => ({
  noTokenText: async (signInText) => signInText,
  getAccessToken: async () => "access-token",
  isAuthError: () => false,
  handleAuthError: async () => false,
}));
vi.mock("../config/modules/webSearch.js", () => ({ getWebSearchEnabled: async () => false }));
vi.mock("../agent/modules/byokStorage.js", async (importOriginal) => ({ ...(await importOriginal()), buildByokPayload: async () => null }));
vi.mock("../agent/modules/promptStore.js", () => ({
  readBeforeAI: async () => ({ content: "- User has a dog", values: [] }),
  writeAfterRead: async () => ({ outcome: "saved" }),
}));
vi.mock("../agent/modules/kbReminderGenerator.js", () => ({ generateKBReminders: async () => {} }));
vi.mock("../chat/modules/helpers.js", () => ({ formatTimestampForAgent: () => "now", renderToPlainText: async (text) => text }));
const turns = Array.from({ length: 12 }, (_, i) => ({ _id: `t${i}`, role: i % 2 ? "assistant" : "user", content: `Turn ${i}`, user_message: `Turn ${i}`, values: [] }));
vi.mock("../chat/modules/persistentChatStore.js", () => ({
  getTurnsAfterCursor: (all) => all,
  advanceCursor: () => {}, saveMeta: () => {}, indexTurnToFTS: async () => {}, sendableTurn: () => true,
}));

globalThis.window = globalThis.window || {};
globalThis.browser = {
  storage: {
    local: { get: async (defaults) => (typeof defaults === "object" ? { ...defaults } : {}), set: async () => {} },
    session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
    onChanged: { addListener: () => {} },
  },
  runtime: { getManifest: () => ({ version: "1.0.0" }), sendMessage: async () => {} },
  downloads: { download: vi.fn(async () => 1) },
};

const { SETTINGS } = await import("../agent/modules/config.js");
const { kbCompress, periodicKbUpdate } = await import("../agent/modules/knowledgebase.js");

const KEY = "example-key-1234567890";
const REFUSED = { error_code: "byok_key_rejected", error_detail: `Incorrect API key provided: ${KEY}`, byok_routed: true, byok_tier: "background" };
let files;

beforeEach(() => {
  files = [];
  SETTINGS.debugMode = true;
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => { files.push(blob); return "blob:example"; });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
});
afterEach(() => {
  SETTINGS.debugMode = false;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const whole = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const streamed = (...events) => new Response(events.map(([name, body]) => `event: ${name}\ndata: ${JSON.stringify(body)}\n\n`).join(""), { status: 200, headers: { "Content-Type": "text/event-stream" } });
const savedFiles = async () => (await Promise.all(files.map((blob) => blob.text()))).map((text) => JSON.parse(text));

describe.each([
  ["Compress", kbCompress],
  ["the refinement of a chat", () => periodicKbUpdate(turns, {})],
])("the debug file of %s", (_, run) => {
  let result;
  const save = async (response) => {
    vi.stubGlobal("fetch", vi.fn(async () => response));
    result = await run();
    const saved = await savedFiles();
    expect(saved).toHaveLength(1);
    expect(JSON.stringify(saved)).not.toContain(KEY);
    expect(JSON.stringify(saved)).not.toContain("Incorrect API key");
    return saved[0].at(-1).content;
  };

  describe.each([
    ["whole", whole],
    ["streamed", (body) => streamed(["keepalive", {}], ["final", body])],
  ])("of a %s answer", (_, sent) => {
    it.each([
      ["an error", { error: "KB refine failed", ...REFUSED }],
      ["an error that repeats the provider's text", { error: `LLM call failed: ${REFUSED.error_detail}`, ...REFUSED }],
      ["an answer without a text", { assistant: null, error: null, ...REFUSED }],
    ])("keeps only the code and the kind when the refusal comes as %s", async (_, body) => {
      expect(await save(sent(body))).toEqual({ failed: "error", error_code: "byok_key_rejected" });
    });

    it("keeps a good answer, without the provider's text of a step that failed", async () => {
      const kept = await save(sent({ assistant: "", refined_kb: "- User likes tea", token_usage: { total_tokens: 7 }, ...REFUSED }));
      expect(kept).toMatchObject({ refined_kb: "- User likes tea", token_usage: { total_tokens: 7 }, error_code: "byok_key_rejected" });
      expect(kept).not.toHaveProperty("error_detail");
    });
  });

  it("says that the connection was lost when the stream ends without an answer", async () => {
    expect(await save(streamed(["keepalive", {}]))).toEqual({ failed: "connection_lost" });
  });

  it("holds no answer when the request itself was refused", async () => {
    expect(await save(whole({ error: REFUSED.error_detail }, 400))).toBeNull();
    if (run === kbCompress) expect(result).toEqual({ ok: false, error: "empty response" });
  });
});
