/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// chatHistoryQueue.test.js — Tests for agent/modules/chatHistoryQueue.js
//
// The module manages a persistent queue of chat sessions in browser.storage.local.

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock('../agent/modules/config.js', () => ({
  SETTINGS: { verboseLogging: false, debugLogging: false, debugMode: false, logTruncateLength: 100, getFullDiag: {} },
}));
vi.mock('../agent/modules/thinkBuffer.js', () => ({
  getAndClearThink: vi.fn(() => null),
}));
vi.mock('../agent/modules/quoteAndSignature.js', () => ({}));

// In-memory storage mock
let storageData = {};

globalThis.browser = {
  storage: {
    local: {
      get: vi.fn(async (keyOrObj) => {
        if (typeof keyOrObj === 'string') {
          return { [keyOrObj]: storageData[keyOrObj] ?? undefined };
        }
        const result = {};
        for (const [k, def] of Object.entries(keyOrObj)) {
          result[k] = storageData[k] !== undefined ? storageData[k] : def;
        }
        return result;
      }),
      set: vi.fn(async (obj) => {
        for (const [k, v] of Object.entries(obj)) {
          storageData[k] = v;
        }
      }),
      remove: vi.fn(async (key) => {
        delete storageData[key];
      }),
    },
  },
};

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

const { loadChatHistoryQueue } = await import('../agent/modules/chatHistoryQueue.js');

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

beforeEach(() => {
  storageData = {};
  vi.clearAllMocks();
});

describe('loadChatHistoryQueue', () => {
  it('returns empty array when storage is empty', async () => {
    const result = await loadChatHistoryQueue();
    expect(result).toEqual([]);
  });

  it('returns stored queue', async () => {
    const queue = [{ id: 'test-1', timestamp: Date.now(), remembered: false, messages: [] }];
    storageData.chat_history_queue = queue;
    const result = await loadChatHistoryQueue();
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('test-1');
  });

  it('sanitizes message content on load', async () => {
    storageData.chat_history_queue = [{
      id: 'test-1',
      timestamp: Date.now(),
      remembered: false,
      messages: [{ role: 'user', content: 'hello\x00world' }],
    }];
    const result = await loadChatHistoryQueue();
    expect(result[0].messages[0].content).toBe('helloworld');
  });
});

describe('the one-time memory migration', () => {
  it('indexes each session an old version queued, as one row, once', async () => {
    const rows = [];
    vi.doMock('../fts/nativeEngine.js', () => ({
      nativeMemorySearch: { indexBatch: vi.fn(async (batch) => { rows.push(...batch); return { ok: true, count: batch.length }; }) },
    }));
    const at = Date.now() - 86400000;
    storageData.chat_history_queue = [
      { id: 'one', timestamp: at, remembered: true, messages: [
        { role: 'assistant', content: '[automated greeting]' },
        { role: 'user', content: 'planning a move' },
        { role: 'assistant', content: 'Here is a checklist.' },
      ] },
      { id: 'two', timestamp: at + 1, remembered: false, messages: [{ role: 'user', content: 'and the boxes?' }] },
    ];
    const { migrateExistingChatHistory } = await import('../fts/memoryIndexer.js');

    expect(await migrateExistingChatHistory()).toMatchObject({ ok: true, migrated: true });
    expect(rows).toEqual([
      expect.objectContaining({ memId: 'chat:one', content: '[USER]: planning a move\n\n[AGENT]: Here is a checklist.', dateMs: at }),
      expect.objectContaining({ memId: 'chat:two', content: '[USER]: and the boxes?', dateMs: at + 1 }),
    ]);

    expect(await migrateExistingChatHistory()).toMatchObject({ ok: true, migrated: false });
    expect(rows).toHaveLength(2);
  });
});
