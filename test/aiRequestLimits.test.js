/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The limits automatic AI requests obey (#552): the user's own key rejected by its provider, and the backend's rate
// limit (429). The whole path runs for real: the message queue, the processor, the summary, action and reply generators
// and the request code. The server answers by the prompt it is asked for, and every request it gets is counted.

import { createHash } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 }); // minutes of fake time take real seconds

const h = vi.hoisted(() => ({ idb: {}, connected: false, peer: null, cleaned: [], bodiesRead: 0 }));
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
vi.mock("../agent/modules/senderFilter.js", () => ({ isInternalSender: async (m) => m.internal === true, computeRecipientStatus: async () => "" }));
vi.mock("../agent/modules/messagePrefilter.js", () => ({ analyzeEmailForReplyFilter: async () => ({ isNoReply: false, hasUnsubscribe: false, skipCachedReply: false }) }));
vi.mock("../agent/modules/tagHelper.js", () => ({ runThreadAggregation: async () => {} }));
vi.mock("../agent/modules/actionCache.js", () => ({
  beginAutomaticWork: () => ({}), finishAutomaticWork: () => {}, payloadKey: (k) => `action:${k}`, purgeExpired: vi.fn(), purgeMetadataOlderThan: vi.fn(),
  touchAction: async () => {}, getActionForUniqueKey: async (k) => h.idb[`action:${k}`] ?? null,
  setAction: async (m, action) => { h.idb[`action:${keyOf(m.id)}`] = action; return true; },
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
globalThis.window = globalThis.window || {};
globalThis.browser = {
  storage: { local: area(local), session: area(session), onChanged: { addListener: vi.fn() } },
  runtime: { getManifest: () => ({ version: "1.0.0" }) },
  messages: { get: async (id) => headers.get(id), query: async () => ({ messages: [] }) },
  folders: { query: async () => [inbox] }, accounts: { get: async () => null }, tmHdr: { getRepliedBulk: async () => [false] },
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
  Object.assign(h, { connected: false, peer: null, cleaned: [], bodiesRead: 0 });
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
    expect(asked).toHaveLength(0);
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
    respond = () => rejected("background");
    await userRequest();
    email(7).folder = { ...inbox, id: "archive", path: "/Archive", type: "archives" };
    await queue.enqueueProcessMessage(headers.get(7), { operationType: "tagCleanupOnLeaveInbox" });
    await pass(1000);
    expect(h.cleaned).toEqual([7]);
    expect(pending()).toBe(0);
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
