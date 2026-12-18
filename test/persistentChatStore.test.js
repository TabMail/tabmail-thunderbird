/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// persistentChatStore.test.js — Tests for chat/modules/persistentChatStore.js
//
// Tests persistent turn storage: load/save, budget enforcement, turn conversion,
// KB cursor helpers, migration, ID generation.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// globalThis.browser mock
// ---------------------------------------------------------------------------
const storageData = {};
const removedKeys = [];

globalThis.browser = {
  storage: {
    local: {
      get: vi.fn(async (keysOrDefault) => {
        if (typeof keysOrDefault === 'string') {
          return { [keysOrDefault]: storageData[keysOrDefault] ?? undefined };
        }
        if (Array.isArray(keysOrDefault)) {
          const result = {};
          for (const k of keysOrDefault) {
            result[k] = storageData[k] ?? undefined;
          }
          return result;
        }
        const result = {};
        for (const [k, def] of Object.entries(keysOrDefault)) {
          result[k] = storageData[k] !== undefined ? storageData[k] : def;
        }
        return result;
      }),
      set: vi.fn(async (obj) => {
        for (const [k, v] of Object.entries(obj)) {
          storageData[k] = v;
        }
      }),
      remove: vi.fn(async (keys) => {
        const keyList = Array.isArray(keys) ? keys : [keys];
        for (const k of keyList) {
          delete storageData[k];
          removedKeys.push(k);
        }
      }),
    },
  },
  runtime: {
    sendMessage: vi.fn(async () => undefined),
  },
};

// ---------------------------------------------------------------------------
// IDB mock for thinking storage
// ---------------------------------------------------------------------------
const idbData = {};

vi.mock('../agent/modules/idbStorage.js', () => ({
  get: vi.fn(async (keys) => {
    if (keys === null) {
      return { ...idbData };
    }
    let defaults = null;
    if (typeof keys === 'object' && !Array.isArray(keys)) {
      defaults = keys;
      keys = Object.keys(keys);
    }
    const keyArr = Array.isArray(keys) ? keys : [keys];
    const out = {};
    for (const k of keyArr) {
      if (idbData[k] !== undefined) out[k] = idbData[k];
    }
    if (defaults) {
      for (const [k, defVal] of Object.entries(defaults)) {
        if (!(k in out)) out[k] = defVal;
      }
    }
    return out;
  }),
  set: vi.fn(async (obj) => {
    for (const [k, v] of Object.entries(obj)) {
      idbData[k] = v;
    }
  }),
  remove: vi.fn(async (keys) => {
    const keyList = Array.isArray(keys) ? keys : [keys];
    for (const k of keyList) {
      delete idbData[k];
    }
  }),
  getAllKeys: vi.fn(async () => Object.keys(idbData)),
}));

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------
vi.mock('../agent/modules/utils.js', () => ({
  log: vi.fn(),
}));

vi.mock('../chat/modules/helpers.js', () => ({
  renderToPlainText: vi.fn(async (text) => text),
  extractPlainTextFromHtml: vi.fn((html) => html),
}));

vi.mock('../fts/memoryIndexer.js', () => ({
  indexChatTurn: vi.fn(async () => {}),
}));

// ---------------------------------------------------------------------------
// Import after mocks
// ---------------------------------------------------------------------------
import {
  loadTurns,
  changeTurns,
  enforceBudget,
  loadMeta,
  saveMeta,
  saveMetaImmediate,
  loadIdMap,
  saveIdMapImmediate,
  turnToLLMMessage,
  turnsToLLMMessages,
  filterAndConvertTurns,
  getTurnsAfterCursor,
  advanceCursor,
  generateTurnId,
  migrateFromSessions,
  appendTurn,
  indexTurnToFTS,
  saveThinking,
  loadThinkingBatch,
  removeThinking,
  clearAllThinking,
} from '../chat/modules/persistentChatStore.js';

