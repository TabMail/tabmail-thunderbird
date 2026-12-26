/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The limits automatic AI requests obey (#552): the user's own key rejected or limited (#646) by its provider,
// and the backend's rate limit (429). The whole path runs for real: the message queue, the processor, the summary, action and reply generators
// and the request code. The server answers by the prompt it is asked for, and every request it gets is counted.

import { createHash } from "node:crypto";
import fs from "node:fs";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { backendFile } from "./helpers/backendFile.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 }); // minutes of fake time take real seconds

const h = vi.hoisted(() => ({ idb: {}, connected: false, peer: null, cleaned: [], bodiesRead: 0, recipientsUnread: false, tokens: new Map() }));
vi.mock("../agent/modules/idbStorage.js", () => ({
  get: async (keys) => Object.fromEntries([keys].flat().filter((k) => k in h.idb).map((k) => [k, h.idb[k]])),
  set: async (values) => { Object.assign(h.idb, values); },
  remove: async (keys) => { for (const k of [keys].flat()) delete h.idb[k]; },
  getAllKeys: async () => Object.keys(h.idb),
  purgeOlderThanByPrefixes: vi.fn(),
}));
const inbox = { id: "inbox", accountId: "acc", path: "/INBOX", name: "Inbox", type: "inbox" };
const headers = new Map();
const email = (id) => {
  const header = { id, headerMessageId: `m${id}@example.com`, subject: `Subject ${id}`, author: "sender@example.com", recipients: ["me@example.com"], folder: inbox };
  headers.set(id, header);
  return header;
};
const keyOf = (id) => `acc:/INBOX:m${id}@example.com`;
vi.mock("../agent/modules/utils.js", () => ({
  log: vi.fn(), normalizeUnicode: (t) => t, saveChatLog: vi.fn(), indexHeader: vi.fn(), stripHtml: (t) => t, formatForLog: (t) => t,
  getUniqueMessageKey: async (m) => keyOf(typeof m === "object" ? m.id : m),
  resolveUniqueMessageKey: async (key) => {
    const header = [...headers.values()].find((m) => keyOf(m.id) === key);
    return header ? { weID: header.id, weFolder: header.folder, headerID: header.headerMessageId } : null;
  },
  getUniqueMessageKeyCandidates: () => [], safeGetFull: async () => ({}), extractBodyFromParts: async () => { h.bodiesRead++; return "A synthetic email body that is long enough to be read as one."; },
  getRealSubject: async (m) => m.subject, getIdentityForMessage: async () => null, splitConvertedTextForQuote: (t) => ({ main: t, quote: "" }),
}));
vi.mock("../agent/modules/thinkBuffer.js", () => ({ setThink: vi.fn() }));
vi.mock("../chat/chat.js", () => ({ createNewAgentBubble: async () => ({ classList: { add() {} }, remove() {} }) }));
vi.mock("../chat/modules/helpers.js", () => ({ setBubbleText: vi.fn(), getUserName: async () => "Example User", getSenderName: async () => "Example User", formatTimestampForAgent: () => "now" }));
vi.mock("../chat/tools/core.js", () => ({ executeToolsHeadless: async (calls) => calls.map((c) => ({ call_id: c.id, output: "{}" })) }));
// What two emails can load at once has a stand-in without a factory: while one load gets a factory's stand-in, vitest
// gives another the real module, read again from the main process. `beforeAll` says what these three answer.
vi.mock("../chat/modules/idTranslator.js");
vi.mock("../agent/modules/promptGenerator.js");
vi.mock("../agent/modules/deviceSync.js");
vi.mock("../agent/modules/folderUtils.js", () => ({ isInboxFolder: (folder) => folder.type === "inbox" }));
vi.mock("../agent/modules/senderFilter.js", () => ({ isInternalSender: async (m) => m.internal === true, computeRecipientStatus: async () => { if (h.recipientsUnread) throw new Error("synthetic"); return ""; } }));
vi.mock("../agent/modules/messagePrefilter.js", () => ({ analyzeEmailForReplyFilter: async () => ({ isNoReply: false, hasUnsubscribe: false, skipCachedReply: false }) }));
vi.mock("../agent/modules/tagHelper.js", () => ({ runThreadAggregation: vi.fn() }));
vi.mock("../agent/modules/actionCache.js", () => ({
  // As the real one: a write or a clearing of an email's action ends the work begun before it, whose own answer is then dropped.
  beginAutomaticWork: (key) => { h.tokens.set(key, { valid: true }); return h.tokens.get(key); }, finishAutomaticWork: (token) => { if (token) token.valid = false; },
  clearActionByUniqueKey: async (key) => { delete h.idb[`action:${key}`]; if (h.tokens.has(key)) h.tokens.get(key).valid = false; },
  payloadKey: (k) => `action:${k}`, purgeExpired: vi.fn(), purgeMetadataOlderThan: vi.fn(),
  touchAction: async () => {}, getActionForUniqueKey: async (k) => h.idb[`action:${k}`] ?? null,
  setAction: async (m, action, { token } = {}) => {
    const key = keyOf(m.id);
    if (token && !token.valid) return null;
    h.idb[`action:${key}`] = action;
    if (h.tokens.has(key)) h.tokens.get(key).valid = false;
    return key;
  },
}));
vi.mock("../agent/modules/proactiveCheckin.js", () => ({ onInboxUpdated: vi.fn() }));
vi.mock("../agent/modules/onMoved.js", () => ({ performLeaveInboxTagCleanup: async (m) => { h.cleaned.push(m.id); return { ok: true }; } }));

const area = (store) => ({
  get: vi.fn(async (keys) => {
    if (keys === null || keys === undefined) return { ...store };
    if (typeof keys === "string" || Array.isArray(keys)) return Object.fromEntries([keys].flat().filter((k) => k in store).map((k) => [k, store[k]]));
    return Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, k in store ? store[k] : v]));
  }),
  set: vi.fn(async (values) => { Object.assign(store, values); }),
  remove: vi.fn(async (keys) => { for (const k of [keys].flat()) delete store[k]; }),
});
const local = {};
const session = {};
let onAlarm;
const onAccountRemoved = [];
const accountRemoved = (id) => Promise.all(onAccountRemoved.map((listener) => listener(id)));
globalThis.window = globalThis.window || {};
globalThis.browser = {
  storage: { local: area(local), session: area(session), onChanged: { addListener: vi.fn() } },
  runtime: { getManifest: () => ({ version: "1.0.0" }) },
  messages: { get: async (id) => headers.get(id), query: async () => ({ messages: [] }) },
  folders: { query: async () => [inbox] }, accounts: { get: async () => null, onDeleted: { addListener: (listener) => { onAccountRemoved.push(listener); } } }, tmHdr: { getRepliedBulk: async () => [false] },
  alarms: { create: async () => {}, get: async () => null, clear: async () => {}, onAlarm: { addListener: (listener) => { onAlarm = listener; } } },
};

const signIn = () => { local.supabaseSession = { access_token: "access-token", refresh_token: "refresh-token", expires_at: Date.now() / 1000 + 86_400 }; };

const MINUTE = 60_000;
const WORK = 10_000; // long enough for one email's requests, each of which first asks the other devices for half a second
const NEXT_TRY = MINUTE + WORK;
const OWN_KEY = { background: "synthetic-light-key", interactive: "synthetic-heavy-key" };
function saveKeys({ light = OWN_KEY.background, heavy = OWN_KEY.interactive } = {}) {
  Object.assign(local, {
    "byok.light.provider": "openai", "byok.light.openai.model": "small-model", "byok.key.openai": light,
    "byok.heavy.provider": "anthropic", "byok.heavy.anthropic.model": "large-model", "byok.key.anthropic": heavy,
  });
}

