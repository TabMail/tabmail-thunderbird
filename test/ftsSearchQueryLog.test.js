/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// email_search and memory_search hand the model's query (restored on the device) to the search engine: the engine
// passes it to the search helper whole and logs its length only.

import { describe, expect, it, vi } from 'vitest';

globalThis.browser = {
  storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}), remove: vi.fn(async () => {}) }, onChanged: { addListener: vi.fn() } },
  runtime: { onMessage: { addListener: vi.fn() }, sendMessage: vi.fn(async () => {}) },
};

vi.mock('../agent/modules/utils.js', async (importOriginal) => ({ ...(await importOriginal()), log: vi.fn() }));
vi.mock('../fts/nativeEngine.js', () => ({
  initNativeFts: vi.fn(async () => true),
  ownsNativeHelper: () => true,
  nativeFtsSearch: { search: vi.fn(async () => [{ subject: 'hit' }]) },
  nativeMemorySearch: { search: vi.fn(async () => [{ content: 'hit' }]) },
}));

const { log } = await import('../agent/modules/utils.js');
const { nativeFtsSearch, nativeMemorySearch } = await import('../fts/nativeEngine.js');
const { ftsSearch, memorySearch } = await import('../fts/engine.js');

describe("the search engine logs a query's length only", () => {
  it.each([
    ['mail', () => ftsSearch.search('quillfeather invoice', { limit: 5 }), nativeFtsSearch.search, '[TMDBG FTS] search called'],
    ['memory', () => memorySearch.search('quillfeather invoice', { limit: 5, from: '2099-01-01' }), nativeMemorySearch.search, '[TMDBG Memory] search called'],
  ])('%s', async (_name, search, native, line) => {
    log.mockClear();
    expect(await search()).toHaveLength(1);

    // Non-vacuous: the helper got the query whole, and the call was logged.
    expect(native).toHaveBeenCalledWith('quillfeather invoice', expect.objectContaining({ limit: 5 }));
    const logged = log.mock.calls.map(([message]) => String(message));
    expect(logged.some((message) => message.includes(line))).toBe(true);
    expect(logged.filter((message) => message.includes('quillfeather'))).toEqual([]);
  });
});
