/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A chat turn's memory row is built from its stored text (each hidden value as its keyed id) and keeps the turn's
// entries (`privacyValues`), which the search helper stores beside the row and returns with it, so a memory read
// decodes the row after the turn itself is gone. A row with no entries sends none.

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn() }));

const { indexChatTurn } = await import('../fts/memoryIndexer.js');

afterEach(() => {
  delete globalThis.browser;
});

function helper() {
  const sent = [];
  globalThis.browser = { runtime: { sendMessage: vi.fn(async (message) => { sent.push(message); return { ok: true }; }) } };
  return sent;
}

describe('a chat turn\'s memory row', () => {
  it('keeps the stored text and the turn\'s entries', async () => {
    const sent = helper();
    const values = [{ kind: 'CODE', id: 'a1b2c3d4e5', value: '482193' }];
    await indexChatTurn('what is my code?', 'It is [CODE_a1b2c3d4e5].', 't1', 1000, values);
    const [batch] = sent.filter((m) => m.cmd === 'memoryIndexBatch');
    expect(batch.rows).toHaveLength(1);
    expect(batch.rows[0].content).toContain('[AGENT]: It is [CODE_a1b2c3d4e5].');
    expect(batch.rows[0].content).not.toContain('482193');
    expect(batch.rows[0].privacyValues).toEqual(values);
  });

  it('sends no entries for a turn that has none', async () => {
    const sent = helper();
    await indexChatTurn('hi', 'hello', 't2', 1000, []);
    await indexChatTurn('hi', 'hello', 't3', 1000);
    for (const batch of sent.filter((m) => m.cmd === 'memoryIndexBatch')) expect('privacyValues' in batch.rows[0]).toBe(false);
  });
});
