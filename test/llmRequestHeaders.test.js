/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The backend picks the add-on's prompts and chat tools by the protocol version
// it sends (`X-Client-Protocol`). Every completions request carries it: the
// first send, the retry after a rate limit, and the retry after a new sign-in.

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../agent/modules/config.js", async (importOriginal) => ({
  ...(await importOriginal()),
  getBackendUrl: async () => "https://backend.example.com",
}));
vi.mock("../agent/modules/utils.js", () => ({ log: vi.fn(), normalizeUnicode: (t) => t }));
vi.mock("../agent/modules/thinkBuffer.js", () => ({ setThink: vi.fn() }));
vi.mock("../chat/modules/privacySettings.js", () => ({ assertAiBackendAllowed: vi.fn() }));
vi.mock("../config/modules/webSearch.js", () => ({ getWebSearchEnabled: async () => false }));
vi.mock("../agent/modules/byokStorage.js", () => ({ buildByokPayload: async () => null }));
vi.mock("../chat/chat.js", () => ({ createNewAgentBubble: async () => ({ classList: { add() {} }, remove() {} }) }));
vi.mock("../chat/modules/helpers.js", () => ({ setBubbleText: vi.fn() }));
vi.mock("../agent/modules/supabaseAuth.js", () => ({
  noTokenText: async (signInText) => signInText,
  getAccessToken: vi.fn(async () => "access-token"),
  isAuthError: (response) => response.status === 401 || response.status === 403,
  handleAuthError: vi.fn(async () => true),
  consentPageUrl: vi.fn(async () => "https://site.example.com/consent.html?client=thunderbird"),
}));

const ADDON_VERSION = "9.8.7";
// One token per send: the first send, after the rate-limit wait, after the new sign-in.
const TOKENS = ["first-token", "after-wait-token", "after-sign-in-token"];

globalThis.window = globalThis.window || {};
globalThis.browser = {
  storage: {
    local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) },
    session: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}), remove: vi.fn(async () => {}) },
    onChanged: { addListener: vi.fn() },
  },
  runtime: { getManifest: () => ({ version: ADDON_VERSION }) },
};