// What the server answers, and what it was asked: `{ prompt, at }` per request, `at` in ms since the test began.
let respond;
let asked;
let startedAt;
let llm;
let queue;
let deviceSync, prompts, idTranslator;
let limits;
let SETTINGS;
const TIER_OF = { system_prompt_summary: "background", system_prompt_action: "background", system_prompt_compose: "interactive" };
const answers = {
  system_prompt_summary: JSON.stringify({ summary: "A synthetic summary.", todos: [], reminder: { due_date: null, due_time: null, content: null } }),
  system_prompt_action: JSON.stringify({ action: "archive" }),
  system_prompt_compose: JSON.stringify({ body: "A synthetic reply." }),
};
// An answer comes as the backend's event stream or as plain JSON; a 429 is always plain.
let streamed;
const json = (body, status = 200) => (streamed && status === 200
  ? new Response(`event: final\ndata: ${JSON.stringify(body)}\n\n`, { headers: { "Content-Type": "text/event-stream" } })
  : new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
const FORMS = [["plain answers", false], ["streamed answers", true]];
const toolRound = () => json({ tool_calls: [{ id: "c1", type: "function", function: { name: "email_read", arguments: "{}" } }], conversation_state: { harmony_messages: [] } });
/** The email's summary and action are there; only its reply is missing. */
const onlyReplyMissing = (id) => Object.assign(h.idb, { [`summary:${keyOf(id)}`]: { blurb: "A synthetic summary.", values: [] }, [`action:${keyOf(id)}`]: "archive" });
const answered = ({ prompt, byok }) => json({ assistant: answers[prompt] ?? "Hello.", ...(byok && { byok_tier: TIER_OF[prompt] ?? "interactive" }) });
const rejected = (tier) => json({ assistant: null, error: null, error_code: "byok_key_rejected", byok_tier: tier });
/** The provider of the user's own key limits it, or it is out of credit; `seconds` only when the provider named a time.
 * The backend names an error beside the code when the model's own call was refused, and none otherwise. */
const keyLimited = (tier, seconds, error = "internal_error") => json({ assistant: null, error, error_code: "byok_rate_limited", byok_tier: tier, ...(seconds !== undefined && { retry_after_seconds: seconds }) });
const limited = (retry_after_seconds) => json({ error: "rate_limited", retry_after_seconds }, 429);
/** Every key but the good one is rejected. */
const onlyKey = (good) => (request) => {
  const tier = TIER_OF[request.prompt] ?? "interactive";
  return request.byok?.[tier]?.api_key === good ? answered(request) : rejected(tier);
};

// What runs in real time ends before the test's clock goes on, however busy the machine is: a module's loading here, and
// a key's digest by being computed at once (`beforeAll`).
const settle = async () => {
  for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve));
  await vi.dynamicImportSettled();
};
/** `ms` pass, in steps small enough for every wait to end on time, the queue's one-minute alarm ringing on each minute. */
async function pass(ms) {
  for (let done = 0; done < ms; done += 1000) {
    await vi.advanceTimersByTimeAsync(1000);
    if ((Date.now() - startedAt) % MINUTE === 0) onAlarm({ name: "agent-process-message-retry" });
    await settle();
  }
}
const pending = () => queue.getProcessMessageQueueStatus().pending;
const finished = (id) => [`summary:${keyOf(id)}`, `action:${keyOf(id)}`, `reply:${keyOf(id)}`].map((k) => k in h.idb);
const userRequest = (options = {}) => llm.sendChat([{ role: "user", content: "Hello" }], { ignoreSemaphore: true, ...options });

// Loaded once, before any test. The sign-in module is the real one, with a stored session.
beforeAll(async () => {
  vi.spyOn(crypto.subtle, "digest").mockImplementation(async (_name, bytes) => new Uint8Array(createHash("sha256").update(bytes).digest()).buffer);
  deviceSync = await import("../agent/modules/deviceSync.js");
  vi.mocked(deviceSync.isConnected).mockImplementation(() => h.connected);
  for (const probe of [deviceSync.probeAICache, deviceSync.probeAIEntry]) vi.mocked(probe).mockImplementation(async (id, field) => h.peer?.[field] ?? null);
  prompts = await import("../agent/modules/promptGenerator.js");
  idTranslator = await import("../chat/modules/idTranslator.js");
  for (const prompt of [prompts.getUserActionPrompt, prompts.getUserCompositionPrompt]) vi.mocked(prompt).mockResolvedValue("");
  vi.mocked(prompts.getUserKBPrompt).mockResolvedValue({ text: "", values: [] });
  vi.mocked(idTranslator.createIsolatedContext).mockImplementation(() => ({}));
  for (const load of [
    () => import("../agent/modules/supabaseAuth.js"), () => import("../agent/modules/proactiveCheckin.js"),
    () => import("../agent/modules/replyGenerator.js"), () => import("../chat/modules/helpers.js"), () => import("../chat/chat.js"),
  ]) await load();
  ({ SETTINGS } = await import("../agent/modules/config.js"));
  llm = await import("../agent/modules/llm.js");
  queue = await import("../agent/modules/messageProcessorQueue.js");
  limits = await import("../agent/modules/aiRequestLimits.js");
  signIn();
  vi.stubGlobal("fetch", async () => json({ assistant: "Hello." }));
  await userRequest(); // loads what a request loads
  vi.unstubAllGlobals();
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  for (const store of [local, session, h.idb]) for (const k of Object.keys(store)) delete store[k];
  signIn();
  Object.assign(h, { connected: false, peer: null, cleaned: [], bodiesRead: 0, recipientsUnread: false });
  for (const standIn of [deviceSync.probeAICache, prompts.getUserKBPrompt, idTranslator.createIsolatedContext]) vi.mocked(standIn).mockClear();
  streamed = false;
  headers.clear();
  asked = [];
  startedAt = Date.now();
  respond = answered;
  vi.stubGlobal("fetch", vi.fn(async (_url, { body }) => {
    const { messages, byok, conversation_state } = JSON.parse(body);
    const request = { prompt: messages[0].content, byok, laterRound: !!conversation_state, at: Date.now() - startedAt };
    asked.push(request);
    return respond(request);
  }));
  SETTINGS.maxAgentWorkers = 32;
});
afterEach(async () => {
  // Every email still queued is finished, so the next test starts with an empty queue.
  respond = answered;
  for (const store of [local, session]) for (const k of Object.keys(store)) delete store[k];
  signIn();
  for (let i = 0; i < 5 && pending() > 0; i++) await pass(NEXT_TRY);
  const left = pending();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  expect(left).toBe(0);
});

const deliver = async (...ids) => {
  for (const id of ids) await queue.enqueueProcessMessage(email(id), { isPriority: false });
  await pass(WORK);
};

describe("the harness", () => {
  it("a delivered email gets its summary, action and reply, and leaves the queue", async () => {
    await deliver(1);
    expect(finished(1)).toEqual([true, true, true]);
    expect(pending()).toBe(0);
    expect(asked.map((r) => r.prompt).sort()).toEqual(["system_prompt_action", "system_prompt_compose", "system_prompt_summary"]);
  });

  it("emails worked on at once all get the stand-ins, never the real modules", async () => {
    await deliver(1, 2, 3);
    expect([1, 2, 3].map(finished)).toEqual(Array(3).fill([true, true, true]));
    const asking = vi.mocked(deviceSync.probeAICache).mock.calls.map(([id, field]) => `${field} ${id}`);
    expect(asking.sort()).toEqual(["action", "summary"].flatMap((field) => [1, 2, 3].map((id) => `${field} m${id}@example.com`)));
    expect(prompts.getUserKBPrompt).toHaveBeenCalledTimes(6); // a summary and a reply for each
    expect(idTranslator.createIsolatedContext).toHaveBeenCalledTimes(3); // the replies
  });
});

