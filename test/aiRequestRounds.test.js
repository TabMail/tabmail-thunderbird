/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// One AI request can take several rounds: the model asks for tools, the add-on runs them and sends the results. A
// round that fails is tried again on its own, so a tool that already ran never runs twice (#476), and every round uses
// the settings the request started with (#468).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../agent/modules/utils.js", () => ({ log: vi.fn(), normalizeUnicode: (t) => t, saveChatLog: vi.fn() }));
vi.mock("../agent/modules/thinkBuffer.js", () => ({ setThink: vi.fn() }));
vi.mock("../agent/modules/supabaseAuth.js", () => ({
  noTokenText: async (signInText) => signInText,
  getAccessToken: async () => "access-token",
  isAuthError: (response) => response.status === 401 || response.status === 403,
  handleAuthError: async () => null,
}));

const local = {};
const session = {};
const area = (store) => ({
  get: vi.fn(async (keys) => {
    if (keys === null || keys === undefined) return { ...store };
    if (typeof keys === "string" || Array.isArray(keys)) {
      return Object.fromEntries([keys].flat().filter((k) => k in store).map((k) => [k, store[k]]));
    }
    return Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, k in store ? store[k] : v]));
  }),
  set: vi.fn(async (values) => { Object.assign(store, values); }),
  remove: vi.fn(async (keys) => { for (const k of [keys].flat()) delete store[k]; }),
});
globalThis.window = globalThis.window || {};
globalThis.browser = {
  storage: { local: area(local), session: area(session), onChanged: { addListener: vi.fn() } },
  runtime: { getManifest: () => ({ version: "1.0.0" }) },
};

const { sendChat, sendChatCompletions, _testExports } = await import("../agent/modules/llm.js");
const { setPrivacyOptOutAllAiEnabled, PRIVACY_OPT_OUT_ERROR_MESSAGE } = await import("../chat/modules/privacySettings.js");

const JSON_ANSWER = (body) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
const STREAM_ANSWER = (body) =>
  new Response(`event: final\ndata: ${JSON.stringify(body)}\n\n`, { headers: { "Content-Type": "text/event-stream" } });
const FORMS = [["a plain answer", JSON_ANSWER], ["a streamed answer", STREAM_ANSWER]];

const toolCall = (id) => ({
  tool_calls: [{ id, type: "function", function: { name: "reminder_add", arguments: "{}" } }],
  conversation_state: { harmony_messages: [{ role: "assistant", content: `asks for ${id}` }] },
});
const dropped = () => { throw new TypeError("Failed to fetch"); };

// The bodies sent, and the server: one step per request, each returning a Response or throwing.
let sent;
function serve(steps) {
  sent = [];
  vi.stubGlobal("fetch", vi.fn(async (_url, { body }) => {
    sent.push(JSON.parse(body));
    if (sent.length > steps.length) throw new Error(`unexpected request ${sent.length}`);
    return steps[sent.length - 1]();
  }));
}

// The tool results a request carried, by call id: none is round one.
const resultsIn = (body) => (body.conversation_state?.harmony_messages ?? []).filter((m) => m.role === "tool").map((m) => m.tool_call_id);

const request = () => [{ role: "user", content: "Remind me tomorrow." }];
let ran;
const runTools = async (calls) => {
  ran.push(...calls.map((c) => c.id));
  return calls.map((c) => ({ call_id: c.id, output: JSON.stringify({ ok: true }) }));
};

/** Runs `promise` to its end on the fake clock (the waits between tries). */
async function ended(promise) {
  let done = false;
  const outcome = promise.then((value) => ({ value }), (error) => ({ error })).finally(() => { done = true; });
  for (let i = 0; i < 200 && !done; i++) {
    for (let j = 0; j < 20; j++) await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(1000);
  }
  if (!done) throw new Error("the request did not end");
  return outcome;
}

