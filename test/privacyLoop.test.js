/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The privacy loop in the add-on's one send function: what goes on the wire (filtered once per outermost call, the
// same bytes on every re-entry, flagged only when it carries a placeholder, the caller's objects untouched), what
// comes back (the answer and status texts restored, an unresolved one refused) and how a stop is returned.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { TEST_KEY } from "./helpers/privacyFilter.js";

vi.mock("../agent/modules/config.js", async (importOriginal) => ({
  ...(await importOriginal()),
  getBackendUrl: async () => "https://backend.example.com",
}));
vi.mock("../agent/modules/utils.js", async (importOriginal) => ({ ...(await importOriginal()), log: vi.fn() }));
vi.mock("../agent/modules/thinkBuffer.js", () => ({ setThink: vi.fn() }));
vi.mock("../chat/modules/privacySettings.js", async (importOriginal) => ({ ...(await importOriginal()), assertAiBackendAllowed: vi.fn() }));
vi.mock("../config/modules/webSearch.js", () => ({ getWebSearchEnabled: async () => false }));
vi.mock("../agent/modules/byokStorage.js", () => ({ buildByokPayload: async () => null }));
vi.mock("../chat/chat.js", () => ({ createNewAgentBubble: async () => ({ classList: { add() {} }, remove() {} }) }));
vi.mock("../chat/modules/helpers.js", () => ({ setBubbleText: vi.fn() }));
vi.mock("../agent/modules/supabaseAuth.js", () => ({
  noTokenText: async (signInText) => signInText,
  getAccessToken: vi.fn(async () => "access-token"),
  // The signed-in account, for the real bundled engine's key read.
  getSession: vi.fn(async () => ({ access_token: "access-token" })),
  accountOf: (session) => (session ? "account-1" : null),
  isAuthError: (response) => response.status === 401 || response.status === 403,
  handleAuthError: vi.fn(async () => true),
}));

globalThis.window = globalThis.window || {};
globalThis.browser = {
  storage: {
    local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) },
    session: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}), remove: vi.fn(async () => {}) },
    onChanged: { addListener: vi.fn() },
  },
  runtime: { getManifest: () => ({ version: "9.8.7" }) },
};

const { setThink } = await import("../agent/modules/thinkBuffer.js");
const llm = await import("../agent/modules/llm.js");
const { sendChat, sendChatCompletions, processSummaryJson, processJSONResponse, FENCED_JSON_READER, STRUCTURED_JSON_READER, _testExports } = llm;
const loopModule = await import("../agent/modules/privacyLoop.js");
const { FLAG_KEY, PACKED_FIELDS, PRIVACY_REFUSED, STRUCTURAL_KEYS, isPromptAlias, singleLoop } = loopModule;
const { TEXT_READER } = await import("../agent/modules/privacyFilter/exchange.js");
const { log, normalizeUnicode } = await import("../agent/modules/utils.js");
const { assertAiBackendAllowed } = await import("../chat/modules/privacySettings.js");