describe("a key its provider rejected holds automatic requests", () => {
  it.each(FORMS)("nothing more is sent in ten minutes, and every email stays in the queue: %s", async (_name, form) => {
    streamed = form;
    saveKeys();
    respond = onlyKey("the-fixed-key");
    await deliver(1, 2, 3);
    const first = asked.length;
    await pass(MINUTE); // the first try ends
    const read = h.bodiesRead;
    await pass(9 * MINUTE);

    expect(h.bodiesRead).toBe(read); // held emails are not worked on either
    expect(first).toBeLessThanOrEqual(6); // one summary and one reply per email, all under way at once
    expect(asked).toHaveLength(first);
    expect(pending()).toBe(3);
  });

  it.each([
    ["the key", () => saveKeys({ light: "the-fixed-key", heavy: "the-fixed-key" })],
    ["the model", () => { Object.assign(local, { "byok.light.openai.model": "other-model", "byok.heavy.anthropic.model": "other-model" }); respond = answered; }],
    ["the provider, to TabMail", () => { Object.assign(local, { "byok.light.provider": "tabmail", "byok.heavy.provider": "tabmail" }); respond = answered; }],
    ["the provider alone, with the same model name and key", () => {
      Object.assign(local, { "byok.light.provider": "tabmail", "byok.heavy.provider": "google", "byok.heavy.google.model": "large-model", "byok.key.google": OWN_KEY.interactive });
      respond = answered;
    }],
  ])("the held emails are done within a minute of changing %s", async (_name, change) => {
    saveKeys();
    respond = onlyKey("the-fixed-key");
    await deliver(1, 2);
    await pass(3 * MINUTE);
    change();
    await pass(NEXT_TRY);

    expect([finished(1), finished(2)]).toEqual([[true, true, true], [true, true, true]]);
    expect(pending()).toBe(0);
  });

  it("an email whose reply alone was refused keeps its place until the reply is written", async () => {
    saveKeys({ light: "the-fixed-key" });
    respond = onlyKey("the-fixed-key");
    onlyReplyMissing(1);
    await deliver(1);
    await pass(2 * MINUTE);
    expect(asked.map((r) => r.prompt)).toEqual(["system_prompt_compose"]);
    expect(finished(1)).toEqual([true, true, false]);
    expect(pending()).toBe(1);

    saveKeys({ light: "the-fixed-key", heavy: "the-fixed-key" });
    await pass(NEXT_TRY);
    expect(finished(1)).toEqual([true, true, true]);
    expect(pending()).toBe(0);
  });

  it("an internal email whose summary was held keeps its place until the summary is written", async () => {
    saveKeys();
    respond = onlyKey("the-fixed-key");
    email(1).internal = true;
    await queue.enqueueProcessMessage(headers.get(1), { isPriority: false });
    await pass(2 * MINUTE);
    expect(pending()).toBe(1);

    saveKeys({ light: "the-fixed-key", heavy: "the-fixed-key" });
    await pass(NEXT_TRY);
    expect(finished(1)[0]).toBe(true);
    expect(pending()).toBe(0);
  });

  it("a recompute the user asks for keeps an email whose reply alone was refused", async () => {
    saveKeys({ light: "the-fixed-key" });
    respond = onlyKey("the-fixed-key");
    onlyReplyMissing(1);
    await deliver(1);
    await queue.enqueueProcessMessage(headers.get(1), { isPriority: true, forceRecompute: true });
    await pass(WORK);
    expect(asked.map((r) => r.prompt)).toContain("system_prompt_action"); // the recompute itself was done
    expect(pending()).toBe(1);

    saveKeys({ light: "the-fixed-key", heavy: "the-fixed-key" });
    await pass(NEXT_TRY);
    expect(finished(1)).toEqual([true, true, true]);
  });

  it("another error of the provider, such as an outage, does not let the held emails go", async () => {
    saveKeys({ light: "the-fixed-key" });
    respond = onlyKey("the-fixed-key");
    onlyReplyMissing(1);
    await deliver(1);
    respond = () => json({ assistant: null, error: null, error_code: "byok_provider_down", byok_tier: "interactive" });
    await userRequest();
    const before = asked.length;
    await pass(3 * MINUTE);
    expect(asked).toHaveLength(before);
    expect(pending()).toBe(1);
  });

  it.each(FORMS)("a request the user starts is still sent and gets its refusal; its good answer lets the held emails go: %s", async (_name, form) => {
    streamed = form;
    saveKeys({ light: "the-fixed-key" });
    respond = onlyKey("the-fixed-key");
    await deliver(1);
    const before = asked.length;

    expect((await userRequest()).error_code).toBe("byok_key_rejected");
    expect(asked).toHaveLength(before + 1);

    respond = answered; // fixed at the provider, same key
    expect((await userRequest()).assistant).toBe("Hello.");
    await pass(NEXT_TRY);
    expect(finished(1)).toEqual([true, true, true]);
  });

  it("a recompute the user asks for is sent once; its later tries wait like the rest", async () => {
    saveKeys();
    respond = onlyKey("the-fixed-key");
    await deliver(1);
    const before = asked.length;

    await queue.enqueueProcessMessage(headers.get(1), { isPriority: true, forceRecompute: true });
    await pass(WORK);
    const sent = asked.length - before;
    await pass(5 * MINUTE);

    expect(sent).toBeGreaterThan(0);
    expect(asked).toHaveLength(before + sent);
    expect(pending()).toBe(1);
  });

  it("an answer naming no tier marks every key the request carried", async () => {
    saveKeys();
    respond = () => rejected(undefined);
    await userRequest();
    respond = answered;
    asked.length = 0;
    await deliver(1);
    expect(asked).toHaveLength(0);

    saveKeys({ light: "another-key" }); // the heavy key is still a rejected one
    await pass(NEXT_TRY);
    expect(asked.map((r) => r.prompt)).toEqual(["system_prompt_summary", "system_prompt_action"]);
  });

  // #653: the backend picks the key by the prompt, so one rejected key holds nothing that runs on the other.
  const onlyRejected = (tier) => (request) => (TIER_OF[request.prompt] === tier ? rejected(tier) : answered(request));
  const askedOn = (tier) => asked.filter((r) => TIER_OF[r.prompt] === tier).length;
  const EACH_KEY = [
    ["chat", "interactive", "background", [true, true, false], { heavy: "the-fixed-key" }],
    ["background", "background", "interactive", [false, false, true], { light: "the-fixed-key" }],
  ];

  it.each(EACH_KEY)("a rejected %s key holds what runs on it alone, for later emails too, until it is changed", async (_name, tier, other, made, fixed) => {
    saveKeys();
    respond = onlyRejected(tier);
    await deliver(1);
    await deliver(2, 3);
    expect([1, 2, 3].map(finished)).toEqual(Array(3).fill(made));
    expect(askedOn(tier)).toBe(1);
    expect(pending()).toBe(3);

    // What is left waits for that key: nothing is sent, and the emails are not read again every minute.
    await pass(NEXT_TRY);
    const read = h.bodiesRead, sent = asked.length;
    await pass(8 * MINUTE);
    expect(h.bodiesRead).toBe(read);
    expect(asked).toHaveLength(sent);
    expect(askedOn(other)).toBe(other === "background" ? 6 : 3);

    saveKeys(fixed);
    respond = answered;
    await pass(NEXT_TRY);
    expect([1, 2, 3].map(finished)).toEqual(Array(3).fill([true, true, true]));
    expect(pending()).toBe(0);
  });

  it.each([
    ["chat", "byok.light.provider", "interactive", [true, true, false]],
    ["background", "byok.heavy.provider", "background", [false, false, true]],
  ])("with an own key for one tier only, a rejected %s one, TabMail's models do the rest", async (_name, otherProvider, tier, made) => {
    saveKeys();
    local[otherProvider] = "tabmail";
    respond = onlyRejected(tier);
    await deliver(1);
    await deliver(2);
    expect([1, 2].map(finished)).toEqual(Array(2).fill(made));
    expect(pending()).toBe(2);
  });

  it("emails that wait for a rejected key do not take the place of new ones, however many they are", async () => {
    const config = SETTINGS.agentQueues.processMessage;
    const { batchSize } = config;
    config.batchSize = 2;
    try {
      saveKeys();
      respond = onlyRejected("interactive");
      await deliver(1, 2, 3, 4);
      await pass(4 * MINUTE);
      expect([1, 2, 3, 4].map(finished)).toEqual(Array(4).fill([true, true, false]));
      await deliver(5);
      expect(finished(5)).toEqual([true, true, false]);
      expect(pending()).toBe(5);
    } finally {
      config.batchSize = batchSize;
    }
  });

  // The user pays for each of these requests, so the email's later tries, one a minute, send none of them again.
  describe.each([["", false], [", with Device Sync connected", true]])("one request, not one a minute%s", (_name, connected) => {
    beforeEach(() => { h.connected = connected; });

    it("for the action the user asks for again while the email's reply waits for a rejected key", async () => {
      saveKeys();
      respond = onlyRejected("interactive");
      await deliver(1);
      await queue.enqueueProcessMessage(headers.get(1), { isPriority: true, forceRecompute: true });
      await pass(5 * MINUTE);
      expect(asked.filter((r) => r.prompt === "system_prompt_action")).toHaveLength(2); // the first one, and the user's
      expect(askedOn("interactive")).toBe(2); // the same
      expect(pending()).toBe(1);

      respond = answered;
      saveKeys({ heavy: "the-fixed-key" });
      await pass(NEXT_TRY);
      expect(finished(1)).toEqual([true, true, true]);
    });

    it("for a reply that fails while the email's summary waits for a rejected key", async () => {
      saveKeys();
      respond = (request) => (request.prompt === "system_prompt_compose" ? json({ assistant: "not a reply", byok_tier: "interactive" }) : rejected("background"));
      await deliver(1);
      await pass(5 * MINUTE);
      expect(askedOn("interactive")).toBe(1);
      expect(finished(1)).toEqual([false, false, false]);
      expect(pending()).toBe(1);

      respond = answered;
      saveKeys({ light: "the-fixed-key" });
      await pass(NEXT_TRY);
      expect(finished(1)).toEqual([true, true, false]); // the reply's answer could not be read: it ended (#658)
      expect(askedOn("interactive")).toBe(1);
      expect(pending()).toBe(1);
    });
  });

  it.each(EACH_KEY)("an email that waits for a rejected %s key is not read again because it is queued again, as each repaint of the inbox does", async (_name, tier, _other, made) => {
    saveKeys();
    respond = onlyRejected(tier);
    await deliver(1);
    await pass(NEXT_TRY);
    const read = h.bodiesRead;
    for (let i = 0; i < 3; i++) await deliver(1);
    expect(h.bodiesRead).toBe(read);
    expect(finished(1)).toEqual(made);
    expect(pending()).toBe(1);
  });

  it("an email that waits for a rejected chat key gets a new action when its own is gone, as after it was archived and brought back", async () => {
    saveKeys();
    respond = onlyRejected("interactive");
    await deliver(1);
    const { clearActionByUniqueKey } = await import("../agent/modules/actionCache.js");
    await clearActionByUniqueKey(keyOf(1));
    await deliver(1);
    expect(finished(1)).toEqual([true, true, false]);
    expect(askedOn("interactive")).toBe(1);

    const read = h.bodiesRead, sent = asked.length; // and it waits again
    await pass(3 * MINUTE);
    await deliver(1);
    expect(h.bodiesRead).toBe(read);
    expect(asked).toHaveLength(sent);
  });

  it("a recompute of an email that waits for a rejected key is made, though the inbox is repainted before it starts", async () => {
    saveKeys();
    respond = onlyRejected("interactive");
    await deliver(1);
    await queue.enqueueProcessMessage(headers.get(1), { isPriority: true, forceRecompute: true });
    await queue.enqueueProcessMessage(headers.get(1), { isPriority: false });
    await pass(WORK);
    expect(asked.filter((r) => r.prompt === "system_prompt_action")).toHaveLength(2);
  });

  it.each(EACH_KEY)("an email that waits for a rejected %s key is not read again after the background page slept", async (_name, tier, _other, made, fixed) => {
    saveKeys();
    respond = onlyRejected(tier);
    await deliver(1);
    await pass(NEXT_TRY);
    const read = h.bodiesRead;
    const asleep = onAlarm;
    await queue.cleanupProcessMessageQueue();
    const anew = "../agent/modules/messageProcessorQueue.js?woken-" + tier;
    const woken = await import(/* @vite-ignore */ anew); // the module of the page that wakes; its alarm is the one that rings
    try {
      await pass(3 * MINUTE);
      expect(woken.getProcessMessageQueueStatus().pending).toBe(1);
      expect(h.bodiesRead).toBe(read);
      expect(finished(1)).toEqual(made);

      respond = answered;
      saveKeys(fixed);
      await pass(NEXT_TRY);
      expect(finished(1)).toEqual([true, true, true]);
      expect(woken.getProcessMessageQueueStatus().pending).toBe(0);
    } finally {
      onAlarm = asleep;
    }
  });

  it("an email whose action failed before anything was sent is tried again, though its reply waits for a rejected key", async () => {
    saveKeys();
    respond = onlyRejected("interactive");
    await deliver(1); // the chat key is known as rejected
    h.idb[`summary:${keyOf(2)}`] = { blurb: "A synthetic summary.", values: [] };
    h.recipientsUnread = true;
    await deliver(2);
    expect(finished(2)).toEqual([true, false, false]);
    h.recipientsUnread = false;
    await pass(NEXT_TRY);
    expect(finished(2)).toEqual([true, true, false]);
  });

  it("an email whose summary failed before anything was sent is tried again, though its reply waits for a rejected key", async () => {
    saveKeys();
    respond = onlyRejected("interactive");
    await deliver(1); // the chat key is known as rejected
    h.recipientsUnread = true;
    await deliver(2);
    expect(finished(2)).toEqual([false, false, false]);
    h.recipientsUnread = false;
    await pass(NEXT_TRY);
    expect(finished(2)).toEqual([true, true, false]);
  });

  it("an email whose summary could not be read waits for its reply's rejected key, and asks for the summary no more", async () => {
    saveKeys();
    const others = onlyRejected("interactive");
    respond = (request) => (request.prompt === "system_prompt_summary" ? json({ assistant: "No summary here.", byok_tier: "background" }) : others(request));
    await deliver(1);
    expect(finished(1)).toEqual([false, true, false]);
    expect(pending()).toBe(1);
    respond = answered;
    saveKeys({ heavy: "the-fixed-key" });
    await pass(NEXT_TRY);
    expect(finished(1)).toEqual([false, true, true]);
    await pass(MINUTE);
    const read = h.bodiesRead;
    await pass(3 * MINUTE);
    expect(h.bodiesRead).toBe(read);
    expect(pending()).toBe(1);
    expect(asked.filter((r) => r.prompt === "system_prompt_summary")).toHaveLength(1);
  });

  it.each(EACH_KEY)("emails left with what a rejected %s key holds are done within a minute of a passing connectivity test", async (_name, tier, _other, made) => {
    saveKeys();
    respond = onlyRejected(tier);
    await deliver(1, 2);
    await pass(3 * MINUTE);
    expect([1, 2].map(finished)).toEqual(Array(2).fill(made));
    respond = answered; // fixed at the provider, same key
    await limits.clearRejectedKeys(); // what the test's button does when it passes (`test/byok.test.js`)
    await pass(NEXT_TRY);
    expect([1, 2].map(finished)).toEqual(Array(2).fill([true, true, true]));
    expect(pending()).toBe(0);
  });

  it.each([["chat", "interactive", 1], ["background", "background", 0]])("the reminders of a new email are looked at once its summary is there: a rejected %s key", async (_name, tier, times) => {
    saveKeys();
    respond = onlyRejected(tier);
    const { onInboxUpdated } = await import("../agent/modules/proactiveCheckin.js");
    vi.mocked(onInboxUpdated).mockClear();
    await deliver(1);
    expect(onInboxUpdated).toHaveBeenCalledTimes(times);
  });

  it("a job whose request met a rejected key still sends what runs on the other key", async () => {
    saveKeys();
    respond = onlyRejected("background");
    const job = { automatic: true, held: false, ended: false };
    const send = (prompt) => llm.sendChat([{ role: "system", content: prompt }], { ignoreSemaphore: true, job });
    await send("system_prompt_summary");
    expect((await send("system_prompt_compose")).err).toBeUndefined();
    expect(asked.map((r) => r.prompt)).toEqual(["system_prompt_summary", "system_prompt_compose"]);
    expect(job.held).toBe(true);
  });

  it("a reply the rate limit ended is tried again, though the email's summary waits for a rejected key", async () => {
    saveKeys();
    respond = () => rejected("background");
    await userRequest(); // the background key is known as rejected
    respond = onlyRejected("background");
    vi.mocked(prompts.getUserCompositionPrompt).mockImplementationOnce(() => new Promise((resolve) => setTimeout(() => resolve(""), 5000)));
    await queue.enqueueProcessMessage(email(1), { isPriority: false });
    await pass(3000); // the summary is held; the reply is not asked for yet
    await limits.noteRateLimited(5);
    await pass(4000);
    await limits.noteRateLimited(10); // when its first wait ends, there is another
    await pass(3000);
    expect(finished(1)).toEqual([false, false, false]);
    await pass(NEXT_TRY);
    expect(finished(1)).toEqual([false, false, true]);
    expect(pending()).toBe(1);
  });

  it("with Device Sync connected another device's answer is still taken for what a rejected key holds", async () => {
    saveKeys();
    respond = onlyRejected("interactive");
    await deliver(1);
    await pass(2 * MINUTE);
    h.connected = true;
    h.peer = { reply: { reply: "From another device.", replyValues: [] } };
    await pass(NEXT_TRY);
    expect(finished(1)).toEqual([true, true, true]);
    expect(pending()).toBe(0);
    expect(askedOn("interactive")).toBe(1);
  });

  it("with Device Sync connected an email still takes another device's answers, and nothing is sent", async () => {
    saveKeys();
    respond = onlyKey("the-fixed-key");
    await deliver(1);
    const before = asked.length;
    h.connected = true;
    h.peer = { summary: { blurb: "From another device." }, action: "archive", reply: { reply: "From another device.", replyValues: [] } };
    await pass(NEXT_TRY);

    expect(finished(1)).toEqual([true, true, true]);
    expect(pending()).toBe(0);
    expect(asked).toHaveLength(before);

    h.peer = null;
    await deliver(2);
    await pass(2 * MINUTE);
    expect(pending()).toBe(1);
    expect(asked).toHaveLength(before);
  });

  it("an email that left the inbox is still cleaned up while AI is held", async () => {
    saveKeys();
    respond = onlyKey("the-fixed-key");
    await deliver(1); // both keys are known as rejected
    email(7).folder = { ...inbox, id: "archive", path: "/Archive", type: "archives" };
    await queue.enqueueProcessMessage(headers.get(7), { operationType: "tagCleanupOnLeaveInbox" });
    await pass(1000);
    expect(h.cleaned).toEqual([7]);
    expect(pending()).toBe(1); // the email that waits for the keys
  });

  it("no part of a key is kept: only a digest, and only in memory", async () => {
    saveKeys();
    respond = onlyKey("the-fixed-key");
    await deliver(1);
    expect(Object.keys(session)).not.toHaveLength(0);
    expect(JSON.stringify(session)).not.toMatch(/synthetic|small-model|large-model|openai|anthropic/);
    expect(Object.keys(local).filter((k) => k.startsWith("aiRequestLimits"))).toEqual([]);
  });
});

