/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The privacy filter both ways, for every kind it writes: the value is hidden in every byte sent to the AI, and the
// placeholder the model writes back is the exact original wherever the add-on reads it.
//
// THE SYSTEM PROPERTIES pinned here, each for every kind in KINDS:
//  1. An answer, its thinking, its refined knowledge base, its error detail and a server error line come back exact.
//  2. Status texts the stream shows (a tool's label, a failed tool's error) and a streamed answer come back exact.
//  3. JSON answers read through their readers (summary, action-rule patch) hold the exact value after the caller's parse.
//  4. Each tool that gets restored arguments runs with the exact value (search terms, draft, reply and forward text,
//     events, tasks, reminders, knowledge base); a forwarding tool also gets the model's form; a device-URL tool
//     holding any placeholder is refused and not run.
//  5. A card-shaped memory timestamp the model copies from a search result reaches memory_read as the exact digits.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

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
const { sendChat, sendChatCompletions, processSummaryJson, processJSONResponse, FENCED_JSON_READER, STRUCTURED_JSON_READER, _testExports } =
  await import("../agent/modules/llm.js");
const { FLAG_KEY } = await import("../agent/modules/privacyLoop.js");
const { ROUND_TRIP_KINDS: KINDS, PLACEHOLDER } = await import("./helpers/privacyRoundTripKinds.js");

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function sse(events) {
  const body = events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function stubFetch(...responses) {
  const fetchMock = vi.fn(async () => {
    const next = responses.shift();
    if (typeof next === "function") return next();
    return next;
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const rawBodies = (fetchMock) => fetchMock.mock.calls.map(([, options]) => options.body);
const bodies = (fetchMock) => rawBodies(fetchMock).map((body) => JSON.parse(body));

/** The first placeholder the first request carried. */
const sentPlaceholder = (fetchMock) => rawBodies(fetchMock)[0].match(PLACEHOLDER)[0];

const escaped = (text) => JSON.stringify(text).slice(1, -1);

/** Checks the requests left with the value hidden behind a placeholder of its kind, flagged. */
function expectHidden(fetchMock, { kind, original }) {
  const raw = rawBodies(fetchMock);
  expect(raw.length).toBeGreaterThan(0);
  for (const body of raw) {
    for (const form of [original, escaped(original), escaped(escaped(original))]) expect(body).not.toContain(form);
  }
  expect(raw[0]).toContain(`[${kind}_`);
  expect(JSON.parse(raw[0])[FLAG_KEY]).toBe(true);
}

beforeEach(() => {
  _testExports.resetForbiddenBackoff();
  delete window._tabmailStatusCallback;
  delete window.onServerToolExecutionsStarted;
  delete window.onServerToolExecutionStatus;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each(KINDS)("a $name value", (row) => {
  const { text, original } = row;
  const ask = (onToolExecution = null) => sendChatCompletions({ messages: [{ role: "user", content: text }] }, null, onToolExecution, true);

  it("comes back exact in the answer, its thinking, the refined knowledge base and the error detail", async () => {
    const fetchMock = stubFetch(async () => {
      const p = sentPlaceholder(fetchMock);
      return json(200, { assistant: `Got ${p}.`, thinking: `Saw ${p}`, refined_kb: `- Note ${p}`, error_detail: `Quota for ${p}` });
    });
    const answer = await ask();
    expectHidden(fetchMock, row);
    expect(answer).toMatchObject({ assistant: `Got ${original}.`, thinking: `Saw ${original}`, refined_kb: `- Note ${original}`, error_detail: `Quota for ${original}` });
    expect(setThink).toHaveBeenLastCalledWith(`Saw ${original}`);
  });

  it("comes back exact in a server error line", async () => {
    const fetchMock = stubFetch(async () => json(200, { error: `failed on ${sentPlaceholder(fetchMock)}` }));
    const answer = await ask();
    expectHidden(fetchMock, row);
    expect(answer.err).toBe(`Server error: failed on ${original}`);
  });

  it("comes back exact in a streamed answer and in the status texts the stream shows", async () => {
    const started = [];
    const failed = [];
    window.onServerToolExecutionsStarted = (executions) => started.push(executions[0].display_label);
    window.onServerToolExecutionStatus = (status) => failed.push(status.error);
    const fetchMock = stubFetch(async () => {
      const p = sentPlaceholder(fetchMock);
      return sse([
        ["tool_started", { execution_id: "e1", display_label: `Looking up ${p}`, tool_name: "web_search" }],
        ["tool_failed", { execution_id: "e1", display_label: `Looking up ${p}`, error: `No page for ${p}` }],
        ["final", { assistant: `Yes, ${p}.` }],
      ]);
    });
    const answer = await ask();
    expectHidden(fetchMock, row);
    expect(answer.assistant).toBe(`Yes, ${original}.`);
    expect(started).toEqual([`Looking up ${original}`]);
    expect(failed).toEqual([`No page for ${original}`]);
  });

  it("comes back exact in a summary read through its JSON reader", async () => {
    const fetchMock = stubFetch(async () => {
      const p = sentPlaceholder(fetchMock);
      return json(200, { assistant: `{"summary": "About ${p}.", "todos": ["Use ${p}"], "reminder": null}` });
    });
    const resp = await sendChat([{ role: "system", content: "system_prompt_summary", body: text }], { privacyReader: STRUCTURED_JSON_READER });
    expectHidden(fetchMock, row);
    const summary = processSummaryJson(resp.assistant);
    // The blurb and each to-do are one line: the reader turns a line break into a space after the value is restored.
    const oneLine = original.replace(/\n/g, " ");
    expect(summary.blurb).toBe(`About ${oneLine}.`);
    expect(summary.todos).toBe(`• Use ${oneLine}`);
  });

  it("comes back exact in an action-rule patch read through its fenced JSON reader", async () => {
    const fetchMock = stubFetch(async () => json(200, {
      assistant: `\`\`\`json\n{"patch": "ADD\\nArchive mail with ${sentPlaceholder(fetchMock)}"}\n\`\`\``,
    }));
    const resp = await sendChat([{ role: "system", content: "system_prompt_action_refine", current_user_action_md: `- ${text}` }],
      { privacyReader: FENCED_JSON_READER });
    expectHidden(fetchMock, row);
    expect(processJSONResponse(resp.assistant).patch).toBe(`ADD\nArchive mail with ${original}`);
  });

  // The tools whose arguments are restored, each with an argument it reads.
  const RESTORED_TOOLS = [
    ["email_search", "query"], ["memory_search", "query"], ["email_compose", "body"], ["email_reply", "body"],
    ["email_forward", "body"], ["calendar_event_create", "title"], ["task_add", "title"], ["reminder_add", "text"],
    ["kb_add", "statement"],
  ];

  // The writing tools' text arguments, which they store in the model's form (the config's modelFormArguments).
  const FORWARDED_WRITES = [["kb_add", "statement"], ["reminder_add", "text"], ["task_add", "text"], ["task_edit", "text"]];

  it("runs each tool that gets restored arguments with the exact value, and refuses a link holding the placeholder without running it", async () => {
    let p = "";
    const fetchMock = stubFetch(
      async () => {
        p = sentPlaceholder(fetchMock);
        const call = (id, name, args) => ({ id, function: { name, arguments: JSON.stringify(args) } });
        return json(200, {
          tool_calls: [
            ...RESTORED_TOOLS.map(([name, key], i) => call(`c${i}`, name, { [key]: `About ${p} here` })),
            call("fwd", "template_search", { query: `About ${p} here` }),
            // The writing tools store their text in the model's form: it is forwarded beside the restored call.
            ...FORWARDED_WRITES.map(([name, key], i) => call(`w${i}`, name, { [key]: `About ${p} here` })),
            call("url-1", "web_read", { url: `https://example.com/p?q=${p}` }),
            call("url-2", "web_read", { url: p }),
          ],
          conversation_state: {},
        });
      },
      json(200, { assistant: "Done." }),
    );
    const onToolExecution = vi.fn(async (calls) => calls.map((call) => ({ call_id: call.id, output: "ok" })));
    await ask(onToolExecution);
    expectHidden(fetchMock, row);
    const ran = onToolExecution.mock.calls.flatMap(([calls]) => calls);
    for (const [name, key] of RESTORED_TOOLS) {
      const call = ran.find((c) => c.function.name === name);
      expect(call && JSON.parse(call.function.arguments)[key], name).toBe(`About ${original} here`);
    }
    const forwarding = ran.find((c) => c.function.name === "template_search");
    expect(JSON.parse(forwarding.function.arguments).query).toBe(`About ${original} here`);
    expect(forwarding.forwardedArguments.query).toBe(`About ${p} here`);
    // memory_search searches stored turns, which hold the value as its id: its query is forwarded as the model wrote it.
    const memory = ran.find((c) => c.function.name === "memory_search");
    expect(memory.forwardedArguments?.query).toBe(`About ${p} here`);
    for (const [name, key] of FORWARDED_WRITES) {
      const write = ran.filter((c) => c.function.name === name).find((c) => c.id.startsWith("w"));
      expect(JSON.parse(write.function.arguments)[key], name).toBe(`About ${original} here`);
      expect(write.forwardedArguments?.[key], name).toBe(`About ${p} here`);
    }
    expect(ran.some((c) => c.function.name === "web_read")).toBe(false);
    const results = bodies(fetchMock)[1].conversation_state.harmony_messages.filter((m) => m.role === "tool");
    const refusal = "This link is private to the user and cannot be opened.";
    expect(results.filter((m) => m.tool_call_id.startsWith("url-")).map((m) => m.content)).toEqual([refusal, refusal]);
  });
});

describe("a card-shaped memory timestamp", () => {
  const passesLuhn = (digits) => [...digits].reverse().reduce((sum, d, i) => {
    const n = Number(d) * (i % 2 === 1 ? 2 : 1);
    return sum + (n > 9 ? n - 9 : n);
  }, 0) % 10 === 0;

  it("reaches memory_read as the exact digits the search result held", async () => {
    let dateMs = Date.now() - 3 * 86_400_000;
    while (!passesLuhn(String(dateMs))) dateMs += 1;
    const digits = String(dateMs);
    let written = "";
    const toolMessages = (fetchMock, n) => bodies(fetchMock)[n].conversation_state.harmony_messages.filter((m) => m.role === "tool");
    const call = (id, name, args) => ({ id, function: { name, arguments: JSON.stringify(args) } });
    const fetchMock = stubFetch(
      json(200, { tool_calls: [call("c1", "memory_search", { query: "kinkajou" })], conversation_state: {} }),
      async () => {
        written = toolMessages(fetchMock, 1)[0].content.match(/\[CARD_[a-z0-9]+\]/)?.[0] ?? "";
        return json(200, { tool_calls: [call("c2", "memory_read", { timestamp: written, tolerance_minutes: 1 })], conversation_state: {} });
      },
      json(200, { assistant: "Done." }),
    );
    const onToolExecution = vi.fn(async (calls) => calls.map((c) => ({
      call_id: c.id,
      output: c.function.name === "memory_search" ? `1. [timestamp: ${digits}] kinkajou plan` : "kinkajou plan",
    })));
    await sendChatCompletions({ messages: [{ role: "user", content: "What was the kinkajou plan?" }] }, null, onToolExecution, true);
    expect(written).not.toBe("");
    expect(rawBodies(fetchMock).some((body) => body.includes(digits))).toBe(false);
    const read = onToolExecution.mock.calls.flatMap(([calls]) => calls).find((c) => c.function.name === "memory_read");
    expect(JSON.parse(read.function.arguments).timestamp).toBe(digits);
  });
});
