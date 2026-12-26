/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Settings › Debug Sample (#185): the search helper answers with a list; one that is
// missing or gives no answer is not an empty index.

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';

let reply;
const SAMPLE = { msgId: 'account1:/INBOX:trip@example.com', subject: 'Harbour trip plan', dateMs: Date.now() };
beforeEach(() => {
  vi.stubGlobal('document', new JSDOM('<div id="status"></div>').window.document);
  vi.stubGlobal('browser', { runtime: { sendMessage: vi.fn(async (msg) => (msg.type === 'fts' && msg.cmd === 'debugSample' ? reply : undefined)) } });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it.each([
  ['the helper is missing', { error: 'Native FTS helper not connected' }, 'Debug sample failed: Native FTS helper not connected'],
  ['nothing answers', undefined, 'Debug sample failed: no answer from the search helper'],
  ['the index is empty', [], 'No records found in database'],
  ['the index holds mail', [SAMPLE], 'Found 1 sample records - check console for details'],
])('says so when %s', async (_, answer, shown) => {
  reply = answer;
  const { ftsDebugSample } = await import('../config/modules/fts.js');
  await ftsDebugSample();
  expect(document.getElementById('status').textContent).toBe(shown);
  // The console the page points to names the first sample, and holds nothing of a message's text.
  if (answer?.length) expect(console.log).toHaveBeenCalledWith('First sample record:', { msgId: SAMPLE.msgId, dateMs: SAMPLE.dateMs });
  expect(JSON.stringify(console.log.mock.calls)).not.toContain('Harbour');
});