describe("an answer that came but can't be read ends that part of the email (#658)", () => {
  const PARTS = [["summary", "system_prompt_summary", [false, true, true]], ["action", "system_prompt_action", [true, false, true]], ["reply", "system_prompt_compose", [true, true, false]]];
  const UNREADABLE = [["words", { assistant: "I can't do that." }], ["a list, not an object", { assistant: JSON.stringify(["x"]) }], ["nothing, without an error", { assistant: "" }]];
  const times = (prompt) => asked.filter((r) => r.prompt === prompt).length;
  /** `prompt` gets `answer`, every other request its good one. */
  const only = (prompt, answer) => (request) => (request.prompt === prompt ? answer(request) : answered(request));
  const unreadable = () => json({ assistant: "I can't do that." });
  const queueAgain = async (id) => { await queue.enqueueProcessMessage(headers.get(id), { isPriority: false }); await pass(WORK); };
  const userRecomputes = async (id) => { await queue.enqueueProcessMessage(headers.get(id), { isPriority: true, forceRecompute: true }); await pass(WORK); };
  /** Thunderbird is started anew: what is stored stays, and nothing queues the email. */
  const nextStart = async () => {
    await queue.cleanupProcessMessageQueue();
    for (const k of Object.keys(session)) delete session[k];
    await queue.initProcessMessageQueue();
    await pass(NEXT_TRY);
  };
  const EACH = PARTS.flatMap(([part, prompt, made]) => UNREADABLE.flatMap(([what, body]) => FORMS.map(([form, isStream]) => [part, what, form, prompt, made, body, isStream])));

  it.each(EACH)("%s, %s, %s: one request, the rest is made, and the email is left alone", async (_part, _what, _form, prompt, made, body, isStream) => {
    streamed = isStream;
    respond = only(prompt, () => json(body));
    await deliver(1);
    expect(times(prompt)).toBe(1);
    expect(finished(1)).toEqual(made);
    await pass(MINUTE);
    const read = h.bodiesRead;
    for (let i = 0; i < 3; i++) await queueAgain(1); // as the scans and each repaint of the inbox do
    h.connected = true; // nor for another device's sake
    await pass(3 * MINUTE);
    expect(times(prompt)).toBe(1);
    expect(asked).toHaveLength(3);
    expect(h.bodiesRead).toBe(read);
    // The other emails go on as ever, however many are left alone.
    respond = answered;
    for (let id = 2; id < 30; id++) email(id);
    await deliver(30);
    expect(finished(30)).toEqual([true, true, true]);
  });

  it.each(PARTS)("with the user's own keys too, an email whose %s can't be read is not read again", async (_part, prompt, made) => {
    saveKeys();
    respond = only(prompt, unreadable);
    await deliver(1);
    await pass(MINUTE);
    const read = h.bodiesRead;
    await pass(3 * MINUTE);
    expect(finished(1)).toEqual(made);
    expect(h.bodiesRead).toBe(read);
  });

  it("the thread gets its tag once the action is there, though the summary ended at an earlier try", async () => {
    const { runThreadAggregation } = await import("../agent/modules/tagHelper.js");
    vi.mocked(runThreadAggregation).mockClear();
    respond = ({ prompt, ...rest }) => (prompt === "system_prompt_summary" ? unreadable() : prompt === "system_prompt_action" ? json({ error: "synthetic" }, 500) : answered({ prompt, ...rest }));
    await deliver(1);
    expect(finished(1)).toEqual([false, false, true]);
    expect(runThreadAggregation).not.toHaveBeenCalled();
    respond = only("system_prompt_summary", unreadable);
    await pass(NEXT_TRY);
    expect(finished(1)).toEqual([false, true, true]);
    expect(runThreadAggregation).toHaveBeenCalledTimes(1);
    const read = h.bodiesRead;
    await pass(3 * MINUTE);
    expect(h.bodiesRead).toBe(read);
    expect(runThreadAggregation).toHaveBeenCalledTimes(1);
    expect(times("system_prompt_summary")).toBe(1);
  });

  it("another device may bring what a held key can't make, but not a part that ended", async () => {
    saveKeys();
    respond = only("system_prompt_summary", unreadable);
    await deliver(1);
    respond = () => rejected("interactive");
    await userRequest(); // the chat key is held; the email's reply is there
    h.connected = true;
    await pass(MINUTE);
    const read = h.bodiesRead;
    await pass(3 * MINUTE);
    expect(finished(1)).toEqual([false, true, true]);
    expect(h.bodiesRead).toBe(read);
  });

  it("the reminders of a new email are looked at though its reply can't be read", async () => {
    respond = only("system_prompt_compose", unreadable);
    const { onInboxUpdated } = await import("../agent/modules/proactiveCheckin.js");
    vi.mocked(onInboxUpdated).mockClear();
    await deliver(1);
    await pass(3 * MINUTE);
    expect(onInboxUpdated).toHaveBeenCalledTimes(1);
  });

  it.each(PARTS)("the next start asks for the %s once more, though no scan queues an email that has its action", async (_part, prompt) => {
    respond = only(prompt, unreadable);
    await deliver(1);
    await nextStart();
    await pass(3 * MINUTE);
    expect(times(prompt)).toBe(2);
    respond = answered;
    await nextStart();
    expect(finished(1)).toEqual([true, true, true]);
    expect(pending()).toBe(0);
  });

  // No answer came: it never counts as one that can't be read, whatever stands beside it.
  const NO_ANSWER = [
    ["a lost connection", () => { throw new TypeError("synthetic network failure"); }],
    ["a stream cut before its end", () => new Response("event: final\ndata: {\"assistant\": \"I ca", { headers: { "Content-Type": "text/event-stream" } })],
    ["a server error", () => json({ error: "synthetic" }, 500)],
    ["an error named in the answer", () => json({ assistant: "", error: "internal_error" })],
    ["the rate limit", () => limited(20)],
    ["a rejected key", ({ prompt }) => rejected(TIER_OF[prompt])],
    ["a limited key", ({ prompt }) => keyLimited(TIER_OF[prompt], 20)],
    ["a limited key named without an error", ({ prompt }) => keyLimited(TIER_OF[prompt], 20, null)],
  ];
  it.each(PARTS.flatMap(([part, prompt]) => NO_ANSWER.map(([what, answer]) => [part, what, prompt, answer])))("%s: %s doesn't end it", async (_part, _what, prompt, answer) => {
    saveKeys();
    respond = only(prompt, answer);
    await deliver(1);
    await pass(MINUTE);
    expect(Object.keys(session).filter((k) => k.includes("unreadable"))).toEqual([]);
    respond = answered;
    await limits.clearRejectedKeys();
    await queueAgain(1);
    await pass(2 * MINUTE);
    expect(finished(1)).toEqual([true, true, true]);
    expect(pending()).toBe(0);
  });

  it("of several votes on the action, one without an answer keeps the email in the queue", async () => {
    SETTINGS.actionGenerationParallelCalls = 2;
    let votes = 0;
    respond = only("system_prompt_action", () => (votes++ === 0 ? unreadable() : json({ error: "internal_error" })));
    try {
      await deliver(1);
      expect(pending()).toBe(1);
      respond = answered;
      await pass(NEXT_TRY);
      expect(finished(1)).toEqual([true, true, true]);
    } finally {
      SETTINGS.actionGenerationParallelCalls = 1;
    }
  });

  it("an action the app doesn't know counts as one that can't be read", async () => {
    respond = only("system_prompt_action", () => json({ assistant: JSON.stringify({ action: "shred" }) }));
    await deliver(1);
    await queueAgain(1);
    expect(times("system_prompt_action")).toBe(1);
  });

  it("another email, and one that came later, are asked for as ever", async () => {
    respond = only("system_prompt_summary", unreadable);
    await deliver(1);
    respond = answered;
    await deliver(2);
    expect([finished(1), finished(2)]).toEqual([[false, true, true], [true, true, true]]);
  });

  it.each(PARTS.flatMap(([part, prompt]) => [
    ["the key", () => saveKeys({ light: "another-light-key", heavy: "another-heavy-key" })],
    ["the model", () => Object.assign(local, { "byok.light.openai.model": "other-model", "byok.heavy.anthropic.model": "other-model" })],
    ["the provider, to TabMail", () => Object.assign(local, { "byok.light.provider": "tabmail", "byok.heavy.provider": "tabmail" })],
  ].map(([what, change]) => [part, what, prompt, change])))("%s: changing %s asks again", async (_part, _what, prompt, change) => {
    saveKeys();
    respond = only(prompt, unreadable);
    await deliver(1);
    await queueAgain(1);
    expect(times(prompt)).toBe(1);
    respond = answered;
    change();
    await pass(NEXT_TRY);
    expect(finished(1)).toEqual([true, true, true]);
    expect(pending()).toBe(0);
  });

  it("an answer that comes after the key was changed ends the part for the key it was asked with, not for the new one", async () => {
    saveKeys();
    respond = only("system_prompt_summary", () => { saveKeys({ light: "another-light-key" }); respond = answered; return unreadable(); });
    await deliver(1);
    await pass(NEXT_TRY);
    expect(finished(1)).toEqual([true, true, true]);
  });

  it("turning AI on again asks again; turning it off, or another setting, doesn't", async () => {
    respond = only("system_prompt_summary", unreadable);
    await deliver(1);
    respond = answered;
    const changed = (oldValue, newValue, name = "privacy_opt_out_all_ai", area_ = "local") => limits.forgetUnreadableOnAiReenabled({ [name]: { oldValue, newValue } }, area_);
    await changed(false, true);
    await changed(true, false, "another_setting");
    await changed(true, false, "privacy_opt_out_all_ai", "sync");
    await queueAgain(1);
    expect(finished(1)).toEqual([false, true, true]);
    const others = { "aiRequestLimits.rejected.x": true };
    Object.assign(session, others);
    await changed(true, false);
    expect(session).toEqual(others); // a rejected key stays one
    await pass(NEXT_TRY);
    expect(finished(1)).toEqual([true, true, true]);
  });

  it("the background page listens for AI being turned on again", () => {
    expect(fs.readFileSync(new URL("../chat/background.js", import.meta.url), "utf8")).toContain("browser.storage.onChanged.addListener(forgetUnreadableOnAiReenabled);");
  });

  it("opening the email asks for the summary once each time, and the queue asks for none", async () => {
    respond = only("system_prompt_summary", unreadable);
    await deliver(1);
    const { getSummary } = await import("../agent/modules/summaryGenerator.js");
    const opened = async () => { const summary = getSummary(headers.get(1)); await pass(WORK); return summary; };
    expect(await opened()).toBeNull();
    await queueAgain(1);
    expect(times("system_prompt_summary")).toBe(2);
    respond = answered;
    expect((await opened()).blurb).toBe("A synthetic summary.");
    expect(times("system_prompt_summary")).toBe(3);
    await pass(NEXT_TRY);
    expect(pending()).toBe(0);
  });

  it.each(PARTS)("a recompute the user asks for sends one request for the %s, and ends when that can't be read either", async (_part, prompt) => {
    respond = only(prompt, unreadable);
    await deliver(1);
    await userRecomputes(1);
    await pass(3 * MINUTE);
    expect(times(prompt)).toBe(2);
  });

  it("a recompute whose reply can't be read is over: asking for the reply again later leaves the action alone", async () => {
    saveKeys();
    respond = only("system_prompt_compose", unreadable);
    await userRecomputes(email(1).id);
    const actions = times("system_prompt_action");
    saveKeys({ heavy: "another-heavy-key" });
    respond = answered;
    await pass(NEXT_TRY);
    expect(finished(1)).toEqual([true, true, true]);
    expect(times("system_prompt_action")).toBe(actions);
  });

  it.each(PARTS.slice(0, 2))("a recompute the user asks for whose first try fails before its request still sends one: the %s", async (_part, prompt) => {
    respond = only(prompt, unreadable);
    await deliver(1);
    respond = answered;
    h.recipientsUnread = true;
    await userRecomputes(1);
    expect(times(prompt)).toBe(1);
    h.recipientsUnread = false;
    await pass(NEXT_TRY);
    expect(finished(1)).toEqual([true, true, true]);
    expect(pending()).toBe(0);
  });

  const GONE = [
    ["it was deleted or left the inbox", () => queue.dropWaitingMessages((key) => key === keyOf(1))],
    ["its account was removed", () => accountRemoved("acc")],
  ];
  it.each(GONE)("an email left alone leaves the stored queue when %s, and none of it comes back", async (_why, happens) => {
    respond = only("system_prompt_summary", unreadable);
    await deliver(1);
    headers.delete(1);
    await happens();
    await pass(1000);
    expect(pending()).toBe(0);
    expect(local.agent_processmessage_pending).toEqual([]);
    await nextStart();
    expect(pending()).toBe(0);
    expect(asked).toHaveLength(3);
  });

  it("an email left alone leaves the stored queue when its deletion is what wakes the background page", async () => {
    respond = only("system_prompt_summary", unreadable);
    await deliver(1);
    await pass(1000);
    expect(local.agent_processmessage_pending).toHaveLength(1);
    const asleep = onAlarm;
    await queue.cleanupProcessMessageQueue();
    const anew = "../agent/modules/messageProcessorQueue.js?woken-by-a-deletion";
    const woken = await import(/* @vite-ignore */ anew);
    try {
      headers.delete(1);
      await woken.dropWaitingMessages((key) => key === keyOf(1));
      await pass(1000);
      expect(local.agent_processmessage_pending).toEqual([]);
    } finally {
      onAlarm = asleep;
    }
  });

  it("an email from one of the user's own addresses, of which only a summary is made, is left alone too", async () => {
    respond = only("system_prompt_summary", unreadable);
    email(1).internal = true;
    await queueAgain(1);
    await pass(MINUTE);
    const read = h.bodiesRead;
    for (let i = 0; i < 3; i++) await queueAgain(1);
    await pass(3 * MINUTE);
    expect(asked.map((r) => r.prompt)).toEqual(["system_prompt_summary"]);
    expect(h.bodiesRead).toBe(read);
    await nextStart();
    expect(times("system_prompt_summary")).toBe(2);

    await queue.dropWaitingMessages((key) => key === keyOf(1));
    expect(pending()).toBe(0);
  });

  it("an email that is still to be tried, another email and another account's stay in the queue", async () => {
    respond = only("system_prompt_summary", unreadable);
    await deliver(1);
    respond = () => json({ error: "server_error" }, 503);
    await deliver(2);
    await queue.dropWaitingMessages((key) => key === keyOf(2));
    await accountRemoved("ac");
    expect(pending()).toBe(2);
  });

  it("a recompute of one email leaves another's as they are", async () => {
    respond = only("system_prompt_summary", unreadable);
    await deliver(1, 2);
    await userRecomputes(1);
    await pass(3 * MINUTE);
    expect(times("system_prompt_summary")).toBe(3);
  });

  it.each(PARTS.slice(0, 2))("a recompute the user asks for that gets no answer is tried again until one comes: the %s", async (_part, prompt) => {
    respond = only(prompt, unreadable);
    await deliver(1);
    respond = only(prompt, () => json({ error: "internal_error" }));
    await userRecomputes(1);
    expect(pending()).toBe(1);
    respond = answered;
    await pass(NEXT_TRY);
    expect(finished(1)).toEqual([true, true, true]);
    expect(pending()).toBe(0);
  });

  it("no part of a key is kept with it", async () => {
    saveKeys();
    respond = unreadable;
    await deliver(1);
    expect(Object.keys(session).filter((k) => k.includes("unreadable"))).toHaveLength(3);
    for (const key of Object.values(OWN_KEY)) expect(JSON.stringify(session)).not.toContain(key);
  });
});

