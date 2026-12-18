/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A summary keeps the values its request hid: the add-on's send function lists the ones its stored texts hold, and a
// later request that sends the summary seeds them, so each is hidden again with that request's own placeholder and
// restored in its answer. Follows the iOS app's summary lists.

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../agent/modules/config.js", async (importOriginal) => ({
  ...(await importOriginal()),
  getBackendUrl: async () => "https://backend.example.com",
}));
vi.mock("../agent/modules/utils.js", async (importOriginal) => ({ ...(await importOriginal()), log: vi.fn() }));
vi.mock("../agent/modules/thinkBuffer.js", () => ({ setThink: vi.fn() }));
vi.mock("../chat/modules/privacySettings.js", async (importOriginal) => ({ ...(await importOriginal()), assertAiBackendAllowed: vi.fn() }));
vi.mock("../config/modules/webSearch.js", () => ({ getWebSearchEnabled: async () => false }));
vi.mock("../agent/modules/byokStorage.js", () => ({ buildByokPayload: async () => null }));
vi.mock("../agent/modules/supabaseAuth.js", () => ({
  getAccessToken: vi.fn(async () => "access-token"),
  isAuthError: (response) => response.status === 401 || response.status === 403,
  handleAuthError: vi.fn(async () => true),
}));

globalThis.window = globalThis.window || {};
globalThis.browser = {
  storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) }, onChanged: { addListener: vi.fn() } },
  runtime: { getManifest: () => ({ version: "9.8.7" }) },
};

const { sendChat, sendChatLoop } = await import("../agent/modules/llm.js");
const { PRIVACY_REFUSED, PrivacyLoopScope, bundledEngine } = await import("../agent/modules/privacyLoop.js");
const { TEXT_READER } = await import("../agent/modules/privacyFilter/exchange.js");

const CODE = { kind: "CODE", value: "739104" };
const PLACEHOLDER = /\[CODE_[a-z0-9]+\]/;

/** A backend that answers each request with `reply(sentText)`, the request's messages as sent. */
function backend(reply) {
  const fetchMock = vi.fn(async (_url, options) => {
    const sent = JSON.stringify(JSON.parse(options.body).messages);
    return new Response(JSON.stringify({ assistant: reply(sent) }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const sentTexts = (fetchMock) => fetchMock.mock.calls.map(([, options]) => JSON.stringify(JSON.parse(options.body).messages));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a summary's hidden values", () => {
  it("are listed from the answer's stored texts, and the list is no field of the answer's data", async () => {
    backend((sent) => `Sign in with ${sent.match(PLACEHOLDER)[0]}.`);
    const resp = await sendChat([{ role: "system", content: "system_prompt_summary", body: "Your verification code is 739104." }]);
    expect(resp.assistant).toBe("Sign in with 739104.");
    expect(resp.hiddenValues([resp.assistant])).toEqual([CODE]);
    expect(resp.hiddenValues(["Nothing to sign in with."])).toEqual([]);
    expect(Object.keys(resp)).not.toContain("hiddenValues");
    expect(structuredClone(resp)).not.toHaveProperty("hiddenValues");
  });

  it("are hidden again by a later request that sends the summary, and restored in its answer", async () => {
    const fetchMock = backend((sent) => `Your locker is ${sent.match(PLACEHOLDER)?.[0] ?? "unknown"}.`);
    const resp = await sendChat(
      [{ role: "system", content: "system_prompt_agent", summary: "Gym locker 739104 is yours. Room 12 is free." }],
      { privacySeeded: [CODE] },
    );
    const [sent] = sentTexts(fetchMock);
    expect(sent).not.toContain("739104");
    expect(sent).toMatch(PLACEHOLDER);
    // Ordinary text and a value nobody listed are sent as written.
    expect(sent).toContain("Room 12 is free.");
    expect(resp.assistant).toBe("Your locker is 739104.");
  });

  it("are seeded into a chain where it is made, and a request given a chain and seeds of its own is refused", async () => {
    const fetchMock = backend((sent) => `Locker ${sent.match(PLACEHOLDER)?.[0] ?? "unknown"}.`);
    const loop = sendChatLoop(PrivacyLoopScope.job(await bundledEngine()), TEXT_READER, [CODE]);
    const messages = [{ role: "system", content: "system_prompt_agent", user_reminders_json: "", summary: "Gym locker 739104." }];
    const resp = await sendChat(messages, { privacyLoop: loop });
    expect(sentTexts(fetchMock)[0]).not.toContain("739104");
    expect(resp.assistant).toBe("Locker 739104.");

    const refused = await sendChat(messages, { privacyLoop: sendChatLoop(PrivacyLoopScope.job(await bundledEngine()), TEXT_READER), privacySeeded: [CODE] });
    expect(refused).toMatchObject({ [PRIVACY_REFUSED]: true, err: expect.stringContaining("readerConflict") });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