beforeEach(async () => {
  for (const store of [local, session]) for (const k of Object.keys(store)) delete store[k];
  _testExports.resetForbiddenBackoff();
  _testExports._resetServerHealthSignal();
  ran = [];
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a round that fails is tried again on its own (#476)", () => {
  it.each(FORMS)("a dropped connection in round two sends round two again, and round one's tool runs once: %s", async (_name, answer) => {
    serve([() => answer(toolCall("save-1")), dropped, () => answer({ assistant: "Saved." })]);

    const { value } = await ended(sendChat(request(), { disableTools: false, onToolExecution: runTools }));

    expect(value.assistant).toBe("Saved.");
    expect(ran).toEqual(["save-1"]);
    expect(sent.map(resultsIn)).toEqual([[], ["save-1"], ["save-1"]]);
  });

  it("each round has its own tries", async () => {
    serve([
      dropped, dropped, dropped, () => JSON_ANSWER(toolCall("save-1")),
      dropped, dropped, dropped, () => JSON_ANSWER(toolCall("save-2")),
      dropped, dropped, dropped, () => JSON_ANSWER({ assistant: "Saved both." }),
    ]);

    const { value } = await ended(sendChat(request(), { disableTools: false, onToolExecution: runTools }));

    expect(value.assistant).toBe("Saved both.");
    expect(ran).toEqual(["save-1", "save-2"]);
  });

  it.each([
    ["a connection that stays down", dropped, 4],
    ["a server error", () => new Response("down", { status: 503 }), 1],
  ])("a later round that cannot be sent ends with the finished rounds kept, never as a request to start over: %s", async (_name, step, tries) => {
    serve([() => JSON_ANSWER(toolCall("save-1")), step, step, step, step]);

    const { value } = await ended(sendChat(request(), { disableTools: false, onToolExecution: runTools }));

    expect(value.connection_lost).toBe(true);
    expect(resultsIn({ conversation_state: value.resume_conversation_state })).toEqual(["save-1"]);
    expect(sent).toHaveLength(1 + tries);
    expect(ran).toEqual(["save-1"]);
  });

  it("a turn picked up again that still cannot be sent keeps its finished rounds", async () => {
    const conversation_state = { harmony_messages: [{ role: "tool", content: "{}", tool_call_id: "save-1" }] };
    serve([dropped, dropped, dropped, dropped]);

    const { value } = await ended(sendChat(request(), { conversation_state, onToolExecution: runTools }));

    expect(value.connection_lost).toBe(true);
    expect(value.resume_conversation_state).toEqual(conversation_state);
  });

  it("a first round that cannot be sent ends as before", async () => {
    serve([dropped, dropped, dropped, dropped]);
    expect((await ended(sendChat(request()))).value).toBeNull();
    expect(sent).toHaveLength(4);
  });

  it("the user's Stop in round two ends the request as a stop", async () => {
    serve([() => JSON_ANSWER(toolCall("save-1")), () => { throw new DOMException("stopped", "AbortError"); }]);

    const { value } = await ended(sendChat(request(), { disableTools: false, onToolExecution: runTools, abortController: new AbortController() }));

    expect(value).toEqual({ err: "User cancelled response." });
    expect(sent).toHaveLength(2);
  });

  it("AI turned off while a tool runs ends the request with the setting's own refusal", async () => {
    serve([() => JSON_ANSWER(toolCall("save-1"))]);

    const { error } = await ended(sendChatCompletions({ messages: request() }, null, async (calls) => {
      await setPrivacyOptOutAllAiEnabled(true);
      return runTools(calls);
    }));

    expect(error?.message).toBe(PRIVACY_OPT_OUT_ERROR_MESSAGE);
    expect(sent).toHaveLength(1);
  });
});

describe("one request uses the settings it started with (#468)", () => {
  const OWN_KEY = {
    "byok.heavy.provider": "openai", "byok.heavy.openai.model": "model-one", "byok.key.openai": "synthetic-key-one",
  };
  const carried = (body) => [body.web_search_enabled, body.byok?.interactive?.api_key ?? null, body.byok?.interactive?.model ?? null];

  it("a request that brings its own keys (the connectivity test's) sends those, not the saved ones", async () => {
    Object.assign(local, OWN_KEY);
    const byok = { background: { provider: "openai", api_key: "synthetic-key-tested", model: "model-tested" } };
    serve([() => JSON_ANSWER({ assistant: "Tested." })]);
    await ended(sendChatCompletions({ messages: request(), byok }));
    expect(sent[0].byok).toEqual(byok);
  });

  it.each(FORMS)("web search and the user's key changed while a tool runs apply to the next request: %s", async (_name, answer) => {
    Object.assign(local, OWN_KEY, { webSearchEnabled: true });
    serve([() => answer(toolCall("save-1")), () => answer({ assistant: "Done." }), () => answer({ assistant: "Next." })]);

    await ended(sendChat(request(), { disableTools: false, onToolExecution: async (calls) => {
      Object.assign(local, { webSearchEnabled: false, "byok.key.openai": "synthetic-key-two", "byok.heavy.openai.model": "model-two" });
      return runTools(calls);
    } }));
    await ended(sendChat(request()));

    expect(sent.map(carried)).toEqual([
      [true, "synthetic-key-one", "model-one"],
      [true, "synthetic-key-one", "model-one"],
      [false, "synthetic-key-two", "model-two"],
    ]);
  });

  it("a try after a dropped connection carries the settings of the first", async () => {
    Object.assign(local, OWN_KEY, { webSearchEnabled: true });
    serve([
      () => { Object.assign(local, { webSearchEnabled: false, "byok.key.openai": "synthetic-key-two" }); return dropped(); },
      () => JSON_ANSWER({ assistant: "Done." }),
    ]);

    await ended(sendChat(request()));

    expect(sent.map(carried)).toEqual([[true, "synthetic-key-one", "model-one"], [true, "synthetic-key-one", "model-one"]]);
  });
});