describe("a key its provider limits holds the automatic requests that run on it", () => {
  const tierOf = ({ prompt }) => TIER_OF[prompt] ?? "interactive";
  const limitedFor = (seconds) => (request) => keyLimited(tierOf(request), seconds);
  /** Only requests on `tier` are limited. */
  const onlyLimited = (tier, seconds, error) => (request) => (tierOf(request) === tier ? keyLimited(tier, seconds, error) : answered(request));
  const since = (before) => asked.slice(before).map((r) => r.prompt);
  const SHARED = { "byok.heavy.provider": "openai", "byok.heavy.openai.model": "small-model" };
  const held = { err: "Automatic AI requests are held." };
  /** An automatic request of its own job, by the prompt it runs on. */
  const automatic = (prompt, job = { automatic: true, held: false, ended: false }) => llm.sendChat([{ role: "system", content: prompt }], { ignoreSemaphore: true, job });

  it.each(FORMS)("nothing is sent before the wait it named is over, then every email is finished: %s", async (_name, form) => {
    streamed = form;
    saveKeys();
    respond = limitedFor(600);
    await deliver(1, 2, 3);
    const first = asked.length;
    expect(first).toBeLessThanOrEqual(6); // one summary and one reply per email, all under way at once
    await pass(MINUTE); // the first try ends
    const read = h.bodiesRead;
    const end = Math.max(...asked.map((r) => r.at)) + 600_000;
    await pass(end - 1000 - (Date.now() - startedAt));
    expect(asked).toHaveLength(first);
    expect(h.bodiesRead).toBe(read); // held emails are not worked on either
    expect(pending()).toBe(3);

    respond = answered;
    await pass(3 * MINUTE);
    expect([1, 2, 3].map(finished)).toEqual(Array(3).fill([true, true, true]));
    expect(pending()).toBe(0);
  });

  it("after the wait one request goes first with each key, and while the limit goes on it stays at one", async () => {
    saveKeys();
    respond = limitedFor(90);
    await deliver(1, 2, 3);
    for (let i = 0; i < 3; i++) {
      const before = asked.length;
      await pass(2 * MINUTE);
      expect(since(before).sort()).toEqual(["system_prompt_compose", "system_prompt_summary"]);
    }
  });

  it("the others wait while the one that goes first is out, and follow once it is answered", async () => {
    saveKeys();
    respond = limitedFor(20);
    await automatic("system_prompt_summary");
    await pass(21_000);
    let answer;
    respond = () => new Promise((resolve) => { answer = () => resolve(answered({ prompt: "system_prompt_summary", byok: {} })); });
    const goesFirst = automatic("system_prompt_summary");
    await settle();
    expect(await automatic("system_prompt_action")).toEqual(held);
    expect(asked).toHaveLength(2);

    answer();
    expect((await goesFirst).err).toBeUndefined();
    respond = answered;
    expect((await automatic("system_prompt_action")).err).toBeUndefined();
    expect((await automatic("system_prompt_summary")).err).toBeUndefined();
  });

  it.each([
    ["the server can't be reached", () => { throw new TypeError("Failed to fetch"); }],
    ["the provider is down", () => json({ assistant: null, error: null, error_code: "byok_provider_down", byok_tier: "background" })],
    ["the server gets no answer from the provider", () => json({ assistant: null, error: "internal_error", byok_routed: true, byok_tier: "background" })],
    ["no key was used for it", () => json({ assistant: null, byok_routed: false })],
  ])("when the one that goes first fails because %s, the next one takes its place, one at a time", async (_name, fails) => {
    saveKeys();
    respond = limitedFor(20);
    await automatic("system_prompt_summary");
    await pass(21_000);
    respond = fails;
    const failed = automatic("system_prompt_summary");
    await pass(MINUTE); // its own tries end
    await failed;

    let answer;
    respond = () => new Promise((resolve) => { answer = () => resolve(answered({ prompt: "system_prompt_summary", byok: {} })); });
    const next = automatic("system_prompt_summary");
    await settle();
    expect(answer).toBeDefined();
    expect(await automatic("system_prompt_summary")).toEqual(held);
    answer();
    await next;
  });

  it.each([["beside an error", undefined], ["alone", null]])("a limited chat key, its code %s, holds the replies alone: summaries and actions are still made", async (_name, error) => {
    saveKeys();
    respond = onlyLimited("interactive", 600, error);
    await deliver(1);
    await deliver(2);
    expect([1, 2].map(finished)).toEqual(Array(2).fill([true, true, false]));
    expect(since(0).filter((p) => p === "system_prompt_compose")).toHaveLength(1);
    expect(pending()).toBe(2);

    const read = h.bodiesRead;
    await pass(3 * MINUTE); // the reply alone is missing, and stays unsent
    expect(h.bodiesRead).toBe(read); // and neither email is read again
    expect(since(0).filter((p) => p === "system_prompt_compose")).toHaveLength(1);
    respond = answered;
    await pass(9 * MINUTE);
    expect([1, 2].map(finished)).toEqual(Array(2).fill([true, true, true]));
    expect(pending()).toBe(0);
  });

  it.each([
    ["the background one", "byok.heavy.provider", "background", [false, false, true]],
    ["the chat one", "byok.light.provider", "interactive", [true, true, false]],
  ])("with a key for one tier only, %s, its limit holds what runs on it, and TabMail's models do the rest", async (_name, other, tier, made) => {
    saveKeys();
    local[other] = "tabmail";
    respond = onlyLimited(tier, 600);
    await deliver(1);
    await deliver(2);
    await pass(2 * MINUTE);
    expect([1, 2].map(finished)).toEqual(Array(2).fill(made));
    expect(pending()).toBe(2);
  });

  it("a recompute the user asks for keeps an email whose reply alone was limited", async () => {
    saveKeys();
    respond = onlyLimited("interactive", 600);
    await queue.enqueueProcessMessage(email(1), { isPriority: true, forceRecompute: true });
    await pass(WORK);
    expect(finished(1)).toEqual([true, true, false]);
    expect(pending()).toBe(1);
  });

  it("an email whose request met the limit is not read again before the wait is over", async () => {
    saveKeys();
    respond = onlyLimited("interactive", 600);
    onlyReplyMissing(1);
    await deliver(1);
    const read = h.bodiesRead;
    await pass(5 * MINUTE);
    expect(since(0)).toEqual(["system_prompt_compose"]);
    expect(h.bodiesRead).toBe(read);
    expect(pending()).toBe(1);
  });

  it("a job whose request met one key's limit still sends what runs on the other key", async () => {
    saveKeys();
    respond = onlyLimited("background", 600);
    const job = { automatic: true, held: false, ended: false };
    await automatic("system_prompt_summary", job);
    expect((await automatic("system_prompt_compose", job)).err).toBeUndefined();
    expect(since(0)).toEqual(["system_prompt_summary", "system_prompt_compose"]);
    expect(job.held).toBe(true);
  });

  it("a limited background key holds summaries and actions alone: replies are still made", async () => {
    saveKeys();
    respond = onlyLimited("background", 600);
    await deliver(1);
    await deliver(2);
    expect([1, 2].map(finished)).toEqual(Array(2).fill([false, false, true]));
    expect(since(0).filter((p) => p !== "system_prompt_compose")).toEqual(["system_prompt_summary"]);
    expect(pending()).toBe(2);
  });

  it("two tiers with the same provider, model and key share one wait", async () => {
    saveKeys();
    Object.assign(local, SHARED);
    respond = limitedFor(600);
    await automatic("system_prompt_summary");
    expect(await automatic("system_prompt_compose")).toEqual(held);
    expect(asked).toHaveLength(1);
  });

  it("an answer naming no tier starts the wait of every key the request carried", async () => {
    saveKeys();
    respond = () => keyLimited(undefined, 600);
    await userRequest();
    for (const prompt of Object.keys(TIER_OF)) expect(await automatic(prompt)).toEqual(held);
    expect(asked).toHaveLength(1);
  });

  it.each([
    ["the key", () => saveKeys({ light: "another-key", heavy: "another-key" })],
    ["the model", () => Object.assign(local, { "byok.light.openai.model": "other-model", "byok.heavy.anthropic.model": "other-model" })],
    ["the provider, to TabMail", () => Object.assign(local, { "byok.light.provider": "tabmail", "byok.heavy.provider": "tabmail" })],
  ])("the emails are done within a minute of changing %s, and a late answer with the old key changes nothing", async (_name, change) => {
    saveKeys();
    respond = limitedFor(1800);
    await deliver(1, 2);
    let late;
    respond = () => new Promise((resolve) => { late = () => resolve(keyLimited("interactive", 1800)); });
    const old = userRequest();
    await settle();
    change();
    respond = answered;
    late();
    await old;
    await pass(NEXT_TRY);
    expect([1, 2].map(finished)).toEqual(Array(2).fill([true, true, true]));
    expect(pending()).toBe(0);
  });

  it.each([["no time", undefined], ["no seconds at all", 0]])("a provider that names %s is asked again after 5 s, then twice as long each time, at most 5 minutes; a good answer starts over", async (_name, seconds) => {
    saveKeys();
    respond = limitedFor(seconds);
    const waited = async () => {
      const before = asked.length;
      let s = 0;
      while (asked.length === before) { await pass(1000); s++; await automatic("system_prompt_summary"); }
      return s;
    };
    await automatic("system_prompt_summary");
    const waits = [];
    for (let i = 0; i < 8; i++) waits.push(await waited());
    expect(waits).toEqual([5, 10, 20, 40, 80, 160, 300, 300]);

    respond = answered;
    await waited();
    respond = limitedFor(seconds);
    await automatic("system_prompt_summary");
    expect(await waited()).toBe(5);
  });

  it("refusals of requests that were under way together count as one", async () => {
    saveKeys();
    respond = limitedFor();
    await Promise.all(Array(4).fill().map(() => userRequest({ job: null })));
    respond = answered;
    await pass(4000);
    expect(await automatic("system_prompt_compose")).toEqual(held);
    await pass(1000);
    expect((await automatic("system_prompt_compose")).err).toBeUndefined();
  });

  it("a shorter time named later does not cut the wait", async () => {
    saveKeys();
    for (const seconds of [600, 10, undefined]) {
      respond = limitedFor(seconds);
      await userRequest();
    }
    await pass(11_000);
    expect(await automatic("system_prompt_compose")).toEqual(held);
  });

  it.each(FORMS)("the user's own request is sent during the wait and gets its refusal; its good answer ends the wait: %s", async (_name, form) => {
    streamed = form;
    saveKeys();
    respond = limitedFor(600);
    await userRequest();
    expect((await userRequest()).error_code).toBe("byok_rate_limited");
    expect(asked).toHaveLength(2);
    expect(await automatic("system_prompt_compose")).toEqual(held);

    respond = answered;
    await pass(1000);
    await userRequest();
    expect((await automatic("system_prompt_compose")).err).toBeUndefined();
  });

  it("a good answer to a request sent before the wait began does not end it", async () => {
    saveKeys();
    let answer;
    respond = () => new Promise((resolve) => { answer = () => resolve(answered({ byok: {} })); });
    const early = userRequest();
    await settle();
    await pass(1000);
    respond = limitedFor(600);
    await userRequest();
    answer();
    expect((await early).assistant).toBe("Hello.");
    expect(await automatic("system_prompt_compose")).toEqual(held);
  });

  it("a recompute the user asks for is sent once; its later tries wait like the rest", async () => {
    saveKeys();
    respond = limitedFor(600);
    await deliver(1);
    const before = asked.length;
    await queue.enqueueProcessMessage(headers.get(1), { isPriority: true, forceRecompute: true });
    await pass(WORK);
    const sent = asked.length - before;
    await pass(5 * MINUTE);
    expect(sent).toBeGreaterThan(0);
    expect(asked).toHaveLength(before + sent);
    expect(pending()).toBe(1);
  });

  it("with Device Sync connected an email still takes another device's answers, and nothing is sent", async () => {
    saveKeys();
    respond = limitedFor(1800);
    await deliver(1);
    const before = asked.length;
    h.connected = true;
    h.peer = { summary: { blurb: "From another device." }, action: "archive", reply: { reply: "From another device.", replyValues: [] } };
    await pass(NEXT_TRY);
    expect(finished(1)).toEqual([true, true, true]);
    expect(pending()).toBe(0);
    expect(asked).toHaveLength(before);
  });

  it("no part of a key is kept: only a digest, and only in memory", async () => {
    saveKeys();
    respond = limitedFor(600);
    await userRequest();
    expect(Object.keys(session)).toHaveLength(1);
    expect(JSON.stringify(session)).not.toMatch(/synthetic|small-model|large-model|openai|anthropic/);
    expect(Object.keys(local).filter((k) => k.startsWith("aiRequestLimits"))).toEqual([]);
  });

  it("the backend runs these prompts on the tiers the add-on counts with", () => {
    const file = backendFile("src/config/systemPromptTiers.json");
    const { systemPromptConfigs: configs } = JSON.parse(fs.readFileSync(file, "utf8"));
    const served = { ...configs, system_prompt_action: configs.system_prompt_action_llm }; // what answers with a user's key
    expect(Object.fromEntries(Object.keys(TIER_OF).map((prompt) => [prompt, served[prompt].byok_tier]))).toEqual(TIER_OF);
  });
});