const CODE_TEXT = "Your verification code is 482193.";
const CODE = /\[CODE_[a-z0-9]+\]/;

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function sse(events) {
  const body = events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

/** The fetch mock's request bodies, parsed. */
const bodies = (fetchMock) => fetchMock.mock.calls.map(([, options]) => JSON.parse(options.body));

/** The placeholder the first request carried for the code. */
const sentCode = (fetchMock) => JSON.stringify(bodies(fetchMock)[0].messages).match(CODE)[0];

function stubFetch(...responses) {
  const fetchMock = vi.fn(async () => {
    const next = responses.shift();
    if (typeof next === "function") return next();
    return next;
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(() => {
  _testExports.resetForbiddenBackoff();
  delete window._tabmailStatusCallback;
  delete window.onServerToolExecutionsStarted;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the request fields", () => {
  it("pins the structural keys, the prompt aliases and the packed fields", () => {
    expect([...STRUCTURAL_KEYS].sort()).toEqual([
      "action_compact_only", "action_compact_threshold", "action_compact_threshold_chars", "current_time",
      "email_date", "email_day_of_week", "has_unsubscribe_link", "is_noreply_address", "max_bullets", "mode",
      "original_agent_action", "prev_state", "recipient_status", "related_date", "reminder_retention_days",
      "time_stamp", "tool_call_id", "tool_calls", "use_selection", "user_manual_tag",
    ]);
    expect(isPromptAlias("system_prompt_summary")).toBe(true);
    expect(isPromptAlias("chat_converse")).toBe(true);
    expect(isPromptAlias("compose_edit")).toBe(false);
    expect(isPromptAlias("Hello")).toBe(false);
    expect(Object.keys(PACKED_FIELDS).sort()).toEqual(["recipients_json", "user_reminders_json"]);
    expect([...PACKED_FIELDS.user_reminders_json].sort()).toEqual([
      "action", "dueDate", "dueTime", "enabled", "hash", "kind", "messageId", "scheduleDate", "scheduleDays",
      "scheduleTime", "source", "timezone", "type", "uniqueId",
    ]);
    expect(PACKED_FIELDS.recipients_json).toEqual([]);
  });

  it("filters text, keeps structure, keeps a list a list and leaves the caller's messages unchanged", async () => {
    const loop = await singleLoop(TEXT_READER);
    const dueDate = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const reminders = JSON.stringify([{ content: CODE_TEXT, dueDate, source: "kb", uniqueId: 7, messageId: "482193", type: "reminder" }]);
    const messages = [
      { role: "system", content: "system_prompt_compose_interactive", mode: "edit_reply", current_time: CODE_TEXT,
        user_request: CODE_TEXT, related_to: ["a@example.com", CODE_TEXT], use_selection: false, max_bullets: 3,
        prev_state: null, user_reminders_json: reminders, recipients_json: "" },
      { role: "assistant", content: `system_prompt_summary said: ${CODE_TEXT}` },
    ];
    const given = structuredClone(messages);
    const sent = loop.prepare({ messages, disable_tools: true }).messages;

    expect(messages).toEqual(given);
    const [system, assistant] = sent;
    expect(system.content).toBe("system_prompt_compose_interactive");
    expect(system.mode).toBe("edit_reply");
    expect(system.current_time).toBe(CODE_TEXT);
    expect(system.user_request).toMatch(CODE);
    expect(system.user_request).not.toContain("482193");
    expect(Array.isArray(system.related_to)).toBe(true);
    expect(system.related_to[0]).toBe("a@example.com");
    expect(system.related_to[1]).toMatch(CODE);
    expect([system.use_selection, system.max_bullets, system.prev_state, system.recipients_json]).toEqual([false, 3, null, ""]);
    const reminder = JSON.parse(system.user_reminders_json)[0];
    expect(reminder).toMatchObject({ dueDate, source: "kb", uniqueId: 7, messageId: "482193", type: "reminder" });
    expect(reminder.content).toMatch(CODE);
    expect(assistant.content).toMatch(/^system_prompt_summary said: Your verification code is \[CODE_[a-z0-9]+\]\.$/);
    expect(loop.flagged).toBe(true);
  });

  it("sends a number, a boolean, null and undefined under any key as given", async () => {
    const loop = await singleLoop(TEXT_READER);
    const message = { role: "system", content: "system_prompt_autocomplete", text_to_correct: CODE_TEXT,
      cursor_position: 5, is_reply: true, user_input: null, blurb: undefined };
    const [sent] = loop.prepare({ messages: [message] }).messages;
    expect(sent.text_to_correct).toMatch(CODE);
    expect([sent.cursor_position, sent.is_reply, sent.user_input, sent.blurb]).toEqual([5, true, null, undefined]);
    expect("blurb" in sent).toBe(true);
  });

  it("refuses a packed field that is not JSON, and a value no slot reads", async () => {
    const send = async (message) => (await singleLoop(TEXT_READER)).prepare({ messages: [message] });
    await expect(send({ role: "system", content: "system_prompt_agent", user_reminders_json: "not json" }))
      .rejects.toMatchObject({ code: "packedField" });
    await expect(send({ role: "system", content: "system_prompt_agent", user_reminders_json: "\"text\"" }))
      .rejects.toMatchObject({ code: "packedField" });
    await expect(send({ role: "system", content: "system_prompt_agent", body: () => CODE_TEXT }))
      .rejects.toMatchObject({ code: "unfilteredField" });
    await expect(send({ role: "user", content: [CODE_TEXT] })).rejects.toMatchObject({ code: "unfilteredField" });
  });

  it("resends a started chain's first round as filtered, and refuses other messages", async () => {
    const loop = await singleLoop(TEXT_READER);
    const messages = [{ role: "user", content: CODE_TEXT }];
    const first = loop.prepare({ messages });
    expect(loop.prepare({ messages: structuredClone(messages), conversation_state: { a: 1 } }))
      .toEqual({ messages: first.messages, conversation_state: { a: 1 } });
    expect(() => loop.prepare({ messages: [{ role: "user", content: "other" }] })).toThrow(expect.objectContaining({ code: "startedChainChanged" }));
  });

  it("filters a stored text added to a started chain as text, with its own id carried", async () => {
    const { EncodedText } = await import("../agent/modules/privacyFilter/encoded.js");
    const { keyedId } = await import("../agent/modules/privacyFilter/keyedId.js");
    const { config } = await import("./helpers/privacyFilter.js");
    // An id made under another key: carried only because the stored text holds its entry. The chain's first round sent
    // the same value bare (CODE_TEXT): one value under two ids is sent, not refused.
    const id = keyedId(TEST_KEY.map((byte) => byte ^ 0x5a), "CODE", "482193", config.id);
    const loop = await singleLoop(TEXT_READER);
    const messages = [{ role: "user", content: CODE_TEXT }];
    loop.prepare({ messages });
    const stored = { role: "assistant", content: new EncodedText(`It is [CODE_${id}].`, [{ kind: "CODE", id, value: "482193" }]) };
    const sent = loop.prepare({ messages: [...messages, stored] }).messages;
    expect(typeof sent[1].content).toBe("string");
    expect(sent[1].content).toContain(`[CODE_${id}]`);
    expect(JSON.stringify(sent)).not.toContain("482193");
  });
});

describe("the bundled config", () => {
  it("is read from the add-on's own file, and a config that cannot be read fails every request", async () => {
    const { readFileSync } = await import("node:fs");
    const text = readFileSync(new URL("../agent/modules/privacyFilter/privacy-filter-config.json", import.meta.url), "utf8");
    globalThis.browser.runtime.getURL = (path) => `moz-extension://addon/${path}`;
    try {
      vi.resetModules();
      const actual = await vi.importActual("../agent/modules/privacyLoop.js");
      const fetchMock = stubFetch(new Response(text));
      // The signed-in account's key, as the background stores it.
      const record = { key: btoa(String.fromCharCode(...TEST_KEY)), created: 1 };
      let keys = { "account-1": record };
      browser.storage.local.get.mockImplementation(async (name) => (name === "privacy_keys" ? { privacy_keys: keys } : {}));
      const engine = await actual.bundledEngine();
      expect(fetchMock.mock.calls[0][0]).toBe("moz-extension://addon/agent/modules/privacyFilter/privacy-filter-config.json");
      expect(engine.config).toBeDefined();
      expect(engine.key).toEqual(TEST_KEY);
      // The config is read once; the key is read again for every engine.
      expect((await actual.bundledEngine()).config).toBe(engine.config);

      // No key for the account, or no account: nothing is sent.
      keys = {};
      await expect(actual.bundledEngine()).rejects.toMatchObject({ code: "noKey" });
      await expect(actual.singleLoop(TEXT_READER)).rejects.toMatchObject({ code: "noKey" });
      keys = { "account-1": record };
      const { getSession } = await import("../agent/modules/supabaseAuth.js");
      getSession.mockResolvedValueOnce(null);
      await expect(actual.bundledEngine()).rejects.toMatchObject({ code: "noKey" });

      // The add-on's own loop keeps the caller's projection: a tag the request did not carry, which only the normalizer
      // turns into a bracketed tag, fails the check.
      const loop = await actual.singleLoop(TEXT_READER, { projection: (answer) => normalizeUnicode(answer.trim()) });
      expect(loop.flagged).toBe(false);
      const tag = JSON.stringify(loop.prepare({ messages: [{ role: "user", content: CODE_TEXT }] }).messages).match(CODE)[0];
      expect(loop.flagged).toBe(true);
      expect(loop.restored({ assistant: `Use ${tag}.` }).assistant).toBe("Use 482193.");
      expect(() => loop.restored({ assistant: "See \u3010CODE_zz9zzzz9zz\u3011." })).toThrow(expect.objectContaining({ code: "unresolvedAnswer" }));
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // A stored text's decoder, from the same config read and needing no key: each id with an entry read as its value.
      keys = {};
      const shown = await actual.storedDecoder([{ kind: "CODE", id: "a1b2c3d4e5", value: "482193" }]);
      expect(shown("Door code [CODE_a1b2c3d4e5], gate [CODE_b2c3d4e5f6].")).toBe("Door code 482193, gate [CODE_b2c3d4e5f6].");
      // And the pattern of a stored id.
      expect("Door code [CODE_a1b2c3d4e5], [CODE_1], [LINK_b2c3d4e5f6 example.com].".match(await actual.storedIdPattern()))
        .toEqual(["[CODE_a1b2c3d4e5]", "[LINK_b2c3d4e5f6 example.com]"]);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      vi.resetModules();
      const broken = await vi.importActual("../agent/modules/privacyLoop.js");
      stubFetch(new Response("{}"));
      await expect(broken.bundledEngine()).rejects.toMatchObject({ code: "invalidConfig" });
    } finally {
      delete globalThis.browser.runtime.getURL;
      browser.storage.local.get.mockImplementation(async () => ({}));
      vi.resetModules();
    }
  });
});

describe("one loop per outermost call", () => {
  it("sends round one's texts byte-identical on the 429 resend and the next tool round, flagged", async () => {
    const fetchMock = stubFetch(
      json(429, { retry_after_seconds: 0.001 }),
      json(200, { tool_calls: [{ id: "c1", function: { name: "date_to_day", arguments: "{}" } }], conversation_state: {} }),
      json(200, { assistant: "done" }),
    );
    const payload = { messages: [{ role: "system", content: "system_prompt_agent" }, { role: "user", content: CODE_TEXT }] };
    const given = structuredClone(payload);
    const onToolExecution = vi.fn(async () => [{ call_id: "c1", output: "{}" }]);

    const result = await sendChatCompletions(payload, null, onToolExecution, true);

    expect(result.assistant).toBe("done");
    expect(payload).toEqual(given);
    const sent = bodies(fetchMock);
    expect(sent).toHaveLength(3);
    for (const body of sent) {
      expect(body.messages).toEqual(sent[0].messages);
      expect(body[FLAG_KEY]).toBe(true);
    }
    expect(JSON.stringify(sent)).not.toContain("482193");
    expect(sent[2].conversation_state.harmony_messages).toEqual([{ role: "tool", content: "{}", tool_call_id: "c1" }]);
  });

  it("resends the same filtered texts on a retry after a network error", async () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    const fetchMock = stubFetch(() => { throw new TypeError("network down"); }, json(200, { assistant: "ok" }));
    await sendChatCompletions({ messages: [{ role: "user", content: CODE_TEXT }] });
    random.mockRestore();
    const sent = bodies(fetchMock);
    expect(sent).toHaveLength(2);
    expect(sent[1].messages).toEqual(sent[0].messages);
    expect(sent[0].messages[0].content).toMatch(CODE);
  });

  it("flags nothing that carries no placeholder", async () => {
    const fetchMock = stubFetch(json(200, { assistant: "ok" }));
    await sendChatCompletions({ messages: [{ role: "user", content: "hello" }] }, null, null, true);
    expect(FLAG_KEY in bodies(fetchMock)[0]).toBe(false);
  });

  it("returns a stop with its marker and sends nothing", async () => {
    const fetchMock = stubFetch(json(200, { assistant: "ok" }));
    const result = await sendChatCompletions({ messages: [{ role: "system", content: "system_prompt_agent", user_reminders_json: "{" }] });
    expect(result).toMatchObject({ [PRIVACY_REFUSED]: true });
    expect(result.err).toContain("packedField");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("logs a stop only with debug logging on", async () => {
    log.mockClear();
    stubFetch(json(200, { assistant: "Use [CODE_zz9zz]." }));
    expect(await sendChat([{ role: "user", content: CODE_TEXT }])).toMatchObject({ [PRIVACY_REFUSED]: true });
    expect(await sendChatCompletions({ messages: [{ role: "system", content: "system_prompt_agent", user_reminders_json: "{" }] }))
      .toMatchObject({ [PRIVACY_REFUSED]: true });
    const lines = log.mock.calls.filter(([message]) => /privacy filter/i.test(message));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.filter(([, level]) => level !== "debug")).toEqual([]);
  });

  it("sends nothing without the account key, and gives a plain error a queue retries, not a privacy stop", async () => {
    // Signed out, or signed in before the background made the account's key.
    const fetchMock = stubFetch(json(200, { assistant: "ok" }));
    singleLoop.mockRejectedValueOnce(Object.assign(new Error("no key"), { code: "noKey" }));
    const result = await sendChat([{ role: "user", content: CODE_TEXT }]);
    expect(result).toMatchObject({ code: "noKey" });
    expect(result.err).toBeTruthy();
    expect(PRIVACY_REFUSED in result).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses with AI turned off before the filter reads the request", async () => {
    const fetchMock = stubFetch(json(200, { assistant: "ok" }));
    assertAiBackendAllowed.mockRejectedValueOnce(new Error("AI is turned off"));
    await expect(sendChatCompletions({ messages: [{ role: "system", content: "system_prompt_agent", user_reminders_json: "{" }] }))
      .rejects.toThrow("AI is turned off");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("the answer", () => {
  it("comes with its stored forms: encoded with the request's entries when flagged, its text with none when not", async () => {
    const fetchMock = stubFetch(async () => json(200, { assistant: ` Use ${sentCode(fetchMock)}. `, refined_kb: `- ${sentCode(fetchMock)}\n`,
      thinking: `Saw ${sentCode(fetchMock)}.` }));
    const flagged = await sendChat([{ role: "user", content: CODE_TEXT }]);
    const token = sentCode(fetchMock);
    const id = token.slice("[CODE_".length, -1);
    expect(flagged.assistant).toBe("Use 482193.");
    expect(flagged.assistant_encoded).toEqual({ text: `Use ${token}.`, values: [{ kind: "CODE", id, value: "482193" }] });
    expect(flagged.refined_kb).toBe("- 482193\n");
    expect(flagged.refined_kb_encoded).toEqual({ text: `- ${token}\n`, values: [{ kind: "CODE", id, value: "482193" }] });
    expect(flagged.thinking).toBe("Saw 482193.");
    expect(flagged.thinking_encoded).toEqual({ text: `Saw ${token}.`, values: [{ kind: "CODE", id, value: "482193" }] });

    stubFetch(json(200, { assistant: " ok ", refined_kb: "- plain\n", thinking: "A greeting." }));
    const plain = await sendChat([{ role: "user", content: "hello" }]);
    expect(plain.assistant_encoded).toEqual({ text: "ok", values: [] });
    expect(plain.refined_kb_encoded).toEqual({ text: "- plain\n", values: [] });
    expect(plain.thinking_encoded).toEqual({ text: "A greeting.", values: [] });
  });

  it("comes back with its real values, its thinking too; an unknown tag refuses it", async () => {
    let fetchMock = stubFetch(async () => json(200, { assistant: `Use ${sentCode(fetchMock)}.`, thinking: `Saw ${sentCode(fetchMock)}`, refined_kb: `- ${sentCode(fetchMock)}` }));
    const restored = await sendChatCompletions({ messages: [{ role: "user", content: CODE_TEXT }] }, null, null, true);
    expect(restored).toMatchObject({ assistant: "Use 482193.", thinking: "Saw 482193", refined_kb: "- 482193" });
    expect(setThink).toHaveBeenLastCalledWith("Saw 482193");
    // The form stored: its id in place, the entry beside it.
    const id = sentCode(fetchMock);
    expect(restored.thinking_encoded).toEqual({ text: `Saw ${id}`, values: [{ kind: "CODE", id: id.slice(6, -1), value: "482193" }] });

    fetchMock = stubFetch(json(200, { assistant: "Use [CODE_zz9zz].", thinking: "about [CODE_zz9zz]" }));
    const refused = await sendChatCompletions({ messages: [{ role: "user", content: CODE_TEXT }] }, null, null, true);
    expect(refused).toMatchObject({ [PRIVACY_REFUSED]: true });
    expect(refused.err).toContain("unresolvedAnswer");
  });

  it("drops an unresolved thinking or error text, and restores a server error line", async () => {
    let fetchMock = stubFetch(async () => json(200, { assistant: "fine", thinking: "about [CODE_zz9zz]" }));
    const answer = await sendChatCompletions({ messages: [{ role: "user", content: CODE_TEXT }] }, null, null, true);
    expect(answer.assistant).toBe("fine");
    expect("thinking" in answer).toBe(false);
    // The form that is stored and sent back keeps it whole.
    expect(answer.thinking_encoded).toEqual({ text: "about [CODE_zz9zz]", values: [] });

    fetchMock = stubFetch(async () => json(200, { error: `failed on ${sentCode(fetchMock)}` }));
    expect((await sendChatCompletions({ messages: [{ role: "user", content: CODE_TEXT }] }, null, null, true)).err)
      .toBe("Server error: failed on 482193");
    stubFetch(json(200, { error: "failed on [CODE_zz9zz]" }));
    expect((await sendChatCompletions({ messages: [{ role: "user", content: CODE_TEXT }] }, null, null, true)).err)
      .toBe("Server error: the error text was withheld");
  });

  it("restores an error detail beside an answer, and drops one that does not resolve", async () => {
    let fetchMock = stubFetch(async () => json(200, { assistant: "ok", error_detail: `quota for ${sentCode(fetchMock)}` }));
    expect((await sendChatCompletions({ messages: [{ role: "user", content: CODE_TEXT }] }, null, null, true)).error_detail)
      .toBe("quota for 482193");
    stubFetch(json(200, { assistant: "ok", error_detail: "quota for [CODE_zz9zz]" }));
    const dropped = await sendChatCompletions({ messages: [{ role: "user", content: CODE_TEXT }] }, null, null, true);
    expect(dropped.assistant).toBe("ok");
    expect("error_detail" in dropped).toBe(false);
  });

  it("reads an unflagged answer as today, placeholder-shaped text included", async () => {
    stubFetch(json(200, { assistant: "See [CODE_1].", thinking: "about [CODE_1]", error_detail: "[CODE_1]" }));
    expect(await sendChatCompletions({ messages: [{ role: "user", content: "hello" }] }, null, null, true))
      .toMatchObject({ assistant: "See [CODE_1].", thinking: "about [CODE_1]", error_detail: "[CODE_1]" });
    stubFetch(json(200, { error: "failed on [CODE_1]" }));
    expect((await sendChatCompletions({ messages: [{ role: "user", content: "hello" }] }, null, null, true)).err)
      .toBe("Server error: failed on [CODE_1]");
  });

  it("shows a status label restored while the stream runs, and never one that does not resolve", async () => {
    const shown = [];
    const started = [];
    window._tabmailStatusCallback = (text) => shown.push(text);
    window.onServerToolExecutionsStarted = (executions) => started.push(executions[0].display_label);
    const fetchMock = stubFetch(async () => sse([
      ["tool_started", { execution_id: "e1", display_label: `Checking ${sentCode(fetchMock)}`, tool_name: "web_search" }],
      ["tool_started", { execution_id: "e2", display_label: "Checking [CODE_zz9zz]", tool_name: "web_search" }],
      ["final", { assistant: "ok" }],
    ]));
    await sendChatCompletions({ messages: [{ role: "user", content: CODE_TEXT }] }, null, null, true);
    expect(started).toEqual(["Checking 482193", undefined]);
    expect(shown.filter((text) => text !== "")).toEqual(["Checking 482193"]);
  });

  it("shows a failed tool's error restored, and never one that does not resolve", async () => {
    const statuses = [];
    window.onServerToolExecutionStatus = (status) => statuses.push(status.error);
    const fetchMock = stubFetch(async () => sse([
      ["tool_started", { execution_id: "e1", display_label: "Searching", tool_name: "web_search" }],
      ["tool_failed", { execution_id: "e1", display_label: "Searching", error: `no page for ${sentCode(fetchMock)}` }],
      ["tool_started", { execution_id: "e2", display_label: "Searching", tool_name: "web_search" }],
      ["tool_failed", { execution_id: "e2", display_label: "Searching", error: "no page for [CODE_zz9zz]" }],
      ["final", { assistant: "ok" }],
    ]));
    try {
      await sendChatCompletions({ messages: [{ role: "user", content: CODE_TEXT }] }, null, null, true);
    } finally {
      delete window.onServerToolExecutionStatus;
    }
    expect(statuses).toEqual(["no page for 482193", undefined]);
  });

  // A label quotes the tool's query and an error what the tool was asked for, both restored on the device: the stream's
  // log lines name the tool and its execution, never the label or the error.
  it("logs neither a tool's label nor its error, which the chat window still shows restored", async () => {
    const { log } = await import("../agent/modules/utils.js");
    const started = [];
    const statuses = [];
    window.onServerToolExecutionsStarted = (executions) => started.push(executions[0].display_label);
    window.onServerToolExecutionStatus = (status) => statuses.push(status.error);
    const fetchMock = stubFetch(async () => sse([
      ["tool_started", { execution_id: "e1", display_label: `Searching the web: quillfeather ${sentCode(fetchMock)}`, tool_name: "web_search" }],
      ["tool_completed", { execution_id: "e1", display_label: `Searching the web: quillfeather ${sentCode(fetchMock)}`, tool_name: "web_search", elapsed_ms: 5, success: true }],
      ["tool_started", { execution_id: "e2", display_label: "Searching the web: quillfeather", tool_name: "web_search" }],
      ["tool_failed", { execution_id: "e2", display_label: "Searching the web: quillfeather", tool_name: "web_search", error: `no page for quillfeather ${sentCode(fetchMock)}` }],
      ["final", { assistant: "ok" }],
    ]));
    log.mockClear();
    try {
      await sendChatCompletions({ messages: [{ role: "user", content: CODE_TEXT }] }, null, null, true);
    } finally {
      delete window.onServerToolExecutionStatus;
    }
    // Non-vacuous: the window got both restored, and the stream logged each event by its tool.
    expect(started).toEqual(["Searching the web: quillfeather 482193", "Searching the web: quillfeather"]);
    expect(statuses.filter(Boolean)).toEqual(["no page for quillfeather 482193"]);
    const logged = log.mock.calls.map(([message]) => String(message));
    expect(logged.filter((message) => message.includes("web_search (e"))).toHaveLength(4);
    expect(logged.filter((message) => /quillfeather|482193|CODE_/.test(message))).toEqual([]);
  });

  it("shows an unflagged label as today", async () => {
    const started = [];
    window.onServerToolExecutionsStarted = (executions) => started.push(executions[0].display_label);
    stubFetch(sse([["tool_started", { execution_id: "e1", display_label: "Checking [CODE_1]" }], ["final", { assistant: "ok" }]]));
    await sendChatCompletions({ messages: [{ role: "user", content: "hello" }] }, null, null, true);
    expect(started).toEqual(["Checking [CODE_1]"]);
  });
});

describe("the streamed answer", () => {
  it("comes back with its real values; an unknown tag is a stop, not a lost connection", async () => {
    let fetchMock = stubFetch(async () => sse([["final", { assistant: `Use ${sentCode(fetchMock)}.`, thinking: `Saw ${sentCode(fetchMock)}` }]]));
    expect(await sendChatCompletions({ messages: [{ role: "user", content: CODE_TEXT }] }, null, null, true))
      .toMatchObject({ assistant: "Use 482193.", thinking: "Saw 482193" });
    expect(setThink).toHaveBeenLastCalledWith("Saw 482193");

    stubFetch(sse([["final", { assistant: "Use [CODE_zz9zz]." }]]));
    const refused = await sendChatCompletions({ messages: [{ role: "user", content: CODE_TEXT }] }, null, null, true);
    expect(refused).toMatchObject({ [PRIVACY_REFUSED]: true });
    expect(refused.connection_lost).toBeUndefined();
  });

  it("restores a streamed error line, or withholds it", async () => {
    let fetchMock = stubFetch(async () => sse([["error", { error: `failed on ${sentCode(fetchMock)}` }]]));
    expect((await sendChatCompletions({ messages: [{ role: "user", content: CODE_TEXT }] }, null, null, true)).err)
      .toBe("Server error: failed on 482193");
    stubFetch(sse([["error", { error: "failed on [CODE_zz9zz]" }]]));
    expect((await sendChatCompletions({ messages: [{ role: "user", content: CODE_TEXT }] }, null, null, true)).err)
      .toBe("Server error: the error text was withheld");
  });

  it("sends round one's texts on the next streamed tool round and restores its answer with the same loop", async () => {
    const fetchMock = stubFetch(
      sse([["final", { tool_calls: [{ id: "c1", function: { name: "date_to_day", arguments: "{}" } }], conversation_state: {} }]]),
      async () => sse([["final", { assistant: `Got ${sentCode(fetchMock)}` }]]),
    );
    const onToolExecution = vi.fn(async () => [{ call_id: "c1", output: "{}" }]);
    const result = await sendChatCompletions({ messages: [{ role: "user", content: CODE_TEXT }] }, null, onToolExecution, true);
    expect(result.assistant).toBe("Got 482193");
    const sent = bodies(fetchMock);
    expect(sent).toHaveLength(2);
    expect(sent[1].messages).toEqual(sent[0].messages);
    expect(sent[1][FLAG_KEY]).toBe(true);
  });

  it("resends round one's texts after signing in again", async () => {
    const fetchMock = stubFetch(json(401, {}), async () => json(200, { assistant: `Use ${sentCode(fetchMock)}.` }));
    const result = await sendChatCompletions({ messages: [{ role: "user", content: CODE_TEXT }] }, null, null, true);
    expect(result.assistant).toBe("Use 482193.");
    const sent = bodies(fetchMock);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[1][FLAG_KEY]).toBe(true);
  });
});

describe("through sendChat", () => {
  it("refuses a fullwidth tag the request did not carry", async () => {
    stubFetch(json(200, { assistant: "See \u3010CODE_zz9zz\u3011." }));
    expect(await sendChat([{ role: "user", content: CODE_TEXT }])).toMatchObject({ [PRIVACY_REFUSED]: true });
  });

  // A carried token written in fullwidth brackets fails, so no token ever shows after normalization,
  // in both bracket pairs: `［` `］` by NFKC, `【` `】` only by normalizeUnicode's own replacements.
  it.each([["\uff3b", "\uff3d"], ["\u3010", "\u3011"]])("fails a carried token in %s %s brackets", async (open, close) => {
    const fetchMock = stubFetch(async () => json(200, { assistant: `See ${open}${sentCode(fetchMock).slice(1, -1)}${close}.` }));
    expect(await sendChat([{ role: "user", content: CODE_TEXT }])).toMatchObject({ [PRIVACY_REFUSED]: true });
  });

  // The positive control beside it: a token-shaped literal the user quoted in either bracket pair travels as a TEXT
  // placeholder, and an answer echoing it is not failed; it shows the quote as today's normalizer shows it.
  it.each([["\uff3b", "\uff3d"], ["\u3010", "\u3011"]])("shows a quoted literal in %s %s brackets that the answer echoes", async (open, close) => {
    const literal = `${open}CODE_a1b2c${close}`;
    const fetchMock = stubFetch(async () => json(200, {
      assistant: `You wrote ${JSON.stringify(bodies(fetchMock)[0].messages).match(/\[TEXT_[a-z0-9]+\]/)[0]}.`,
    }));
    const result = await sendChat([{ role: "user", content: `Please quote ${literal} back to me.` }]);
    expect(result[PRIVACY_REFUSED]).toBeUndefined();
    expect(result.assistant).toBe("You wrote [CODE_a1b2c].");
    const wire = JSON.stringify(bodies(fetchMock));
    expect(wire).toMatch(/\[TEXT_[a-z0-9]+\]/);
    expect(wire).not.toContain("CODE_a1b2c");
    expect(bodies(fetchMock)[0][FLAG_KEY]).toBe(true);
  });

  it("normalizes an unflagged answer as before", async () => {
    stubFetch(json(200, { assistant: "– first\n– second " }));
    expect((await sendChat([{ role: "user", content: "hello" }])).assistant).toBe("- first\n- second");
  });

  it("reads an unflagged answer as today with either reader, placeholder-shaped text included", async () => {
    stubFetch(json(200, { assistant: "See [CODE_1]." }));
    expect((await sendChat([{ role: "user", content: "hello" }])).assistant).toBe("See [CODE_1].");
    stubFetch(json(200, { assistant: '{"action": "reply", "why": "[CODE_1]"}' }));
    expect((await sendChat([{ role: "system", content: "system_prompt_action", body: "hello" }], { privacyReader: FENCED_JSON_READER })).assistant)
      .toBe('{"action": "reply", "why": "[CODE_1]"}');
  });

  // The model-form answer is normalized, then decoded, then restored: a JSON escape of a compatibility character keeps
  // its character, and a restored value is never normalized again. Each stored result equals the reader's result on the
  // same answer written with the real value.
  const summaryOf = async (body, answerFor) => {
    const fetchMock = stubFetch(async () => json(200, { assistant: answerFor(JSON.stringify(bodies(fetchMock)[0])) }));
    const resp = await sendChat([{ role: "system", content: "system_prompt_summary", body }], { privacyReader: STRUCTURED_JSON_READER });
    // The request is JSON, so a value holding a quote or a backslash is on the wire escaped: check both spellings.
    const sent = JSON.stringify(bodies(fetchMock));
    for (const form of [body.slice(-6), JSON.stringify(body.slice(-6)).slice(1, -1)]) expect(sent).not.toContain(form);
    return processSummaryJson(resp.assistant);
  };
  const realValueSummary = (text) => processSummaryJson(normalizeUnicode(text.trim()));

  it("restores a 2.0.0 summary's strings after the reader's parse, a password holding quote and backslash beside an escaped fullwidth quote", async () => {
    const password = 'Xk7"q\\9';
    const answer = (value) => `{"summary": "Sign in with ${value} \\uff02now\\uff02", "todos": ["Use ${value}"], "reminder": null}`;
    const stored = await summaryOf(`Password: ${password}`, (sent) => answer(sent.match(/\[PASSWORD_[a-z0-9]+\]/)[0]));
    const escaped = JSON.stringify(password).slice(1, -1);
    expect(stored).toEqual(realValueSummary(answer(escaped)));
    expect(stored.blurb).toBe(`Sign in with ${password} \uff02now\uff02`);
    expect(stored.todos).toBe(`• Use ${password}`);
  });

  it("restores a carried link with a fullwidth letter in its exact spelling", async () => {
    const link = "https://docs.example.com/\uff44raft?token=abc123";
    const answer = (value) => `{"summary": "Open ${value}", "todos": [], "reminder": null}`;
    const stored = await summaryOf(`Open ${link} now.`, (sent) => answer(sent.match(/\[LINK_[a-z0-9]+ [^\]]+\]/)[0]));
    expect(stored).toEqual(realValueSummary(answer(link.replace("\uff44", "\\uff44"))));
    expect(stored.blurb).toBe(`Open ${link}`);
  });

  it.each([["the structured", STRUCTURED_JSON_READER, (why) => `{"summary": "${why}", "todos": [], "reminder": null}`],
    ["the fenced", FENCED_JSON_READER, (why) => `{"action": "reply", "why": "${why}"}`]])(
    "refuses a tag the request did not carry that only the normalizer makes, with %s reader", async (_name, reader, answer) => {
      stubFetch(json(200, { assistant: answer("See \u3010CODE_zz9zz\u3011") }));
      expect(await sendChat([{ role: "system", content: "system_prompt_summary", body: CODE_TEXT }], { privacyReader: reader }))
        .toMatchObject({ [PRIVACY_REFUSED]: true });
    });

  it("returns a stop and sends nothing when the config cannot be read", async () => {
    const fetchMock = stubFetch(json(200, { assistant: "ok" }));
    const broken = Object.assign(new Error("broken config"), { code: "invalidConfig" });
    singleLoop.mockRejectedValueOnce(broken);
    expect(await sendChat([{ role: "user", content: CODE_TEXT }])).toMatchObject({ [PRIVACY_REFUSED]: true });
    singleLoop.mockRejectedValueOnce(broken);
    const direct = await sendChatCompletions({ messages: [{ role: "user", content: CODE_TEXT }] });
    expect(direct).toMatchObject({ [PRIVACY_REFUSED]: true });
    expect(direct.err).toContain("invalidConfig");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // An action-rule patch is read by processJSONResponse after the fenced reader's restore: the stored patch equals the
  // reader's result on the same answer written with the real values, and an unflagged patch is read as today.
  const patchOf = async (rules, answerFor) => {
    const fetchMock = stubFetch(async () => json(200, { assistant: answerFor(JSON.stringify(bodies(fetchMock)[0])) }));
    const resp = await sendChat([{ role: "system", content: "system_prompt_action_refine", current_user_action_md: rules }], { privacyReader: FENCED_JSON_READER });
    return processJSONResponse(resp.assistant);
  };
  const realValuePatch = (text) => processJSONResponse(normalizeUnicode(text.trim()));

  it.each([['a quote', 'Pq4"z8'], ["a backslash", "Pq4\\z8"]])("restores an action-rule patch holding a password with %s, beside an escaped fullwidth quote", async (_name, password) => {
    const answer = (value) => `\`\`\`json\n{"patch": "ADD\\nReply when the code is ${value} \\uff02yes\\uff02"}\n\`\`\``;
    const patch = await patchOf(`- Password: ${password}`, (sent) => answer(sent.match(/\[PASSWORD_[a-z0-9]+\]/)[0]));
    expect(patch).toEqual(realValuePatch(answer(JSON.stringify(password).slice(1, -1))));
    expect(patch.patch).toBe(`ADD\nReply when the code is ${password} \uff02yes\uff02`);
  });

  it("restores an action-rule patch with a carried link holding a fullwidth letter, and reads an unflagged one as today", async () => {
    const link = "https://docs.example.com/\uff44raft?token=abc123";
    const answer = (value) => `{"patch": "ADD\\nArchive mail linking ${value}"}`;
    const patch = await patchOf(`- Archive ${link}`, (sent) => answer(sent.match(/\[LINK_[a-z0-9]+ [^\]]+\]/)[0]));
    expect(patch).toEqual(realValuePatch(answer(link.replace("\uff44", "\\uff44"))));
    expect(patch.patch).toBe(`ADD\nArchive mail linking ${link}`);

    expect(await patchOf("- Archive newsletters", () => '{"patch": "ADD\\nKeep [CODE_1]"}')).toEqual({ patch: "ADD\nKeep [CODE_1]" });
  });

  // The knowledge-base refine reads only `refined_kb`: restored when it resolves, a stop (which the refine treats as any
  // error: nothing stored) when it holds a tag the request did not carry.
  it("restores a knowledge-base refine's refined_kb, and stops one holding a tag the request did not carry", async () => {
    const refine = (answer) => {
      const fetchMock = stubFetch(async () => json(200, { assistant: "", refined_kb: answer(sentCode(fetchMock)) }));
      return sendChat([{ role: "system", content: "system_prompt_kb_refine", current_user_kb_md: "- Prefers mornings",
        chat_history: `[USER]: ${CODE_TEXT}`, current_time: "Monday", reminder_retention_days: 14, max_bullets: 40 }], { ignoreSemaphore: true });
    };
    expect((await refine((tag) => `- Prefers mornings\n- Code ${tag}`)).refined_kb).toBe("- Prefers mornings\n- Code 482193");
    expect(await refine(() => "- Code [CODE_zz9zz]")).toMatchObject({ [PRIVACY_REFUSED]: true });
  });

  it("keeps a cut-off action vote's label: an answer the reader cannot decode is restored as text", async () => {
    const fetchMock = stubFetch(async () => json(200, { assistant: `{"action": "reply", "why": "${sentCode(fetchMock)}` }));
    const resp = await sendChat([{ role: "system", content: "system_prompt_action", body: CODE_TEXT }], { privacyReader: FENCED_JSON_READER });
    expect(resp.assistant).toBe('{"action": "reply", "why": "482193');
    expect(processJSONResponse(resp.assistant)).toEqual({ message: resp.assistant });
  });

  // A JSON answer cut at the provider's limit inside a carried tag is read as text with the fragment dropped, as a text
  // answer is: the vote keeps its label and a cut summary is read as today (unreadable, asked for again), never a
  // privacy stop.
  it.each([
    ["a code, before its bracket", CODE_TEXT, CODE, 1],
    ["a link, inside its site", "Open https://docs.example.com/draft?token=abc123 now.", /\[LINK_[a-z0-9]+ [^\]]+\]/, 3],
  ])("reads a JSON answer cut inside a carried tag (%s) as text", async (_name, body, pattern, cut) => {
    const fetchMock = stubFetch(async () => {
      const tag = JSON.stringify(bodies(fetchMock)[0]).match(pattern)[0];
      return json(200, { assistant: `{"action": "reply", "why": "Send ${tag.slice(0, -cut)}` });
    });
    const resp = await sendChat([{ role: "system", content: "system_prompt_action", body }], { privacyReader: FENCED_JSON_READER });
    expect(resp[PRIVACY_REFUSED]).toBeUndefined();
    expect(resp.assistant).toBe('{"action": "reply", "why": "Send ');
    expect(resp.assistant.match(/"action"\s*:\s*"(\w+)"/)[1]).toBe("reply");
  });

  it("restores a fenced vote's strings and refuses an unknown tag inside it", async () => {
    let fetchMock = stubFetch(async () => json(200, { assistant: `\`\`\`json\n{"action": "reply", "why": "${sentCode(fetchMock)}"}\n\`\`\`` }));
    const resp = await sendChat([{ role: "system", content: "system_prompt_action", body: CODE_TEXT }], { privacyReader: FENCED_JSON_READER });
    expect(processJSONResponse(resp.assistant)).toEqual({ action: "reply", why: "482193" });

    fetchMock = stubFetch(json(200, { assistant: '{"action": "reply", "why": "[CODE_zz9zz]"}' }));
    expect(await sendChat([{ role: "system", content: "system_prompt_action", body: CODE_TEXT }], { privacyReader: FENCED_JSON_READER }))
      .toMatchObject({ [PRIVACY_REFUSED]: true });
  });
});

describe("the privacy stop memo", () => {
  it("forgets every stopped job when AI is turned back on, and only then", async () => {
    const { forgetPrivacyStopsOnAiReenabled, privacyRefusedJobs, _resetPrivacyRefusedJobs } = loopModule;
    const { PRIVACY_STORAGE_KEYS } = await import("../chat/modules/privacySettings.js");
    const key = PRIVACY_STORAGE_KEYS.optOutAllAi;
    _resetPrivacyRefusedJobs();
    privacyRefusedJobs.add("summary", "acct:/INBOX:a@example.com");
    for (const [changes, area] of [
      [{ [key]: { oldValue: false, newValue: true } }, "local"],
      [{ [key]: { oldValue: true, newValue: false } }, "sync"],
      [{ other: { oldValue: true, newValue: false } }, "local"],
    ]) {
      forgetPrivacyStopsOnAiReenabled(changes, area);
      expect(privacyRefusedJobs.has("summary", "acct:/INBOX:a@example.com")).toBe(true);
    }
    forgetPrivacyStopsOnAiReenabled({ [key]: { oldValue: true, newValue: false } }, "local");
    expect(privacyRefusedJobs.has("summary", "acct:/INBOX:a@example.com")).toBe(false);
  });

  it("is wired to storage changes in the background", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("../chat/background.js", import.meta.url), "utf8");
    expect(source).toContain("browser.storage.onChanged.addListener(forgetPrivacyStopsOnAiReenabled);");
  });
});

// Autocomplete (Thunderbird only): the caret is moved into the filtered draft, and a correction is offered only if its
// placeholders, read in order, are exactly the draft's.
describe("an autocomplete correction", () => {
  const DRAFT = "Your verification code is 482193 and your password is Xk7q9z, thanks";
  const request = (draft, caret) => [{ role: "system", content: "system_prompt_autocomplete_local",
    text_to_correct: draft, cursor_position: caret, subject: "Hello", related_to: ["a@example.com", "b@example.com"] }];
  const tagsOf = (text) => text.match(/\[[A-Z]+_[a-z0-9]+\]/g);

  it("moves the caret into the filtered draft: before a value, inside it to its placeholder's end, and after it", async () => {
    const code = DRAFT.indexOf("482193");
    for (const [caret, where] of [[code, "before"], [code + 3, "inside"], [code + 6, "after"], [DRAFT.length, "end"], [0, "start"]]) {
      const loop = await singleLoop(TEXT_READER);
      const [sent] = loop.prepare({ messages: request(DRAFT, caret) }).messages;
      const tag = tagsOf(sent.text_to_correct)[0];
      const tagStart = sent.text_to_correct.indexOf(tag);
      const expected = { before: tagStart, inside: tagStart + tag.length, after: tagStart + tag.length,
        end: sent.text_to_correct.length, start: 0 }[where];
      expect([where, sent.cursor_position]).toEqual([where, expected]);
    }
  });

  it("moves a caret given in UTF-16 units past an astral character", async () => {
    const draft = "\u{1F600} code is 482193 ok";
    const loop = await singleLoop(TEXT_READER);
    const [sent] = loop.prepare({ messages: request(draft, draft.length) }).messages;
    expect(sent.cursor_position).toBe(sent.text_to_correct.length);
    expect(sent.text_to_correct.startsWith("\u{1F600}")).toBe(true);
  });

  const correct = async (answerFor) => {
    const fetchMock = stubFetch(async () => json(200, { assistant: answerFor(bodies(fetchMock)[0].messages[0].text_to_correct) }));
    return sendChat(request(DRAFT, DRAFT.length), { ignoreSemaphore: true });
  };

  it("offers a correction that keeps the draft's placeholders in order, with their real values", async () => {
    const resp = await correct((sent) => sent.replace("thanks", "thanks!"));
    expect(resp.assistant).toBe(`${DRAFT}!`);
  });

  it.each([
    ["loses", (sent) => sent.replace(tagsOf(sent)[1], "it")],
    ["repeats", (sent) => `${sent} ${tagsOf(sent)[0]}`],
    ["swaps", (sent) => { const [a, b] = tagsOf(sent); return sent.replace(a, "\u0000").replace(b, a).replace("\u0000", b); }],
  ])("refuses a correction that %s a placeholder", async (_name, answerFor) => {
    const resp = await correct(answerFor);
    expect(resp).toMatchObject({ [PRIVACY_REFUSED]: true });
    expect(resp.err).toContain("correctionChanged");
  });

  it("gives back a draft's escaped personalized Markdown link and its code exactly, around the corrected words", async () => {
    const draft = "Read [the guide](https://docs.example.com/my\\_guide?token=Qw3rTy9abc) wiht code 482193.";
    const fetchMock = stubFetch(async () => json(200, { assistant: bodies(fetchMock)[0].messages[0].text_to_correct.replace("wiht", "with") }));
    const resp = await sendChat(request(draft, draft.length), { ignoreSemaphore: true });
    const sent = bodies(fetchMock)[0].messages[0].text_to_correct;
    expect(sent).not.toContain("Qw3rTy9abc");
    expect(sent).not.toContain("482193");
    expect(resp.assistant).toBe(draft.replace("wiht", "with"));
  });

  it("refuses a correction that adds a value another field carried to a draft holding none, and offers one that does not", async () => {
    const draft = "We test the pasdrogram.";
    const withSubject = [{ ...request(draft, 5)[0], subject: "Your verification code is 482193" }];
    let fetchMock = stubFetch(async () => json(200, {
      assistant: `We test the program ${tagsOf(bodies(fetchMock)[0].messages[0].subject)[0]}.` }));
    const added = await sendChat(withSubject, { ignoreSemaphore: true });
    expect(bodies(fetchMock)[0].messages[0].text_to_correct).toBe(draft);
    expect(added).toMatchObject({ [PRIVACY_REFUSED]: true });
    expect(added.err).toContain("correctionChanged");
    fetchMock = stubFetch(json(200, { assistant: "We test the program." }));
    expect((await sendChat(withSubject, { ignoreSemaphore: true })).assistant).toBe("We test the program.");
  });

  it("checks nothing on an unflagged draft, and nothing on a request with no draft", async () => {
    stubFetch(json(200, { assistant: "We test the [CODE_1] program." }));
    expect((await sendChat(request("We test the pasdrogram.", 5), { ignoreSemaphore: true })).assistant).toBe("We test the [CODE_1] program.");
    let fetchMock = stubFetch(async () => json(200, { assistant: `Sure, ${sentCode(fetchMock)} twice ${sentCode(fetchMock)}.` }));
    expect((await sendChat([{ role: "user", content: CODE_TEXT }])).assistant).toBe("Sure, 482193 twice 482193.");
  });
});

// A tool round: the calls prepared against what the chain carried, the round's recorder on every call, and the round's
// outputs split at their handles and filtered in one call before the next round is sent.
describe("a tool round", () => {
  const OPEN = "";
  const transports = [["JSON", json], ["streamed", (status, body) => sse([["final", body]])]];
  const toolMessages = (fetchMock, n = 1) => bodies(fetchMock)[n].conversation_state.harmony_messages.filter((m) => m.role === "tool");
  const callOf = (name, args) => ({ id: "c1", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } });
  const noErrorLogs = () => expect(log.mock.calls.filter(([, level]) => level === "error")).toEqual([]);

  it.each(transports)("filters a round's outputs with a recorded cut in one call and restores the answer (%s)", async (_name, reply) => {
    let fetchMock = stubFetch(
      reply(200, { tool_calls: [callOf("web_read", { url: "https://example.com/a" })], conversation_state: {} }),
      async () => reply(200, { assistant: `It says ${toolMessages(fetchMock)[0].content.match(CODE)[0]}.` }),
    );
    const onToolExecution = vi.fn(async (calls, _usage, { recorder }) => [{ call_id: calls[0].id, output: `Page:\n${recorder.cut("Your verification code is 771234. Thanks.", 1000)}` }]);
    const result = await sendChatCompletions({ messages: [{ role: "user", content: "Read the page." }] }, null, onToolExecution, true);
    const [tool] = toolMessages(fetchMock);
    expect(tool.tool_call_id).toBe("c1");
    expect(tool.content).toMatch(/^Page:\nYour verification code is \[CODE_[a-z0-9]+\]\. Thanks\.$/);
    expect(bodies(fetchMock)[0][FLAG_KEY]).toBeUndefined();
    expect(bodies(fetchMock)[1][FLAG_KEY]).toBe(true);
    expect(JSON.stringify(bodies(fetchMock))).not.toContain("771234");
    expect(JSON.stringify(bodies(fetchMock))).not.toContain(OPEN);
    expect(result.assistant).toBe("It says 771234.");
  });

  // Handles never outlive their round: each round gets a recorder of its own, so a second recording round in one turn is
  // filtered as the first was, never stopped for the first round's piece.
  it.each(transports)("gives each tool round a recorder of its own (%s)", async (_name, reply) => {
    let fetchMock = stubFetch(
      reply(200, { tool_calls: [callOf("web_read", { url: "https://example.com/a" })], conversation_state: {} }),
      reply(200, { tool_calls: [{ ...callOf("web_read", { url: "https://example.com/b" }), id: "c2" }], conversation_state: {} }),
      async () => reply(200, { assistant: `It says ${toolMessages(fetchMock, 2).at(-1).content.match(CODE)[0]}.` }),
    );
    const recorders = [];
    const onToolExecution = vi.fn(async (calls, _usage, { recorder }) => {
      recorders.push(recorder);
      const code = recorders.length === 1 ? "771234" : "482193";
      return [{ call_id: calls[0].id, output: `Page:\n${recorder.cut(`Your verification code is ${code}. Thanks.`, 1000)}` }];
    });
    const result = await sendChatCompletions({ messages: [{ role: "user", content: "Read both pages." }] }, null, onToolExecution, true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(recorders).toHaveLength(2);
    expect(recorders[1]).not.toBe(recorders[0]);
    expect(recorders[1].nonce).not.toBe(recorders[0].nonce);
    // Each request carries its round's tool message last.
    const tools = [toolMessages(fetchMock, 1).at(-1), toolMessages(fetchMock, 2).at(-1)];
    expect(tools.map((m) => m.tool_call_id)).toEqual(["c1", "c2"]);
    for (const tool of tools) expect(tool.content).toMatch(/^Page:\nYour verification code is \[CODE_[a-z0-9]+\]\. Thanks\.$/);
    expect(JSON.stringify(bodies(fetchMock))).not.toMatch(/771234|482193/);
    expect(result.assistant).toBe("It says 482193.");
  });

  // A search excerpt recorded as the search tools record it (the add-on's marks, its hit's sources) is aligned with its
  // source and filtered in the round's one call: no mark, no value, and a value the excerpt's edge cuts is not sent.
  it.each(transports)("filters a search excerpt recorded with the add-on's marks against its source (%s)", async (_name, reply) => {
    const { recordedExcerpt } = await import("../chat/modules/searchExcerpts.js");
    const fetchMock = stubFetch(
      reply(200, { tool_calls: [callOf("email_search", { query: "code" })], conversation_state: {} }),
      reply(200, { assistant: "ok" }),
    );
    const source = "Hello. Your verification code is 771234. Thanks.";
    await sendChatCompletions({ messages: [{ role: "user", content: "Find the code." }] }, null, async (calls, _usage, { recorder }) => [{
      call_id: calls[0].id,
      output: [
        `whole: ${recordedExcerpt(recorder, "\u2026verification \u0001code\u0002 is 771234. Thanks.", ["account1:/INBOX:a@example.com", source])}`,
        `edge: ${recordedExcerpt(recorder, "\u2026verification \u0001code\u0002 is 771\u2026", ["account1:/INBOX:a@example.com", source])}`,
        `unfound: ${recordedExcerpt(recorder, "\u2026a \u0001code\u0002 never written", [source])}`,
      ].join("\n"),
    }], true);
    const [tool] = toolMessages(fetchMock);
    expect(tool.content).toMatch(new RegExp([
      "^whole: \u2026verification code is \\[CODE_[a-z0-9]+\\]\\. Thanks\\.",
      "edge: \u2026verification \u2026",
      "unfound: \\(No preview for this result\\. Open it to read its text\\.\\)$",
    ].join("\n")));
    expect(tool.content).not.toMatch(/771|\u0001|\u0002/);
  });

  it.each(transports)("cuts a recorded text at its limit as the filter cuts it, never splitting a value (%s)", async (_name, reply) => {
    const fetchMock = stubFetch(
      reply(200, { tool_calls: [callOf("web_read", { url: "https://example.com/a" })], conversation_state: {} }),
      reply(200, { assistant: "ok" }),
    );
    const text = "Intro. Your verification code is 771234 and more text after it.";
    await sendChatCompletions({ messages: [{ role: "user", content: "Read." }] }, null,
      async (calls, _usage, { recorder }) => [{ call_id: "c1", output: recorder.cut(text, text.indexOf("771234") + 3) }], true);
    const [tool] = toolMessages(fetchMock);
    expect(tool.content).not.toContain("771");
    expect(tool.content.startsWith("Intro.")).toBe(true);
  });

  it.each(transports)("runs a flagged call with its arguments restored and keeps the call as written in the state (%s)", async (_name, reply) => {
    // The reasoning a provider signed, its signature and an opaque provider item go back exactly as they came.
    const assistantRecord = (code) => ({ role: "assistant", thinking: `Send ${code}, not 771234.`, thinkingSignature: "c2ln+/=",
      tool_calls: [{ ...callOf("email_compose", { body: `Use ${code}` }), extra_content: { openai: { reasoning: [{ type: "reasoning", encrypted_content: "ZW5j+/=" }] } } }] });
    let fetchMock = stubFetch(
      async () => reply(200, { tool_calls: [callOf("email_compose", { body: `Use ${sentCode(fetchMock)}`, count: 2 })],
        conversation_state: { harmony_messages: [assistantRecord(sentCode(fetchMock))] } }),
      reply(200, { assistant: "sent" }),
    );
    const onToolExecution = vi.fn(async (calls) => calls.map((call) => ({ call_id: call.id, output: "{\"ok\":true}" })));
    await sendChatCompletions({ messages: [{ role: "user", content: CODE_TEXT }] }, null, onToolExecution, true);
    const [[calls]] = onToolExecution.mock.calls;
    expect(JSON.parse(calls[0].function.arguments)).toEqual({ body: "Use 482193", count: 2 });
    expect(JSON.stringify(bodies(fetchMock)[1].conversation_state.harmony_messages[0])).toBe(JSON.stringify(assistantRecord(sentCode(fetchMock))));
    expect(JSON.stringify(bodies(fetchMock))).not.toContain("482193");
  });

  it.each(transports)("refuses a call that would open a hidden link, without running it, and runs the round's other calls (%s)", async (_name, reply) => {
    let fetchMock = stubFetch(
      async () => reply(200, { tool_calls: [
        { ...callOf("web_read", { url: `https://example.com/${sentCode(fetchMock)}` }), id: "c1" },
        { ...callOf("date_to_day", {}), id: "c2" },
      ], conversation_state: {} }),
      reply(200, { assistant: "ok" }),
    );
    const onToolExecution = vi.fn(async (calls) => calls.map((call) => ({ call_id: call.id, output: "Monday" })));
    await sendChatCompletions({ messages: [{ role: "user", content: CODE_TEXT }] }, null, onToolExecution, true);
    expect(onToolExecution.mock.calls[0][0].map((call) => call.id)).toEqual(["c2"]);
    expect(toolMessages(fetchMock).map((m) => [m.tool_call_id, m.content])).toEqual([
      ["c1", "This link is private to the user and cannot be opened."],
      ["c2", "Monday"],
    ]);
  });

  it.each(transports)("runs a forwarding call with its arguments restored for the device and in model form beside them (%s)", async (_name, reply) => {
    const args = (code) => ({ query: `plan ${code}`, category: code, sort: "newest" });
    let fetchMock = stubFetch(
      async () => reply(200, { tool_calls: [callOf("template_search", args(sentCode(fetchMock)))], conversation_state: {} }),
      reply(200, { assistant: "ok" }),
    );
    const onToolExecution = vi.fn(async (calls) => [{ call_id: calls[0].id, output: "none" }]);
    await sendChatCompletions({ messages: [{ role: "user", content: CODE_TEXT }] }, null, onToolExecution, true);
    const [[[call]]] = onToolExecution.mock.calls;
    expect(JSON.parse(call.function.arguments)).toEqual(args("482193"));
    expect(call.forwardedArguments).toEqual(args(sentCode(fetchMock)));
  });

  it.each(transports)("runs a flagged call with empty arguments as one with none, and sends an output-less result as {} (%s)", async (_name, reply) => {
    const fetchMock = stubFetch(
      reply(200, { tool_calls: [callOf("date_to_day", "  ")], conversation_state: {} }),
      reply(200, { assistant: "ok" }),
    );
    const onToolExecution = vi.fn(async (calls) => [{ call_id: calls[0].id, output: undefined }]);
    await sendChatCompletions({ messages: [{ role: "user", content: CODE_TEXT }] }, null, onToolExecution, true);
    expect(onToolExecution.mock.calls[0][0][0].function.arguments).toBe("{}");
    expect(toolMessages(fetchMock)[0].content).toBe("{}");
  });

  it.each(transports)("gives each run call's output to its own call, in the round's order, past a refused and a skipped call (%s)", async (_name, reply) => {
    let fetchMock = stubFetch(
      async () => reply(200, { tool_calls: [
        { ...callOf("date_to_day", {}), id: "c1" },
        { ...callOf("web_read", { url: `https://example.com/${sentCode(fetchMock)}` }), id: "c2" },
        { ...callOf("server_tool", {}), id: "c3" },
        { ...callOf("date_to_day", { date: "2026-01-02" }), id: "c4" },
      ], conversation_state: {} }),
      reply(200, { assistant: "ok" }),
    );
    // The executor answers in its own order and skips c3 (a server-side tool), as the chat executor does.
    const onToolExecution = vi.fn(async (calls) => calls.filter((call) => call.id !== "c3").reverse()
      .map((call) => ({ call_id: call.id, output: `out ${call.id}` })));
    await sendChatCompletions({ messages: [{ role: "user", content: CODE_TEXT }] }, null, onToolExecution, true);
    expect(onToolExecution.mock.calls[0][0].map((call) => call.id)).toEqual(["c1", "c3", "c4"]);
    expect(toolMessages(fetchMock).map((m) => [m.tool_call_id, m.content])).toEqual([
      ["c1", "out c1"],
      ["c2", "This link is private to the user and cannot be opened."],
      ["c4", "out c4"],
    ]);
  });

  it.each(transports)("runs an unflagged chain's call exactly as written (%s)", async (_name, reply) => {
    const call = callOf("email_search", "{\"query\": \"[CODE_zz9zz]\"}");
    stubFetch(reply(200, { tool_calls: [call], conversation_state: {} }), reply(200, { assistant: "ok" }));
    const onToolExecution = vi.fn(async (calls) => [{ call_id: calls[0].id, output: "none" }]);
    await sendChatCompletions({ messages: [{ role: "user", content: "Search." }] }, null, onToolExecution, true);
    expect(onToolExecution.mock.calls[0][0]).toEqual([call]);
  });

  it.each(transports)("stops the request before the next round when an output drops a recorded cut's handle (%s)", async (_name, reply) => {
    const fetchMock = stubFetch(reply(200, { tool_calls: [callOf("web_read", { url: "https://example.com/a" })], conversation_state: {} }));
    log.mockClear();
    const result = await sendChatCompletions({ messages: [{ role: "user", content: "Read." }] }, null, async (calls, _usage, { recorder }) => {
      recorder.cut("Your verification code is 771234.", 100);
      return [{ call_id: "c1", output: "Page: (nothing)" }];
    }, true);
    expect(result).toMatchObject({ [PRIVACY_REFUSED]: true });
    expect(result.err).toContain("toolRoundHandles");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    noErrorLogs();
  });

  it.each(transports)("reads a headless executor's JSON-string output as its text and encodes it again (%s)", async (_name, reply) => {
    const fetchMock = stubFetch(
      reply(200, { tool_calls: [callOf("web_read", { url: "https://example.com/a" })], conversation_state: {} }),
      reply(200, { assistant: "ok" }),
    );
    await sendChatCompletions({ messages: [{ role: "user", content: "Read." }] }, null, async (calls, _usage, { recorder }) =>
      [{ call_id: "c1", output: JSON.stringify(`Page "quoted": ${recorder.cut("Line one\nYour verification code is 771234.", 1000)}`) }], true);
    const decoded = JSON.parse(toolMessages(fetchMock)[0].content);
    expect(decoded).toMatch(/^Page "quoted": Line one\nYour verification code is \[CODE_[a-z0-9]+\]\.$/);
  });

  it.each(transports)("filters a JSON-string output with no handle as its decoded text (%s)", async (_name, reply) => {
    const fetchMock = stubFetch(
      reply(200, { tool_calls: [callOf("web_read", { url: "https://example.com/a" })], conversation_state: {} }),
      reply(200, { assistant: "ok" }),
    );
    await sendChatCompletions({ messages: [{ role: "user", content: CODE_TEXT }] }, null, async () =>
      [{ call_id: "c1", output: JSON.stringify("Note:\n\"Your verification code is 771234.\"") }], true);
    const content = toolMessages(fetchMock)[0].content;
    expect(JSON.parse(content)).toMatch(/^Note:\n"Your verification code is \[CODE_[a-z0-9]+\]\."$/);
    expect(content).not.toContain("771234");
  });
});


// A chain's scope: where its context comes from (a single request's, a job's, a chat session's, or the round of the
// chain whose tool started it), whether every request is flagged, and how a started chain continues.
const { PrivacyEngine } = await import("../agent/modules/privacyFilter/exchange.js");
const { PrivacyToolRound } = await import("../agent/modules/privacyFilter/toolRound.js");
const { boundConfig, config: testConfig, contextAtTheBound } = await import("./helpers/privacyFilter.js");

describe("a chain's scope", () => {
  const config = testConfig;
  const { PrivacyLoopScope, PrivacySessionContext, PrivacyToolLoop } = loopModule;
  const engine = new PrivacyEngine(config, TEST_KEY);
  const loopOn = (scope) => new PrivacyToolLoop(TEXT_READER, scope);
  const user = (content) => ({ role: "user", content });
  const codeOf = (messages) => JSON.stringify(messages).match(CODE)[0];
  const EARLIER = "Reminder: 771234 expires soon.";
  const LEARNS = "Your verification code is 771234.";

  it("flags every request of a continuing scope, and a single request's only when it carries a placeholder", () => {
    for (const [scope, flagged] of [
      [PrivacyLoopScope.single(engine), false],
      [PrivacyLoopScope.job(engine), true],
      [PrivacyLoopScope.session(new PrivacySessionContext(engine)), true],
      [PrivacyLoopScope.nested(null, engine), true],
    ]) {
      const loop = loopOn(scope);
      loop.prepare({ messages: [user("hello")] });
      expect(loop.flagged).toBe(flagged);
    }
  });

  it("gives a value one placeholder across a chat session's turns, and a fresh one to a new job", () => {
    const session = new PrivacySessionContext(engine);
    const first = codeOf(loopOn(PrivacyLoopScope.session(session)).prepare({ messages: [user(CODE_TEXT)] }).messages);
    const second = codeOf(loopOn(PrivacyLoopScope.session(session)).prepare({ messages: [user(`Again: ${CODE_TEXT}`)] }).messages);
    expect(second).toBe(first);
    const job = loopOn(PrivacyLoopScope.job(engine));
    job.prepare({ messages: [user(CODE_TEXT)] });
    expect(job.context).not.toBe(session.context);
  });

  it("filters a session's first round past the bound once more on a fresh session context", () => {
    const bounded = new PrivacyEngine(boundConfig(1, 393216), TEST_KEY);
    const session = new PrivacySessionContext(bounded);
    const full = contextAtTheBound(bounded.config, ["111111"]);
    session.context = full;
    const loop = loopOn(PrivacyLoopScope.session(session));
    expect(codeOf(loop.prepare({ messages: [user(CODE_TEXT)] }).messages)).toMatch(CODE);
    expect(session.context).not.toBe(full);
    expect(loop.context).toBe(session.context);
    // A job has no session to renew: the bound stops it.
    const job = loopOn({ ...PrivacyLoopScope.job(bounded), context: contextAtTheBound(bounded.config, ["111111"]) });
    expect(() => job.prepare({ messages: [user(CODE_TEXT)] })).toThrow(expect.objectContaining({ code: "contextBound" }));
  });

  it("stops a later round past the bound and renews the session's context, so its next turn starts fresh", () => {
    const bounded = new PrivacyEngine(boundConfig(1, 393216), TEST_KEY);
    const session = new PrivacySessionContext(bounded);
    const loop = loopOn(PrivacyLoopScope.session(session));
    loop.prepare({ messages: [user(CODE_TEXT)] });
    const used = session.context;
    const recorder = loop.recorder();
    expect(() => loop.round(["Your verification code is 771234."], recorder)).toThrow(expect.objectContaining({ code: "contextBound" }));
    expect(session.context).not.toBe(used);
  });

  it("gives a tool's own request the round's context and every text the chains around it sent", () => {
    const outer = loopOn(PrivacyLoopScope.job(engine));
    outer.prepare({ messages: [user(EARLIER)] });
    const round = outer.roundScope(new PrivacyToolRound(config));
    expect(round.context).toBe(outer.context);
    expect(round.sent).toEqual([EARLIER]);
    const nested = loopOn(PrivacyLoopScope.nested(round, engine));
    expect(nested.context).toBe(outer.context);
    // The nested request finds the value the outer chain sent bare: it stays in the shared context, so the outer chain's
    // next check fails.
    nested.prepare({ messages: [user(LEARNS)] });
    expect(() => outer.check()).toThrow(expect.objectContaining({ code: "frozenPrefix" }));
    expect(loopOn(PrivacyLoopScope.nested(round, engine)).roundScope(null).sent).toEqual([EARLIER]);
  });

  // An excerpt a nested request's tool round reads, whose source cues a value the outer chain sent bare: the value stays
  // in the shared context, so the outer chain's next check fails; with no outer texts on the scope (the control) the
  // value is not kept and the check passes.
  it("keeps a value a nested round's excerpt source cues when an enclosing chain sent it bare", () => {
    const marks = { open: "\u0001", close: "\u0002", ellipsis: "\u2026" };
    const checked = (scopeOf) => {
      const outer = loopOn(PrivacyLoopScope.job(engine));
      outer.prepare({ messages: [user(EARLIER)] });
      const nested = loopOn(scopeOf(outer.roundScope(new PrivacyToolRound(config))));
      nested.prepare({ messages: [user("Draft a reply.")] });
      const recorder = nested.recorder();
      const handle = recorder.excerpt("\u2026It \u0001expires\u0002 soon.", [`${LEARNS} It expires soon.`], marks, "(none)");
      expect(nested.round([handle], recorder)[0]).not.toContain("771234");
      return () => outer.check();
    };
    expect(checked((round) => PrivacyLoopScope.nested(round, engine))).toThrow(expect.objectContaining({ code: "frozenPrefix" }));
    expect(checked((round) => ({ ...PrivacyLoopScope.nested(round, engine), outer: [] }))).not.toThrow();
  });

  // A search excerpt of stored AI text (a memory row) recorded with the row's entries: its own ids are carried, as an
  // encoded text's are, and its sources are read with the same entries.
  describe("an excerpt with its row's entries", () => {
    const marks = { open: "\u0001", close: "\u0002", ellipsis: "\u2026" };
    const otherId = () => keyedIdOf(TEST_KEY.map((byte) => byte ^ 0x5a), "CODE", "482193", config.id);
    const keyedIdOf = (key, kind, value, idConfig) => keyed.keyedId(key, kind, value, idConfig);
    let keyed;
    beforeEach(async () => { keyed = await import("../agent/modules/privacyFilter/keyedId.js"); });
    /** One round of a single request's chain: `pieces(recorder, id)` written as one output, as the model reads it. */
    const roundOf = (pieces, first = "Find the code.") => {
      const loop = loopOn(PrivacyLoopScope.single(engine));
      loop.prepare({ messages: [user(first)] });
      const recorder = loop.recorder();
      return loop.round([pieces(recorder, otherId())], recorder)[0];
    };
    const row = (id) => `[USER]: what was it?\n\n[AGENT]: Your code is [CODE_${id}]. Thanks.`;

    it("carries the row's own id, and sends no value", () => {
      const out = roundOf((r, id) => r.excerpt(`\u2026Your \u0001code\u0002 is [CODE_${id}]. Thanks.`, [row(id)], marks, "(none)",
        [{ kind: "CODE", id, value: "482193" }]));
      expect(out).toBe(`\u2026Your code is [CODE_${otherId()}]. Thanks.`);
    });

    it("sends an id the row holds no entry for as a literal", () => {
      const out = roundOf((r, id) => r.excerpt(`\u2026Your \u0001code\u0002 is [CODE_${id}]. Thanks.`, [row(id)], marks, "(none)"));
      expect(out).not.toContain(`[CODE_${otherId()}]`);
      expect(out).toMatch(/is \[TEXT_[a-z0-9]+\]\. Thanks\.$/);
    });

    it("drops a token its edge cuts, whole", () => {
      const out = roundOf((r, id) => r.excerpt(`\u2026Your \u0001code\u0002 is [CODE_${id.slice(0, 4)}\u2026`, [row(id)], marks, "(none)",
        [{ kind: "CODE", id, value: "482193" }]));
      expect(out).not.toContain("[CODE_");
      expect(out).not.toContain(otherId().slice(0, 4));
      expect(out).not.toContain("482193");
    });

    it("carries nothing when withheld", () => {
      const out = roundOf((r, id) => r.excerpt("\u2026a \u0001code\u0002 never written", [row(id)], marks, "(none)",
        [{ kind: "CODE", id, value: "482193" }]));
      expect(out).toBe("(none)");
    });

    it("fails when its entry gives an id the chain holds another value for", () => {
      // The chain's first request sent 482193 bare, so its own id stands for it; the row says that id is another value.
      const loop = loopOn(PrivacyLoopScope.single(engine));
      const first = loop.prepare({ messages: [user(CODE_TEXT)] }).messages;
      const own = codeOf(first).slice("[CODE_".length, -1);
      const recorder = loop.recorder();
      const handle = recorder.excerpt(`\u2026Your \u0001code\u0002 is [CODE_${own}].`, [`Your code is [CODE_${own}].`], marks, "(none)",
        [{ kind: "CODE", id: own, value: "771234" }]);
      expect(() => loop.round([handle], recorder)).toThrow(expect.objectContaining({ code: "idConflict" }));
    });

    it("hides the carried value's bare repeat elsewhere in the call, as an encoded text's", () => {
      const entries = (id) => [{ kind: "CODE", id, value: "482193" }];
      const out = roundOf((r, id) => [
        r.excerpt(`\u2026Your \u0001code\u0002 is [CODE_${id}]. Thanks.`, [row(id)], marks, "(none)", entries(id)),
        "Elsewhere: 482193 again.",
      ].join("\n"));
      const [carried, repeat] = out.split("\n");
      expect(carried).toBe(`\u2026Your code is [CODE_${otherId()}]. Thanks.`);
      expect(repeat).toMatch(/^Elsewhere: \[CODE_[a-z0-9]+\] again\.$/);
      expect(roundOf((r, id) => [r.encoded(`It is [CODE_${id}].`, entries(id)), "Elsewhere: 482193 again."].join("\n")).split("\n")[1])
        .toBe(repeat);
    });
  });

  it("keeps a session's context when its first round stops for anything but the bound", async () => {
    // An engine whose filter fails every call with a stop other than the bound (two values under one id).
    const { PrivacyFilterError } = await import("../agent/modules/privacyFilter/config.js");
    const filter = Object.assign(Object.create(Object.getPrototypeOf(engine.filter)), engine.filter, {
      prepare() {
        throw new PrivacyFilterError("idConflict");
      },
    });
    const failing = Object.assign(Object.create(PrivacyEngine.prototype), engine, { filter });
    const session = new PrivacySessionContext(failing);
    const context = session.context;
    const loop = loopOn(PrivacyLoopScope.session(session));
    expect(() => loop.prepare({ messages: [user(CODE_TEXT)] })).toThrow(expect.objectContaining({ code: "idConflict" }));
    expect(session.context).toBe(context);
  });

  it("continues a started chain: held messages resent as sent, a handed-back record as it is, any other filtered as new", () => {
    const loop = loopOn(PrivacyLoopScope.job(engine));
    const roundOne = [{ role: "system", content: "system_prompt_agent" }, user(CODE_TEXT)];
    const first = loop.prepare({ messages: structuredClone(roundOne) }).messages;
    // A model-form record holds what the model wrote, here a raw value too: handed back, it is sent exactly as it is.
    const answer = loop.handBack({ role: "assistant", content: `Saved ${codeOf(first)}; Your verification code is 555123.`, tool_calls: [{ id: "c1" }] });
    const nudge = user("Also: Your verification code is 771234.");
    const second = loop.prepare({ messages: [...structuredClone(roundOne), answer, nudge] }).messages;
    expect(second.slice(0, 2)).toEqual(first);
    expect(second[2]).toEqual(answer);
    expect(loop.chain.sent).not.toContain(answer.content);
    expect(second[3].content).toMatch(/^Also: Your verification code is \[CODE_[a-z0-9]+\]\.$/);
    expect(loop.chain.sent).toContain(second[3].content);
    // The same messages again (a retry) are resent as held, with nothing filtered anew.
    const written = loop.written.size;
    expect(loop.prepare({ messages: [...structuredClone(roundOne), answer, nudge] }).messages).toEqual(second);
    expect(loop.written.size).toBe(written);
    // A held message changed, or missing, stops the chain.
    for (const messages of [[roundOne[0], user("other"), answer, nudge], roundOne]) {
      expect(() => loop.prepare({ messages })).toThrow(expect.objectContaining({ code: "startedChainChanged" }));
    }
  });

  it("stops a started chain whose held text sent bare a value another request on its session found since", () => {
    const session = new PrivacySessionContext(engine);
    const loop = loopOn(PrivacyLoopScope.session(session));
    loop.prepare({ messages: [user(EARLIER)] });
    loopOn(PrivacyLoopScope.session(session)).prepare({ messages: [user(LEARNS)] });
    expect(() => loop.prepare({ messages: [user(EARLIER), loop.handBack({ role: "assistant", content: "ok" })] }))
      .toThrow(expect.objectContaining({ code: "frozenPrefix" }));
  });

  it("continues a caller's chain across sendChat requests, and refuses one given a reader of its own beside the chain", async () => {
    const { sendChatLoop } = llm;
    const loop = sendChatLoop(PrivacyLoopScope.job(engine), TEXT_READER);
    const fetchMock = stubFetch(
      async () => json(200, { assistant: `Noted ${sentCode(fetchMock)}.` }),
      async () => json(200, { assistant: `Again ${sentCode(fetchMock)}.` }),
    );
    const roundOne = [{ role: "system", content: "system_prompt_agent" }, user(CODE_TEXT)];
    const first = await sendChat(structuredClone(roundOne), { privacyLoop: loop, ignoreSemaphore: true });
    expect(first.assistant).toBe("Noted 482193.");
    const answer = loop.handBack({ role: "assistant", content: `Noted ${sentCode(fetchMock)}.` });
    const second = await sendChat([...structuredClone(roundOne), answer, user("Thanks.")], { privacyLoop: loop, ignoreSemaphore: true });
    expect(second.assistant).toBe("Again 482193.");
    const [one, two] = bodies(fetchMock);
    expect(two.messages.slice(0, 2)).toEqual(one.messages);
    expect(two.messages[2]).toEqual(answer);
    expect(two.messages[3]).toEqual(user("Thanks."));
    expect(one[FLAG_KEY]).toBe(true);
    expect(two[FLAG_KEY]).toBe(true);
    // The chain's reader reads its answers: a request that also names a reader is refused, and nothing is sent.
    for (const privacyReader of [FENCED_JSON_READER, TEXT_READER]) {
      const refused = await sendChat([...structuredClone(roundOne), answer, user("Thanks.")], { privacyLoop: loop, ignoreSemaphore: true, privacyReader });
      expect(refused).toMatchObject({ [PRIVACY_REFUSED]: true, err: expect.stringContaining("readerConflict") });
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // A chain's answer is checked after sendChat's own normalize too: a tag the request did not carry that only the
  // normalizer makes is refused, while a carried one is restored (the control).
  it("refuses on a chain a tag the request did not carry that only sendChat's normalize makes", async () => {
    const { sendChatLoop } = llm;
    for (const [answer, expected] of [
      [() => "See \u3010CODE_zz9zz\u3011.", { [PRIVACY_REFUSED]: true }],
      [(fetchMock) => `See ${sentCode(fetchMock)}.`, { assistant: "See 482193." }],
    ]) {
      const fetchMock = stubFetch(async () => json(200, { assistant: answer(fetchMock) }));
      const loop = sendChatLoop(PrivacyLoopScope.job(engine), TEXT_READER);
      expect(await sendChat([user(CODE_TEXT)], { privacyLoop: loop, ignoreSemaphore: true })).toMatchObject(expected);
    }
  });

  it("starts a job's chain of its own through sendChat's scope, and sends nothing when the config cannot be read", async () => {
    const { bundledEngine } = loopModule;
    const fetchMock = stubFetch(async () => json(200, { assistant: `Noted ${sentCode(fetchMock)}.` }));
    const result = await sendChat([user(CODE_TEXT)], { privacyScope: (e) => PrivacyLoopScope.job(e), ignoreSemaphore: true });
    expect(result.assistant).toBe("Noted 482193.");
    expect(bodies(fetchMock)[0][FLAG_KEY]).toBe(true);
    expect(JSON.stringify(bodies(fetchMock))).not.toContain("482193");
    bundledEngine.mockRejectedValueOnce(Object.assign(new Error("broken config"), { code: "invalidConfig" }));
    expect(await sendChat([user(CODE_TEXT)], { privacyScope: (e) => PrivacyLoopScope.job(e), ignoreSemaphore: true }))
      .toMatchObject({ [PRIVACY_REFUSED]: true, err: expect.stringContaining("invalidConfig") });
    // A started chain reads on its own scope: a request given one beside it is refused.
    const loop = llm.sendChatLoop(PrivacyLoopScope.job(engine), TEXT_READER);
    expect(await sendChat([user(CODE_TEXT)], { privacyLoop: loop, privacyScope: (e) => PrivacyLoopScope.job(e), ignoreSemaphore: true }))
      .toMatchObject({ [PRIVACY_REFUSED]: true, err: expect.stringContaining("readerConflict") });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // A job's chain reads its answer with the caller's reader: a JSON answer is restored after the reader's parse, so a
  // password holding a quote and a backslash stays valid JSON (the text reader, the control, breaks it).
  it.each([
    ["the structured", STRUCTURED_JSON_READER, (tag) => `{"body": "use ${tag}"}`],
    ["the fenced", FENCED_JSON_READER, (tag) => "```json\n" + `{"action": "reply", "why": "use ${tag}"}` + "\n```"],
  ])("reads a job's answer through sendChat's scope with %s reader", async (_name, reader, answer) => {
    const password = 'Qv8"Tn3\\w2';
    const results = [];
    for (const privacyReader of [reader, null]) {
      const fetchMock = stubFetch(async () => json(200, {
        assistant: answer(JSON.stringify(bodies(fetchMock)[0].messages).match(/\[PASSWORD_[a-z0-9]+\]/)[0]),
      }));
      results.push(await sendChat([user(`Password: ${password}`)], { privacyScope: (e) => PrivacyLoopScope.job(e), privacyReader, ignoreSemaphore: true }));
      expect(JSON.stringify(bodies(fetchMock))).not.toContain("Qv8");
    }
    const realValue = answer(JSON.stringify(password).slice(1, -1));
    expect(reader.read(results[0].assistant)).toEqual(reader.read(realValue));
    expect(reader.read(realValue)).not.toBeNull();
    expect(reader.read(results[1].assistant)).toBeNull();
  });

  it("gives a request a tool makes through sendChat the calling round's placeholders", async () => {
    const outer = loopOn(PrivacyLoopScope.job(engine));
    const outerCode = codeOf(outer.prepare({ messages: [user(CODE_TEXT)] }).messages);
    const round = outer.roundScope(outer.recorder());
    const sent = [];
    for (const privacyScope of [(e) => PrivacyLoopScope.nested(round, e), (e) => PrivacyLoopScope.nested(null, e)]) {
      const fetchMock = stubFetch(json(200, { assistant: "ok" }));
      await sendChat([user(`Draft: ${CODE_TEXT}`)], { privacyScope, ignoreSemaphore: true });
      sent.push(codeOf(bodies(fetchMock)[0].messages));
    }
    expect(sent[0]).toBe(outerCode);
    // With no round, the edit is a job of its own, on a fresh context: the same value takes the same keyed id there.
    expect(sent[1]).toBe(outerCode);
  });

  it("hands each tool round's executor the round's scope: its recorder, the chain's context and what it sent", async () => {
    const loop = loopOn(PrivacyLoopScope.job(engine));
    const rounds = [];
    stubFetch(
      json(200, { tool_calls: [{ id: "c1", type: "function", function: { name: "inbox_read", arguments: "{}" } }], conversation_state: {} }),
      json(200, { assistant: "ok" }),
    );
    await sendChatCompletions({ messages: [user(CODE_TEXT)] }, null, async (calls, _usage, round) => {
      rounds.push(round);
      return [{ call_id: calls[0].id, output: "none" }];
    }, true, loop);
    expect(rounds).toHaveLength(1);
    expect(rounds[0].recorder).toBeInstanceOf(PrivacyToolRound);
    expect(rounds[0].context).toBe(loop.context);
    expect(rounds[0].sent).toEqual(loop.chain.sent.slice(0, 1));
    expect(rounds[0].sent[0]).toMatch(/^Your verification code is \[CODE_[a-z0-9]+\]\.$/);
  });

  // A JSON answer on a chain is restored after the caller's parse, so a value holding a quote and a backslash stays
  // valid JSON; the same answer on a text chain is restored as text, which breaks the JSON (the control).
  it("restores a JSON answer on a JSON-reader chain after the caller's parse", async () => {
    const { sendChatLoop } = llm;
    const password = 'Qv8"Tn3\\w2';
    const answerOf = (fetchMock) => {
      const tag = JSON.stringify(bodies(fetchMock).at(-1).messages).match(/\[[A-Z]+_[a-z0-9]+\]/)[0];
      return json(200, { assistant: `{"note": "use ${tag}"}` });
    };
    const results = [];
    for (const reader of [FENCED_JSON_READER, TEXT_READER]) {
      const fetchMock = stubFetch(async () => answerOf(fetchMock));
      const loop = sendChatLoop(PrivacyLoopScope.job(engine), reader);
      results.push(await sendChat([user(`Password: ${password}`)], { privacyLoop: loop, ignoreSemaphore: true }));
      expect(JSON.stringify(bodies(fetchMock))).not.toContain("Qv8");
    }
    expect(JSON.parse(results[0].assistant)).toEqual({ note: `use ${password}` });
    expect(() => JSON.parse(results[1].assistant)).toThrow();
  });

  it("filters an appended message's packed and list fields as new text, keeping their structure", () => {
    const loop = loopOn(PrivacyLoopScope.job(engine));
    const roundOne = [user(CODE_TEXT)];
    loop.prepare({ messages: structuredClone(roundOne) });
    const dueDate = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const reminders = JSON.stringify([{ content: LEARNS, dueDate, source: "kb", uniqueId: 7, type: "reminder" }]);
    const appended = { role: "system", content: "system_prompt_agent", user_reminders_json: reminders, related_to: ["a@example.com", LEARNS] };
    const messages = [...structuredClone(roundOne), appended];
    const sent = loop.prepare({ messages: structuredClone(messages) }).messages;
    const [reminder] = JSON.parse(sent[1].user_reminders_json);
    expect(reminder).toEqual({ content: expect.stringMatching(/^Your verification code is \[CODE_[a-z0-9]+\]\.$/), dueDate, source: "kb", uniqueId: 7, type: "reminder" });
    expect(sent[1].user_reminders_json.indexOf('"content"')).toBeLessThan(sent[1].user_reminders_json.indexOf('"dueDate"'));
    expect(sent[1].related_to).toEqual(["a@example.com", expect.stringMatching(/^Your verification code is \[CODE_[a-z0-9]+\]\.$/)]);
    expect(JSON.stringify(sent)).not.toContain("771234");
    expect(loop.chain.sent).toEqual(expect.arrayContaining([reminder.content, sent[1].related_to[1]]));
    expect(loop.prepare({ messages: structuredClone(messages) }).messages).toEqual(sent);
  });

  it("keeps a session's context when a later round stops for anything but the bound, so its next turn hides the value", () => {
    const session = new PrivacySessionContext(engine);
    const loop = loopOn(PrivacyLoopScope.session(session));
    loop.prepare({ messages: [user(EARLIER)] });
    const context = session.context;
    expect(() => loop.round([LEARNS], loop.recorder())).toThrow(expect.objectContaining({ code: "frozenPrefix" }));
    expect(session.context).toBe(context);
    const next = loopOn(PrivacyLoopScope.session(session)).prepare({ messages: [user(EARLIER)] }).messages;
    expect(next[0].content).toMatch(/^Reminder: \[CODE_[a-z0-9]+\] expires soon\.$/);
  });

  it.each([
    ["throttle", () => json(429, { retry_after_seconds: 0.001 })],
    ["re-auth", () => json(401, { error: "expired" })],
  ])("checks the chain before a %s resend, and sends nothing more when it fails", async (_name, firstReply) => {
    const session = new PrivacySessionContext(engine);
    const loop = loopOn(PrivacyLoopScope.session(session));
    let resent = false;
    const fetchMock = stubFetch(
      async () => {
        // Another request on the same session finds the value this request sent bare, while this one waits.
        loopOn(PrivacyLoopScope.session(session)).prepare({ messages: [user(LEARNS)] });
        return firstReply();
      },
      async () => { resent = true; return json(200, { assistant: "ok" }); },
    );
    const result = await sendChatCompletions({ messages: [user(EARLIER)] }, null, null, true, loop);
    expect(result[PRIVACY_REFUSED]).toBe(true);
    expect(resent).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