const { SETTINGS } = await import("../agent/modules/config.js");
const { getAccessToken, handleAuthError } = await import("../agent/modules/supabaseAuth.js");
const { sendChatCompletions, takesStructuredJson, _testExports } = await import("../agent/modules/llm.js");

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("completions request headers", () => {
  beforeEach(() => {
    _testExports.resetForbiddenBackoff();
  });

  it("send the protocol version and the add-on version on the first send and on both retries", async () => {
    const responses = [
      json(429, { retry_after_seconds: 0.001 }), // first send: rate limited
      json(403, { error: "forbidden" }), // the retry after the wait: sign-in expired
      json(500, { error: "unavailable" }), // the retry after a new sign-in
    ];
    const fetchMock = vi.fn(async () => responses.shift());
    getAccessToken.mockClear();
    for (const token of TOKENS) getAccessToken.mockResolvedValueOnce(token);
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      sendChatCompletions({ messages: [{ role: "user", content: "hello" }] }, null, null, true),
    ).rejects.toThrow("Request failed after re-auth: 500");

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(getAccessToken).toHaveBeenCalledTimes(3);
    expect(SETTINGS.protocolVersion).toMatch(/^\d+\.\d+\.\d+$/);
    for (const [index, [, options]] of fetchMock.mock.calls.entries()) {
      expect(options.headers).toEqual({
        "Content-Type": "application/json",
        "Authorization": `Bearer ${TOKENS[index]}`,
        "X-Client-Version": ADDON_VERSION,
        "X-Client-Protocol": SETTINGS.protocolVersion,
      });
    }
    vi.unstubAllGlobals();
  });

  // A server that refuses every session the sign-in service renews is asked less and less often (#598).
  it("backs off longer after each call refused again with a renewed session", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fetchMock = vi.fn(async () => json(403, { error: "forbidden" }));
    vi.stubGlobal("fetch", fetchMock);
    const send = () => sendChatCompletions({ messages: [{ role: "user", content: "hello" }] }, null, null, true);
    try {
      await expect(send()).rejects.toThrow("Request failed after re-auth: 403");
      vi.setSystemTime(Date.now() + 1001);
      await expect(send()).rejects.toThrow("Request failed after re-auth: 403");
      vi.setSystemTime(Date.now() + 1001);
      await expect(send()).rejects.toThrow("backing off");
      expect(fetchMock).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  // The consent error names the sign-in project's consent page (supabaseAuth's consentPageUrl, both modes pinned
  // in devSignInProject), awaited: never "[object Promise]".
  it("names the sign-in project's consent page when consent is required", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(403, { error: "consent_required" })));
    handleAuthError.mockResolvedValueOnce("consent_required");
    await expect(
      sendChatCompletions({ messages: [{ role: "user", content: "hello" }] }, null, null, true),
    ).rejects.toThrow("Please complete consent here: https://site.example.com/consent.html?client=thunderbird");
    vi.unstubAllGlobals();
  });

  // The add-on's series edits (a new start resets the series, an end alone
  // changes only the length, an edit of every occurrence named at its first
  // one) are described by the backend's calendar edit text from protocol
  // 1.11.4. Below it, the model is told an occurrence it names is ignored on
  // "all". At least, not exactly: a later raise must not have to edit this.
  it("asks for the calendar edit text that describes its series edits (protocol 1.11.4 or later)", () => {
    const parts = (version) => version.split(".").map(Number);
    const [major, minor, patch] = parts(SETTINGS.protocolVersion);
    const [minMajor, minMinor, minPatch] = parts("1.11.4");
    const atLeast =
      major !== minMajor ? major > minMajor
        : minor !== minMinor ? minor > minMinor
          : patch >= minPatch;
    expect(atLeast, `protocol ${SETTINGS.protocolVersion}`).toBe(true);
  });

  // The calendar read, edit and delete texts name the form a time in the hour
  // the clocks repeat is printed and taken back in ("... (UTC-4)") from
  // protocol 1.11.6. Below it, the model is not told what the offset means.
  it("asks for the calendar texts that name the repeated hour's offset form (protocol 1.11.6 or later)", () => {
    const parts = (version) => version.split(".").map(Number);
    const [major, minor, patch] = parts(SETTINGS.protocolVersion);
    const [minMajor, minMinor, minPatch] = parts("1.11.6");
    const atLeast =
      major !== minMajor ? major > minMajor
        : minor !== minMinor ? minor > minMinor
          : patch >= minPatch;
    expect(atLeast, `protocol ${SETTINGS.protocolVersion}`).toBe(true);
  });

  // A request the privacy filter sends carries placeholders and the flag that says so; the backend tells the model
  // what they mean, and sends the summary, the precache reply and every compose edit as one JSON object, from
  // protocol 2.0.0. Below it, the model is not told about the placeholders, and those answers come as labelled text.
  it("asks for the texts that explain the privacy filter's placeholders, with JSON answers (protocol 2.0.0 or later)", () => {
    const parts = (version) => version.split(".").map(Number);
    const [major, minor, patch] = parts(SETTINGS.protocolVersion);
    const [minMajor, minMinor, minPatch] = parts("2.0.0");
    const atLeast =
      major !== minMajor ? major > minMajor
        : minor !== minMinor ? minor > minMinor
          : patch >= minPatch;
    expect(atLeast, `protocol ${SETTINGS.protocolVersion}`).toBe(true);
    expect(takesStructuredJson()).toBe(true);
  });

  // The calendar edit and delete tools say which occurrences the user means (which_ones) from protocol 2.0.2. Below it
  // they give a scope of the old kind, which the add-on no longer takes: every change would be asked about again.
  it("asks for the calendar tools that sort which occurrences the user means (protocol 2.0.2 or later)", () => {
    const parts = (version) => version.split(".").map(Number);
    const [major, minor, patch] = parts(SETTINGS.protocolVersion);
    const [minMajor, minMinor, minPatch] = parts("2.0.2");
    const atLeast =
      major !== minMajor ? major > minMajor
        : minor !== minMinor ? minor > minMinor
          : patch >= minPatch;
    expect(atLeast, `protocol ${SETTINGS.protocolVersion}`).toBe(true);
  });
});