describe("the backend's rate limit (429)", () => {
  it("automatic requests wait as long as it asks, all of them together, and send little while it lasts", async () => {
    respond = () => limited(20);
    await deliver(1, 2, 3);
    const first = asked.length;
    expect(first).toBeLessThanOrEqual(6);
    await pass(5 * MINUTE);

    // No request goes out until 20 s after the latest refusal.
    const times = [...new Set(asked.map((r) => r.at))];
    for (let i = 1; i < times.length; i++) expect(times[i] - times[i - 1]).toBeGreaterThanOrEqual(20_000);
    // One request per summary and reply under way at each of the queue's tries, one a minute: the rest of a refused job
    // is not sent.
    expect(asked.length).toBeLessThanOrEqual(6 * 6);
    expect(pending()).toBe(3);

    respond = answered;
    await pass(2 * MINUTE);
    expect([1, 2, 3].map(finished)).toEqual(Array(3).fill([true, true, true]));
    expect(pending()).toBe(0);
  });

  it.each([
    ["the first round", () => limited(20)],
    ["a later round, once the waits are used up", ({ laterRound }) => (laterRound ? limited(60) : toolRound())],
  ])("an email whose reply alone was refused, in %s, keeps its place until the reply is written", async (_name, answer) => {
    onlyReplyMissing(1);
    respond = answer;
    await deliver(1);
    await pass(3 * MINUTE);
    expect(finished(1)).toEqual([true, true, false]);
    expect(pending()).toBe(1);

    respond = answered;
    await pass(3 * MINUTE);
    expect(finished(1)).toEqual([true, true, true]);
    expect(pending()).toBe(0);
  });

  it("an automatic request waits once: a limit renewed meanwhile holds it", async () => {
    await limits.noteRateLimited(20);
    const job = { automatic: true, held: false };
    const outcome = userRequest({ job });
    await pass(10_000);
    await limits.noteRateLimited(30);
    await pass(10_000);
    expect(await outcome).toEqual({ err: "Automatic AI requests are held." });
    expect(job.held).toBe(true);
    expect(asked).toHaveLength(0);
  });

  it("an automatic request refused with a 429 ends at once, and its job sends nothing more, even once the limit is over", async () => {
    respond = () => limited(20);
    const job = { automatic: true, held: false };
    const ended = vi.fn();
    void userRequest({ job }).then(ended);
    await pass(1000);
    expect(ended).toHaveBeenCalledWith(expect.objectContaining({ rate_limited: true }));
    expect(job.held).toBe(true);

    respond = answered;
    await pass(MINUTE);
    expect(await limits.rateLimitWaitMs()).toBe(0);
    expect(await userRequest({ job })).toEqual({ err: "Automatic AI requests are held." });
    expect(asked).toHaveLength(1);
  });

  it("a shorter limit does not cut a longer one", async () => {
    await limits.noteRateLimited(60);
    await limits.noteRateLimited(5);
    expect(await limits.rateLimitWaitMs()).toBe(MINUTE);
  });

  it("a waiting automatic request holds no worker slot", async () => {
    SETTINGS.maxAgentWorkers = 1;
    respond = () => limited(30);
    void userRequest();
    await pass(1000);
    respond = answered;
    await deliver(1);
    expect(asked).toHaveLength(1);

    const answer = await userRequest({ ignoreSemaphore: false });
    expect(answer.assistant).toBe("Hello.");
    expect(finished(1)).toEqual([false, false, false]);
    await pass(NEXT_TRY);
    expect(finished(1)).toEqual([true, true, true]);
  });

  it("a recompute the user asked for waits in place, and is not left for the queue's next try", async () => {
    await deliver(1);
    const before = asked.length;
    respond = (request) => (asked.length === before + 1 ? limited(12) : answered(request));
    await queue.enqueueProcessMessage(headers.get(1), { isPriority: true, forceRecompute: true });
    await pass(11_000);
    expect(asked).toHaveLength(before + 1);
    await pass(WORK);
    expect(asked.length).toBeGreaterThan(before + 1);
    expect(pending()).toBe(0);
  });

  it("a request the user started waits the whole time asked, then is answered", async () => {
    respond = () => (asked.length === 1 ? limited(12) : answered({}));
    const outcome = userRequest();
    await pass(11_000);
    expect(asked).toHaveLength(1);
    await pass(1000);
    expect((await outcome).assistant).toBe("Hello.");
    expect(asked).toHaveLength(2);
  });

  it.each([
    ["the longest wait the backend asks for", 60, 3],
    ["a short wait", 10, 13],
    ["a longer wait than a request may take", 600, 1],
  ])("it ends when the waits would pass two minutes, and says so: %s", async (_name, seconds, sends) => {
    respond = () => limited(seconds);
    const outcome = userRequest();
    await pass(3 * MINUTE);
    expect(await outcome).toEqual({ err: "TabMail is getting too many requests right now. Please try again in a few minutes.", rate_limited: true });
    expect(asked).toHaveLength(sends);
  });

  it.each([[undefined], [0]])("a 429 asking for %s seconds waits five", async (seconds) => {
    respond = () => (asked.length === 1 ? limited(seconds) : answered({}));
    const outcome = userRequest();
    await pass(4000);
    expect(asked).toHaveLength(1);
    await pass(1000);
    expect((await outcome).assistant).toBe("Hello.");
  });

  it("the user's Stop ends a wait at once", async () => {
    respond = () => limited(60);
    const abortController = new AbortController();
    const outcome = userRequest({ abortController });
    await pass(1000);
    abortController.abort();
    await settle();
    expect(await Promise.race([outcome, Promise.resolve("still waiting")])).toEqual({ err: "User cancelled response." });
    expect(asked).toHaveLength(1);
  });

  it("a Stop pressed while the 429 arrives ends the request without a wait", async () => {
    const abortController = new AbortController();
    respond = () => { abortController.abort(); return limited(60); };
    const outcome = userRequest({ abortController });
    await pass(1000);
    expect(await Promise.race([outcome, Promise.resolve("still waiting")])).toEqual({ err: "User cancelled response." });
    expect(asked).toHaveLength(1);
  });

  it("a later round that gives up on the rate limit says so, and keeps its finished tools", async () => {
    respond = ({ laterRound }) => (laterRound ? limited(60) : toolRound());
    const outcome = userRequest({ onToolExecution: async (calls) => calls.map((c) => ({ call_id: c.id, output: "{}" })) });
    await pass(3 * MINUTE);
    expect(await outcome).toEqual({
      err: "TabMail is getting too many requests right now. Please try again in a few minutes.",
      rate_limited: true,
      connection_lost: true,
      resume_conversation_state: { harmony_messages: [{ role: "tool", content: "{}", tool_call_id: "c1" }] },
    });
  });

  it("a later round of an automatic request waits in place, so its finished tools are kept", async () => {
    respond = () => [toolRound, () => limited(10), () => answered({})][asked.length - 1]();
    const job = { automatic: true, held: false };
    const ran = [];
    const outcome = userRequest({ job, onToolExecution: async (calls) => { ran.push(calls[0].id); return [{ call_id: calls[0].id, output: "{}" }]; } });
    await pass(11_000);
    expect((await outcome).assistant).toBe("Hello.");
    expect(ran).toEqual(["c1"]);
    expect(job.held).toBe(false);
  });
});