describe('persistentChatStore', () => {
  beforeEach(() => {
    for (const key of Object.keys(storageData)) {
      delete storageData[key];
    }
    for (const key of Object.keys(idbData)) {
      delete idbData[key];
    }
    removedKeys.length = 0;
    vi.clearAllMocks();
  });

  // --- loadTurns ---
  describe('loadTurns', () => {
    it('should return empty array when no data in storage', async () => {
      const turns = await loadTurns();
      expect(turns).toEqual([]);
    });

    it('should return stored turns array', async () => {
      const fakeTurns = [
        { _id: '1', role: 'user', content: 'hello' },
        { _id: '2', role: 'assistant', content: 'hi' },
      ];
      storageData['chat_turns'] = fakeTurns;
      const turns = await loadTurns();
      expect(turns).toEqual(fakeTurns);
    });

    it('should return empty array when stored value is not an array', async () => {
      storageData['chat_turns'] = 'corrupted';
      const turns = await loadTurns();
      expect(turns).toEqual([]);
    });

    it('should return empty array when storage throws', async () => {
      browser.storage.local.get.mockRejectedValueOnce(new Error('read fail'));
      const turns = await loadTurns();
      expect(turns).toEqual([]);
    });

    it('ignores changes an earlier version left saved, before the migration removes them', async () => {
      // After an update, Chat History or the background can read the turns
      // before the chat window's migration removes the retired saved changes.
      const committed = [{ _id: 'kept', _ts: 100, role: 'user', content: 'kept', _masked: null }];
      storageData['chat_turns'] = committed;
      storageData['chat_turns_pending'] = [
        { id: 'old-1', op: { clear: true } },
        { id: 'old-2', op: { append: [{ _id: 'retired', _ts: 200, role: 'user', content: 'retired' }] } },
      ];
      expect(await loadTurns()).toEqual(committed);
      const msgs = await filterAndConvertTurns();
      expect(msgs.map(m => m.content)).toEqual(['kept']);
      expect(storageData['chat_turns']).toEqual(committed);
    });
  });

  // --- changeTurns ---
  describe('changeTurns', () => {
    it('sends the operation to the background and returns its answer', async () => {
      browser.runtime.sendMessage.mockResolvedValueOnce({ applied: true, removed: 2 });
      await expect(changeTurns({ keepFrom: 5 })).resolves.toEqual({ applied: true, removed: 2 });
      const [message] = browser.runtime.sendMessage.mock.calls[0];
      expect(message).toEqual({ command: 'chat-turns-change', op: { keepFrom: 5 } });
    });

    it('rejects when the background did not apply the change', async () => {
      browser.runtime.sendMessage.mockResolvedValueOnce(undefined);
      await expect(changeTurns({ clear: true })).rejects.toThrow('did not apply');
      browser.runtime.sendMessage.mockResolvedValueOnce({ applied: false, error: 'synthetic' });
      await expect(changeTurns({ clear: true })).rejects.toThrow('synthetic');
    });
  });

  // --- enforceBudget ---
  describe('enforceBudget', () => {
    it('should not evict when within limits', () => {
      const turns = [
        { _id: '1', _chars: 100, _type: 'user' },
        { _id: '2', _chars: 100, _type: 'assistant' },
      ];
      const evicted = enforceBudget(turns);
      expect(evicted).toEqual([]);
      expect(turns.length).toBe(2);
    });

    it('should evict oldest turns when exceeding message limit (MAX_EXCHANGES*2=100)', () => {
      // Create 102 turns (51 exchanges) to exceed 50 exchange limit
      const turns = [];
      for (let i = 0; i < 102; i++) {
        turns.push({ _id: String(i), _chars: 10, _type: i % 2 === 0 ? 'user' : 'assistant' });
      }
      const evicted = enforceBudget(turns);
      expect(evicted.length).toBe(2);
      expect(turns.length).toBe(100);
      expect(evicted[0]._id).toBe('0');
      expect(evicted[1]._id).toBe('1');
    });

    it('should evict turns when char budget is exceeded', () => {
      // MAX_EXCHANGES * CHARS_PER_EXCHANGE = 50 * 500 = 25000, counted from the turns
      const turns = [
        { _id: '1', _chars: 20000, _type: 'user' },
        { _id: '2', _chars: 10000, _type: 'assistant' },
      ];
      const evicted = enforceBudget(turns);
      expect(evicted.length).toBe(1);
      expect(evicted[0]._id).toBe('1');
      expect(turns.map(t => t._id)).toEqual(['2']);
    });

    it('should protect head turn when it is a session boundary', () => {
      const turns = [];
      // Put a session_break at the very front, then exceed limits
      turns.push({ _id: 'sb', _chars: 0, _type: 'session_break' });
      for (let i = 0; i < 101; i++) {
        turns.push({ _id: String(i), _chars: 10, _type: i % 2 === 0 ? 'user' : 'assistant' });
      }
      enforceBudget(turns);
      // The session_break at index 0 should be protected when it's the last session boundary
      // and eviction should stop
      expect(turns[0]._type).toBe('session_break');
    });

    it('should not evict when turns is empty', () => {
      const turns = [];
      const evicted = enforceBudget(turns);
      expect(evicted).toEqual([]);
    });
  });

  // --- loadMeta ---
  describe('loadMeta', () => {
    it('should return defaults when no data in storage', async () => {
      const meta = await loadMeta();
      expect(meta).toEqual({
        lastActivityTs: 0,
        lastKbUpdateTs: 0,
        kbCursorId: null,
      });
    });

    it('should return stored metadata', async () => {
      const fakeMeta = { lastActivityTs: 123, lastKbUpdateTs: 789, kbCursorId: 'abc' };
      storageData['chat_meta'] = fakeMeta;
      const meta = await loadMeta();
      expect(meta).toEqual(fakeMeta);
    });

    it('should return defaults when storage throws', async () => {
      browser.storage.local.get.mockRejectedValueOnce(new Error('fail'));
      const meta = await loadMeta();
      expect(meta.lastActivityTs).toBe(0);
    });
  });

  // --- saveMetaImmediate ---
  describe('saveMetaImmediate', () => {
    it('should save meta to storage', async () => {
      const meta = { lastActivityTs: 100, kbCursorId: null };
      await saveMetaImmediate(meta);
      expect(storageData['chat_meta']).toEqual(meta);
    });
  });

  // --- loadIdMap ---
  describe('loadIdMap', () => {
    it('should return defaults when no data in storage', async () => {
      const idMap = await loadIdMap();
      expect(idMap).toEqual({
        entries: [],
        nextNumericId: 1,
        freeIds: [],
        refCounts: [],
      });
    });

    it('should return stored idMap data', async () => {
      const data = {
        entries: [[1, 'real-id-1']],
        nextNumericId: 2,
        freeIds: [],
        refCounts: [[1, 3]],
      };
      storageData['chat_id_map'] = data;
      const idMap = await loadIdMap();
      expect(idMap.entries).toEqual([[1, 'real-id-1']]);
      expect(idMap.nextNumericId).toBe(2);
    });

    it('should return defaults when storage throws', async () => {
      browser.storage.local.get.mockRejectedValueOnce(new Error('fail'));
      const idMap = await loadIdMap();
      expect(idMap.entries).toEqual([]);
      expect(idMap.nextNumericId).toBe(1);
    });
  });

  // --- saveIdMapImmediate ---
  describe('saveIdMapImmediate', () => {
    it('should save idMap to storage', async () => {
      const idMap = new Map([[1, 'real-id-1']]);
      const refCounts = new Map([[1, 2]]);
      await saveIdMapImmediate(idMap, 2, [], refCounts);
      const saved = storageData['chat_id_map'];
      expect(saved.entries).toEqual([[1, 'real-id-1']]);
      expect(saved.nextNumericId).toBe(2);
      expect(saved.refCounts).toEqual([[1, 2]]);
    });

    it('should handle empty maps', async () => {
      const idMap = new Map();
      await saveIdMapImmediate(idMap, 1, [3, 4], null);
      const saved = storageData['chat_id_map'];
      expect(saved.entries).toEqual([]);
      expect(saved.freeIds).toEqual([3, 4]);
      expect(saved.refCounts).toEqual([]);
    });
  });

  // --- turnToLLMMessage ---
  describe('turnToLLMMessage', () => {
    it('should strip _-prefixed keys', () => {
      const turn = { _id: '1', _ts: 100, _type: 'user', _chars: 5, role: 'user', content: 'hello' };
      const msg = turnToLLMMessage(turn);
      expect(msg).toEqual({ role: 'user', content: 'hello' });
      expect(msg._id).toBeUndefined();
      expect(msg._ts).toBeUndefined();
    });

    it('should preserve non-underscore keys', () => {
      const turn = { role: 'assistant', content: 'hi', tool_calls: [] };
      const msg = turnToLLMMessage(turn);
      expect(msg).toEqual({ role: 'assistant', content: 'hi', tool_calls: [] });
    });
  });

  // --- turnsToLLMMessages ---
  describe('turnsToLLMMessages', () => {
    it('should convert array of turns', async () => {
      const turns = [
        { _id: '1', role: 'user', content: 'hello', _masked: null },
        { _id: '2', role: 'assistant', content: 'hi', _masked: null },
      ];
      const msgs = await turnsToLLMMessages(turns);
      expect(msgs).toEqual([
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'hi' },
      ]);
    });

    it('should return empty array for empty input', async () => {
      expect(await turnsToLLMMessages([])).toEqual([]);
    });

    it('turnsToLLMMessages output for assistant turns has no thinking field', async () => {
      const turns = [{ _id: '1', role: 'assistant', content: 'Hi', _masked: null }];
      const msgs = await turnsToLLMMessages(turns);
      expect(msgs).toEqual([{ role: 'assistant', content: 'Hi' }]);
      expect(msgs[0].thinking).toBeUndefined();
    });
  });

  // --- filterAndConvertTurns ---
  describe('filterAndConvertTurns', () => {
    it('should return all turns when no kb_last_summarized_ts', async () => {
      const turns = [
        { _id: '1', _ts: 100, role: 'user', content: 'hello', _masked: null },
        { _id: '2', _ts: 200, role: 'assistant', content: 'hi', _masked: null },
      ];
      storageData['chat_turns'] = turns;
      const msgs = await filterAndConvertTurns();
      expect(msgs.length).toBe(2);
      expect(msgs[0].content).toBe('hello');
    });

    it('should drop turns before session_break that predates kb marker', async () => {
      storageData['kb_last_summarized_ts'] = 500;
      const turns = [
        { _id: '1', _ts: 100, _type: 'user', role: 'user', content: 'old' },
        { _id: '2', _ts: 200, _type: 'session_break', role: 'system', content: '' },
        { _id: '3', _ts: 600, _type: 'user', role: 'user', content: 'new', _masked: null },
      ];
      storageData['chat_turns'] = turns;
      const msgs = await filterAndConvertTurns();
      expect(msgs.length).toBe(1);
      expect(msgs[0].content).toBe('new');
    });

    it('should keep all turns when session_break is after kb marker', async () => {
      storageData['kb_last_summarized_ts'] = 50;
      const turns = [
        { _id: '1', _ts: 100, _type: 'user', role: 'user', content: 'a' },
        { _id: '2', _ts: 200, _type: 'session_break', role: 'system', content: '' },
        { _id: '3', _ts: 300, _type: 'user', role: 'user', content: 'b' },
      ];
      storageData['chat_turns'] = turns;
      const msgs = await filterAndConvertTurns();
      // session_break at ts=200 > marker 50, so no cutting
      expect(msgs.length).toBe(3);
    });
  });

  // --- getTurnsAfterCursor ---
  describe('getTurnsAfterCursor', () => {
    const turns = [
      { _id: 'a', content: '1' },
      { _id: 'b', content: '2' },
      { _id: 'c', content: '3' },
    ];

    it('should return all turns when cursor is null', () => {
      const result = getTurnsAfterCursor(turns, { kbCursorId: null });
      expect(result.length).toBe(3);
    });

    it('should return turns after cursor position', () => {
      const result = getTurnsAfterCursor(turns, { kbCursorId: 'a' });
      expect(result.length).toBe(2);
      expect(result[0]._id).toBe('b');
    });

    it('should return empty array when cursor is at last turn', () => {
      const result = getTurnsAfterCursor(turns, { kbCursorId: 'c' });
      expect(result.length).toBe(0);
    });

    it('should return all turns when cursor ID is evicted (not found)', () => {
      const result = getTurnsAfterCursor(turns, { kbCursorId: 'evicted' });
      expect(result.length).toBe(3);
    });
  });

  // --- advanceCursor ---
  describe('advanceCursor', () => {
    it('should set kbCursorId on meta and call saveMeta', () => {
      const meta = { kbCursorId: null };
      advanceCursor(meta, 'turn-42');
      expect(meta.kbCursorId).toBe('turn-42');
    });
  });

  // --- generateTurnId ---
  describe('generateTurnId', () => {
    it('should return a string', () => {
      const id = generateTurnId();
      expect(typeof id).toBe('string');
    });

    it('should contain a timestamp prefix', () => {
      const before = Date.now();
      const id = generateTurnId();
      const after = Date.now();
      const ts = parseInt(id.split('-')[0], 10);
      expect(ts).toBeGreaterThanOrEqual(before);
      expect(ts).toBeLessThanOrEqual(after);
    });

    it('should generate unique IDs', () => {
      const ids = new Set();
      for (let i = 0; i < 100; i++) {
        ids.add(generateTurnId());
      }
      expect(ids.size).toBe(100);
    });
  });

  // --- migrateFromSessions ---
  describe('migrateFromSessions', () => {
    it('should run v1 migration (remove old keys) when flag not set', async () => {
      storageData['chat_history_queue'] = [1, 2, 3];
      storageData['chat_history_queue_config'] = { x: 1 };
      await migrateFromSessions();
      expect(removedKeys).toContain('chat_history_queue');
      expect(removedKeys).toContain('chat_history_queue_config');
      expect(storageData['chat_turns_migration_v1']).toBeDefined();
    });

    it('should skip v1 migration when flag is already set', async () => {
      storageData['chat_turns_migration_v1'] = Date.now();
      storageData['chat_turns_migration_v2'] = Date.now();
      storageData['chat_turns_migration_v3'] = Date.now();
      await migrateFromSessions();
      expect(removedKeys.length).toBe(0);
    });

    it('should run v3 migration (remove the persisted turns queue) once', async () => {
      storageData['chat_turns_migration_v1'] = Date.now();
      storageData['chat_turns_migration_v2'] = Date.now();
      storageData['chat_turns_pending'] = [{ id: 'old', op: { clear: true } }];
      storageData['chat_turns'] = [{ _id: 'kept' }];
      await migrateFromSessions();
      expect('chat_turns_pending' in storageData).toBe(false);
      expect(storageData['chat_turns']).toEqual([{ _id: 'kept' }]);
      expect(storageData['chat_turns_migration_v3']).toBeDefined();
      removedKeys.length = 0;
      await migrateFromSessions();
      expect(removedKeys.length).toBe(0);
    });

    it('keeps the v3 migration pending when removing the persisted turns queue fails', async () => {
      storageData['chat_turns_migration_v1'] = Date.now();
      storageData['chat_turns_migration_v2'] = Date.now();
      storageData['chat_turns_pending'] = [{ id: 'old', op: { clear: true } }];
      browser.storage.local.remove.mockRejectedValueOnce(new Error('synthetic remove failure'));
      await migrateFromSessions();
      expect(storageData['chat_turns_pending']).toBeDefined();
      expect(storageData['chat_turns_migration_v3']).toBeUndefined();
      await migrateFromSessions();
      expect('chat_turns_pending' in storageData).toBe(false);
      expect(storageData['chat_turns_migration_v3']).toBeDefined();
    });

    it('should run v2 migration (FTS clear) when flag not set', async () => {
      storageData['chat_turns_migration_v1'] = Date.now();
      await migrateFromSessions();
      expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'fts', cmd: 'memoryClear' })
      );
      expect(storageData['chat_turns_migration_v2']).toBeDefined();
    });

    it('should not throw when FTS clear fails in v2', async () => {
      storageData['chat_turns_migration_v1'] = Date.now();
      browser.runtime.sendMessage.mockRejectedValueOnce(new Error('fts fail'));
      await expect(migrateFromSessions()).resolves.toBeUndefined();
      // v2 flag still set despite FTS failure
      expect(storageData['chat_turns_migration_v2']).toBeDefined();
    });
  });

  // --- appendTurn ---
  describe('appendTurn', () => {
    it('adds the turn to the window copy and sends only that turn to the store', async () => {
      browser.runtime.sendMessage.mockResolvedValueOnce({ applied: true, removed: 0 });
      const turns = [{ _id: 'shown-only', _chars: 1 }];
      const turn = { _id: '1', _chars: 50, role: 'user', content: 'hello' };
      const { evictedTurns } = await appendTurn(turn, turns);
      expect(turns.map(t => t._id)).toEqual(['shown-only', '1']);
      expect(browser.runtime.sendMessage.mock.calls[0][0].op).toEqual({ append: [turn] });
      expect(evictedTurns).toEqual([]);
    });

    it('keeps the turn shown and returns the copy\'s evictions when the background does not take it', async () => {
      browser.runtime.sendMessage.mockRejectedValueOnce(new Error('no receiver'));
      const turns = [{ _id: 'old', _chars: 20000, role: 'user' }];
      const { evictedTurns } = await appendTurn({ _id: 'new', _chars: 10000, role: 'user' }, turns);
      expect(turns.map(t => t._id)).toEqual(['new']);
      expect(evictedTurns.map(t => t._id)).toEqual(['old']);
    });
  });

  // --- indexTurnToFTS ---
  describe('indexTurnToFTS', () => {
    it('should call indexChatTurn with rendered text', async () => {
      const { indexChatTurn } = await import('../fts/memoryIndexer.js');
      const userTurn = { role: 'user', user_message: 'hello', content: 'hello', _masked: null };
      const assistantTurn = { _id: 'a1', _ts: 100, role: 'assistant', content: 'hi there', _masked: null };
      await indexTurnToFTS(userTurn, assistantTurn);
      expect(indexChatTurn).toHaveBeenCalledWith('hello', 'hi there', 'a1', 100);
    });

    it('should skip when both user and assistant content are empty', async () => {
      const { indexChatTurn } = await import('../fts/memoryIndexer.js');
      indexChatTurn.mockClear();
      const userTurn = { content: '' };
      const assistantTurn = { _id: 'a2', _ts: 200, content: '  ' };
      await indexTurnToFTS(userTurn, assistantTurn);
      expect(indexChatTurn).not.toHaveBeenCalled();
    });

    it('should use _rendered snapshot when available', async () => {
      const { extractPlainTextFromHtml } = await import('../chat/modules/helpers.js');
      const userTurn = { role: 'user', content: 'q', _masked: null };
      const assistantTurn = { _id: 'a3', _ts: 300, role: 'assistant', content: 'raw', _rendered: '<b>rendered</b>', _masked: null };
      await indexTurnToFTS(userTurn, assistantTurn);
      expect(extractPlainTextFromHtml).toHaveBeenCalledWith('<b>rendered</b>');
    });

    it('indexes only the user message when the answer beside it was stored before masked forms, not its snapshot', async () => {
      const { indexChatTurn } = await import('../fts/memoryIndexer.js');
      const { extractPlainTextFromHtml } = await import('../chat/modules/helpers.js');
      indexChatTurn.mockClear();
      extractPlainTextFromHtml.mockClear();
      const userTurn = { role: 'user', content: 'chat_converse', user_message: 'Thanks', _masked: null };
      const assistantTurn = { _id: 'a9', _ts: 900, role: 'assistant', content: 'Your code is 482193.', _rendered: '<p>Your code is 482193.</p>' };
      await indexTurnToFTS(userTurn, assistantTurn);
      expect(extractPlainTextFromHtml).not.toHaveBeenCalled();
      expect(indexChatTurn).toHaveBeenCalledWith('Thanks', '', 'a9', 900);
    });

    it('should not throw on indexing failure', async () => {
      const { indexChatTurn } = await import('../fts/memoryIndexer.js');
      indexChatTurn.mockRejectedValueOnce(new Error('fts fail'));
      const userTurn = { role: 'user', content: 'hello', _masked: null };
      const assistantTurn = { _id: 'a4', _ts: 400, role: 'assistant', content: 'hi', _masked: null };
      await expect(indexTurnToFTS(userTurn, assistantTurn)).resolves.toBeUndefined();
    });
  });

  // --- thinking token storage ---
  describe('thinking token storage', () => {
    it('saveThinking stores to IDB and loadThinkingBatch retrieves', async () => {
      await saveThinking('turn-1', 'I am thinking...');
      const map = await loadThinkingBatch(['turn-1']);
      expect(map['turn-1']).toBe('I am thinking...');
    });

    it('saveThinking with null/empty does nothing', async () => {
      await saveThinking('turn-2', null);
      await saveThinking('turn-3', '');
      const map = await loadThinkingBatch(['turn-2', 'turn-3']);
      expect(map['turn-2']).toBeNull();
      expect(map['turn-3']).toBeNull();
    });

    it('removeThinking deletes IDB entries', async () => {
      await saveThinking('turn-4', 'thought');
      await removeThinking(['turn-4']);
      const map = await loadThinkingBatch(['turn-4']);
      expect(map['turn-4']).toBeNull();
    });

    it('turnsToLLMMessages includes thinking from IDB for the session\'s own assistant turns', async () => {
      await saveThinking('a1', 'deep thought');
      const turns = [
        { _id: 'u1', role: 'user', content: 'hello' },
        { _id: 'a1', role: 'assistant', content: 'hi' },
      ];
      const msgs = await turnsToLLMMessages(turns, new Set(['a1']));
      expect(msgs[0].thinking).toBeUndefined(); // user turn
      expect(msgs[1].thinking).toBe('deep thought'); // assistant turn with IDB entry
    });

    it('turnsToLLMMessages omits thinking when not in IDB (backward compat)', async () => {
      const turns = [
        { _id: 'a2', role: 'assistant', content: 'hi' },
      ];
      // Its own session's answer: thinking would be sent if there were any.
      const msgs = await turnsToLLMMessages(turns, new Set(['a2']));
      expect(msgs[0].thinking).toBeUndefined();
      expect(msgs[0]).toEqual({ role: 'assistant', content: 'hi' });
    });

    it('turnsToLLMMessages handles mix of turns with and without thinking', async () => {
      await saveThinking('a3', 'thought A');
      // a4 has no thinking
      const turns = [
        { _id: 'a3', role: 'assistant', content: 'first' },
        { _id: 'a4', role: 'assistant', content: 'second' },
      ];
      const msgs = await turnsToLLMMessages(turns, new Set(['a3', 'a4']));
      expect(msgs[0].thinking).toBe('thought A');
      expect(msgs[1].thinking).toBeUndefined();
    });

    it('turnsToLLMMessages sends an answer another filter context restored in its masked form, without its thinking', async () => {
      await saveThinking('a5', 'thought with 482193');
      await saveThinking('a6', 'own thought');
      // An answer that carried no value: its thinking goes only to its own session too.
      await saveThinking('a7', 'old thought');
      const turns = [
        { _id: 'a5', role: 'assistant', content: '482193', _masked: '[CODE]' },
        { _id: 'a6', role: 'assistant', content: '771234', _masked: '[CODE]' },
        { _id: 'a7', role: 'assistant', content: 'Welcome back', _masked: null },
      ];
      const msgs = await turnsToLLMMessages(turns, new Set(['a6']));
      expect(msgs).toEqual([
        { role: 'assistant', content: '[CODE]' },
        { role: 'assistant', content: '771234', thinking: 'own thought' },
        // It carried no value (`_masked: null`): as stored.
        { role: 'assistant', content: 'Welcome back' },
      ]);
      // With no session (a fresh one), every answer goes masked.
      expect((await turnsToLLMMessages(turns)).map(m => m.content)).toEqual(['[CODE]', '[CODE]', 'Welcome back']);
    });

    it('turnsToLLMMessages never sends a turn stored before masked forms to another context: a note goes in its place', async () => {
      await saveThinking('a8', 'thought with 482193');
      const turns = [
        { _id: 'u8', role: 'user', content: 'chat_converse', user_message: 'Is 482193 still valid?', time_stamp: 'then' },
        { _id: 'a8', role: 'assistant', content: 'Yes, 482193.' },
        { _id: 'b8', role: 'assistant', content: 'break', _type: 'session_break' },
      ];
      // To its own session (it filtered and restored them): as stored, the answer with its thinking.
      expect(await turnsToLLMMessages(turns, new Set(['u8', 'a8']))).toEqual([
        { role: 'user', content: 'chat_converse', user_message: 'Is 482193 still valid?', time_stamp: 'then' },
        { role: 'assistant', content: 'Yes, 482193.', thinking: 'thought with 482193' },
        { role: 'assistant', content: 'break' },
      ]);
      // To any other context: neither goes, nor the thinking; a session break holds no stored text and goes as it is.
      const later = await turnsToLLMMessages(turns);
      expect(JSON.stringify(later)).not.toContain('482193');
      expect(later).toEqual([
        { role: 'user', content: 'chat_converse', user_message: '(an earlier message, not available)', time_stamp: 'then' },
        { role: 'assistant', content: '(an earlier message, not available)' },
        { role: 'assistant', content: 'break' },
      ]);
    });

    it('filterAndConvertTurns gives the session its own answers on both KB-marker paths, the rest masked', async () => {
      await saveThinking('a2', 'own thought');
      const answers = [
        { _id: 'a1', _ts: 300, role: 'assistant', content: '482193', _masked: '[CODE]' },
        { _id: 'a2', _ts: 400, role: 'assistant', content: '771234', _masked: '[CODE]' },
      ];
      const expected = [{ role: 'assistant', content: '[CODE]' }, { role: 'assistant', content: '771234', thinking: 'own thought' }];
      // A marker no break predates: nothing is cut.
      storageData['kb_last_summarized_ts'] = 50;
      storageData['chat_turns'] = [{ _id: 'b1', _ts: 200, _type: 'session_break', role: 'system', content: '' }, ...answers];
      const kept = await filterAndConvertTurns(new Set(['a2']));
      expect(kept.slice(1)).toEqual(expected);
      // A break before the marker: the turns before it are cut.
      storageData['kb_last_summarized_ts'] = 250;
      storageData['chat_turns'] = [{ _id: 'u0', _ts: 100, role: 'user', content: 'old' }, { _id: 'b1', _ts: 200, _type: 'session_break', role: 'system', content: '' }, ...answers];
      expect(await filterAndConvertTurns(new Set(['a2']))).toEqual(expected);
    });

    it('clearAllThinking removes all thinking entries from IDB', async () => {
      await saveThinking('t1', 'thought 1');
      await saveThinking('t2', 'thought 2');
      // Verify they exist
      const before = await loadThinkingBatch(['t1', 't2']);
      expect(before['t1']).toBe('thought 1');
      expect(before['t2']).toBe('thought 2');
      // Clear all
      await clearAllThinking();
      // Verify they're gone
      const after = await loadThinkingBatch(['t1', 't2']);
      expect(after['t1']).toBeNull();
      expect(after['t2']).toBeNull();
    });

    it('clearAllThinking does not affect non-thinking IDB entries', async () => {
      await saveThinking('t3', 'thought');
      // Simulate a non-thinking IDB entry
      const { set } = await import('../agent/modules/idbStorage.js');
      await set({ 'other_key': 'other_value' });
      await clearAllThinking();
      const { get } = await import('../agent/modules/idbStorage.js');
      const result = await get('other_key');
      expect(result['other_key']).toBe('other_value');
    });
  });
});
