/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A summary the privacy filter stopped (a filter failure, or an answer holding a placeholder the request did not carry)
// costs one send per process: the queue asks for it again at every pass, and each pass would pay a model call for the
// same refusal. A summary that failed for any other reason is asked for again, as before. The
// summary's JSON is restored after its own parse (STRUCTURED_JSON_READER).

import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({ sendChat: vi.fn() }));

vi.mock("../agent/modules/llm.js", () => ({
  requestSettings: async () => ({ webSearchEnabled: false, byok: null }),
  sendChat: (...args) => h.sendChat(...args),
  processSummaryJson: () => null,
  STRUCTURED_JSON_READER: { kind: "json", read: () => null },
}));
vi.mock("../agent/modules/idbStorage.js", () => ({ get: async () => ({}), set: async () => {}, getAllKeys: async () => [] }));
vi.mock("../agent/modules/utils.js", () => ({
  extractBodyFromParts: async () => "Hello",
  getRealSubject: async () => "Synthetic subject",
  getUniqueMessageKey: async () => "acct:/INBOX:synthetic@example.com",
  indexHeader: () => {},
  log: () => {},
  safeGetFull: async () => ({ parts: [] }),
  saveChatLog: () => {},
  stripHtml: (html) => html,
}));
vi.mock("../agent/modules/deviceSync.js", () => ({ probeAICache: async () => null }));
vi.mock("../agent/modules/promptGenerator.js", () => ({ getUserKBPrompt: async () => "" }));
vi.mock("../chat/modules/helpers.js", () => ({ formatTimestampForAgent: () => "Monday", getUserName: async () => "Example User" }));
vi.mock("../agent/modules/messagePrefilter.js", () => ({ analyzeEmailForReplyFilter: async () => ({ isNoReply: false, hasUnsubscribe: false }) }));
vi.mock("../agent/modules/senderFilter.js", () => ({ computeRecipientStatus: async () => null }));

globalThis.browser = {
  storage: { session: { get: async () => ({}), set: async () => {}, remove: async () => {} },  local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: () => {} } },
  runtime: { getManifest: () => ({ version: "9.8.7" }) },
};

const { generateSummary } = await import("../agent/modules/summaryGenerator.js");
const { _resetPrivacyRefusedJobs, PRIVACY_REFUSED } = await import("../agent/modules/privacyLoop.js");

const header = { id: 1, headerMessageId: "synthetic@example.com", subject: "Synthetic subject", author: "a@example.com", date: new Date() };

beforeEach(() => {
  _resetPrivacyRefusedJobs();
  h.sendChat.mockReset();
});

describe("a summary the privacy filter stopped", () => {
  it("is sent once per process; a plain failure is sent again", async () => {
    h.sendChat.mockResolvedValue({ err: "stopped", [PRIVACY_REFUSED]: true });
    for (let pass = 0; pass < 3; pass++) expect(await generateSummary(header)).toBeNull();
    expect(h.sendChat).toHaveBeenCalledTimes(1);

    _resetPrivacyRefusedJobs();
    h.sendChat.mockReset();
    h.sendChat.mockResolvedValue(null);
    for (let pass = 0; pass < 3; pass++) expect(await generateSummary(header)).toBeNull();
    expect(h.sendChat).toHaveBeenCalledTimes(3);
  });

  it("declares the JSON reader", async () => {
    h.sendChat.mockResolvedValue(null);
    await generateSummary(header);
    expect(h.sendChat.mock.calls[0][1].privacyReader).toEqual({ kind: "json", read: expect.any(Function) });
  });
});
