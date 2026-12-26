/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The real move and delete listeners tell the queue which emails are gone, so that one it leaves alone does not stay (#658).

import { beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const event = (take) => ({ addListener: (listener) => take?.(listener), removeListener: () => {} });
  const listeners = {};
  globalThis.browser = {
    messages: { onMoved: event((l) => { listeners.moved = l; }), onDeleted: event((l) => { listeners.deleted = l; }), onUpdated: event(), get: async () => null },
    storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: event() },
  };
  return { gone: [], listeners };
});
vi.mock("../agent/modules/messageProcessorQueue.js", () => ({
  enqueueProcessMessage: vi.fn(async () => {}),
  dropWaitingMessages: vi.fn(async (isGone) => { h.gone.push(...KEYS.filter(isGone)); }),
}));
vi.mock("../agent/modules/utils.js", async (original) => ({
  ...(await original()), log: vi.fn(),
  getUniqueMessageKey: async (m) => `${m.folder.accountId}:${m.folder.path}:${m.headerMessageId}`,
  removeHeaderIndexForDeletedMessage: vi.fn(async () => {}), updateHeaderIndexForMovedMessage: vi.fn(async () => {}),
}));
vi.mock("../agent/modules/actionCache.js");
vi.mock("../agent/modules/autoUpdateUserPrompt.js");
vi.mock("../agent/modules/eventLogger.js");
vi.mock("../agent/modules/idbStorage.js");
vi.mock("../agent/modules/tagHelper.js", () => ({ ACTION_TAG_IDS: {}, recomputeThreadForInboxMessage: vi.fn(async () => {}) }));
vi.mock("../fts/incrementalIndexer.js", () => ({ onMessageMoved: vi.fn(async () => {}), onMessageDeleted: vi.fn(async () => {}), onNewMailReceived: vi.fn(async () => {}) }));
vi.mock("../theme/modules/snippetCache.js", () => ({ moveSnippet: vi.fn(async () => {}), removeSnippet: vi.fn(async () => {}) }));

const folder = (name, type) => ({ accountId: "acc", path: `/${name}`, name, type, specialUse: [type] });
const INBOX = folder("INBOX", "inbox"), TRASH = folder("Trash", "trash"), WORK = folder("Work", "");
const mail = (id, where) => ({ id, headerMessageId: `m${id}@example.com`, folder: where });
const KEYS = [1, 2, 3].map((id) => `acc:/INBOX:m${id}@example.com`);

beforeEach(async () => {
  h.gone = [];
  vi.resetModules();
  (await import("../agent/modules/onMoved.js")).attachOnMovedListeners({ scheduleSweep: false });
});

it("emails that were deleted are gone", async () => {
  await h.listeners.deleted({ messages: [mail(1, INBOX), mail(3, INBOX)] });
  expect(h.gone).toEqual([KEYS[0], KEYS[2]]);
});

it("an email moved out of the inbox, as to the trash, is gone from it; one moved between other folders changes nothing", async () => {
  await h.listeners.moved({ messages: [mail(1, INBOX), mail(2, WORK)] }, { messages: [mail(1, TRASH), mail(2, TRASH)] });
  expect(h.gone).toEqual([KEYS[0]]);
});
