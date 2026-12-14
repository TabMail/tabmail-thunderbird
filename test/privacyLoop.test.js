/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The privacy loop in the add-on's one send function: what goes on the wire (filtered once per outermost call, the
// same bytes on every re-entry, flagged only when it carries a placeholder, the caller's objects untouched), what
// comes back (the answer and status texts restored, an unresolved one refused) and how a stop is returned.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../agent/modules/config.js", async (importOriginal) => ({
  ...(await importOriginal()),
  getBackendUrl: async () => "https://backend.example.com",
}));
vi.mock("../agent/modules/utils.js", async (importOriginal) => ({ ...(await importOriginal()), log: vi.fn() }));
vi.mock("../agent/modules/thinkBuffer.js", () => ({ setThink: vi.fn() }));
vi.mock("../chat/modules/privacySettings.js", () => ({ assertAiBackendAllowed: vi.fn() }));
vi.mock("../config/modules/webSearch.js", () => ({ getWebSearchEnabled: async () => false }));
vi.mock("../agent/modules/byokStorage.js", () => ({ buildByokPayload: async () => null }));
vi.mock("../chat/chat.js", () => ({ createNewAgentBubble: async () => ({ classList: { add() {} }, remove() {} }) }));
vi.mock("../chat/modules/helpers.js", () => ({ setBubbleText: vi.fn() }));
vi.mock("../agent/modules/supabaseAuth.js", () => ({
  getAccessToken: vi.fn(async () => "access-token"),
  isAuthError: (response) => response.status === 401 || response.status === 403,
  handleAuthError: vi.fn(async () => true),
}));

globalThis.window = globalThis.window || {};
globalThis.browser = {
  storage: {
    local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) },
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
    const reminders = JSON.stringify([{ content: CODE_TEXT, dueDate: "2030-01-02", source: "kb", uniqueId: 7, type: "reminder" }]);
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
    expect(reminder).toMatchObject({ dueDate: "2030-01-02", source: "kb", uniqueId: 7, type: "reminder" });
    expect(reminder.content).toMatch(CODE);
    expect(assistant.content).toMatch(/^system_prompt_summary said: Your verification code is \[CODE_[a-z0-9]+\]\.$/);
    expect(loop.flagged).toBe(true);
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
      const engine = await actual.bundledEngine();
      expect(fetchMock.mock.calls[0][0]).toBe("moz-extension://addon/agent/modules/privacyFilter/privacy-filter-config.json");
      expect(engine.config).toBeDefined();
      expect(await actual.bundledEngine()).toBe(engine);

      vi.resetModules();
      const broken = await vi.importActual("../agent/modules/privacyLoop.js");
      stubFetch(new Response("{}"));
      await expect(broken.bundledEngine()).rejects.toMatchObject({ code: "invalidConfig" });
    } finally {
      delete globalThis.browser.runtime.getURL;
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
});

describe("the answer", () => {
  it("comes back with its real values, its thinking too; an unknown tag refuses it", async () => {
    let fetchMock = stubFetch(async () => json(200, { assistant: `Use ${sentCode(fetchMock)}.`, thinking: `Saw ${sentCode(fetchMock)}`, refined_kb: `- ${sentCode(fetchMock)}` }));
    const restored = await sendChatCompletions({ messages: [{ role: "user", content: CODE_TEXT }] }, null, null, true);
    expect(restored).toMatchObject({ assistant: "Use 482193.", thinking: "Saw 482193", refined_kb: "- 482193" });
    expect(setThink).toHaveBeenLastCalledWith("Saw 482193");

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

    fetchMock = stubFetch(async () => json(200, { error: `failed on ${sentCode(fetchMock)}` }));
    expect((await sendChatCompletions({ messages: [{ role: "user", content: CODE_TEXT }] }, null, null, true)).err)
      .toBe("Server error: failed on 482193");
    stubFetch(json(200, { error: "failed on [CODE_zz9zz]" }));
    expect((await sendChatCompletions({ messages: [{ role: "user", content: CODE_TEXT }] }, null, null, true)).err)
      .toBe("Server error: the error text was withheld");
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

  it("normalizes an unflagged answer as before", async () => {
    stubFetch(json(200, { assistant: "– first\n– second " }));
    expect((await sendChat([{ role: "user", content: "hello" }])).assistant).toBe("- first\n- second");
  });

  it("restores a 2.0.0 summary's strings after the reader's parse, a password holding quote and backslash included", async () => {
    const password = 'Xk7"q\\9';
    const text = `Password: ${password}`;
    const fetchMock = stubFetch(async () => {
      const token = JSON.stringify(bodies(fetchMock)[0]).match(/\[PASSWORD_[a-z0-9]+\]/)[0];
      return json(200, { assistant: JSON.stringify({ blurb: `Sign in with ${token}`, detailed: "", todos: "", reminder: null }) });
    });
    const resp = await sendChat([{ role: "system", content: "system_prompt_summary", body: text }], { privacyReader: STRUCTURED_JSON_READER });
    const realValue = JSON.stringify({ blurb: `Sign in with ${password}`, detailed: "", todos: "", reminder: null });
    expect(processSummaryJson(resp.assistant)).toEqual(processSummaryJson(realValue));
    expect(JSON.stringify(bodies(fetchMock))).not.toContain("Xk7");
  });

  it("keeps a cut-off action vote's label: an answer the reader cannot decode is restored as text", async () => {
    const fetchMock = stubFetch(async () => json(200, { assistant: `{"action": "reply", "why": "${sentCode(fetchMock)}` }));
    const resp = await sendChat([{ role: "system", content: "system_prompt_action", body: CODE_TEXT }], { privacyReader: FENCED_JSON_READER });
    expect(resp.assistant).toBe('{"action": "reply", "why": "482193');
    expect(processJSONResponse(resp.assistant)).toEqual({ message: resp.assistant });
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
