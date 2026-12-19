/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A stored chat turn's display snapshot is rendered from its stored text, so it holds each hidden value as its keyed
// id, and is shown decoded from the turn's own entries (chat/modules/storedSnapshot.js): every text node, and every
// link address kept as an id, whose scheme is checked after decoding. A value can never become markup. A turn with no
// entries, or whose snapshot cannot be decoded, is shown as stored: an id shows as the id, never a value.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';

vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn(), normalizeUnicode: (text) => (typeof text === 'string' ? text.normalize('NFKC') : text) }));
vi.mock('../agent/modules/config.js', () => ({ SETTINGS: { debugMode: false, logFolder: 'logs' } }));
vi.mock('../chat/modules/entityResolver.js', () => ({ resolveContactDetails: vi.fn(async () => null), resolveEventDetails: vi.fn(async () => null) }));
vi.mock('../chat/modules/helpers.js', () => ({ getGenericTimezoneAbbr: vi.fn(() => 'PT') }));
vi.mock('../chat/modules/idTranslator.js', () => ({ processLLMResponseLLMtoTB: vi.fn((text) => text) }));
// Decoding as storedText.js does: each id replaced by its entry's value; an id with no entry stays.
vi.mock('../agent/modules/storedText.js', () => ({
  decodedText: vi.fn(async (text, values) => values.reduce((out, e) => out.replaceAll(e.site ? `[${e.kind}_${e.id} ${e.site}]` : `[${e.kind}_${e.id}]`, e.value), text)),
}));

const { renderMarkdown } = await import('../chat/modules/markdown.js');
const { shownSnapshot, shownSnapshots } = await import('../chat/modules/storedSnapshot.js');
const { decodedText } = await import('../agent/modules/storedText.js');

const CODE = { kind: 'CODE', id: 'a1b2c3d4e5', value: '482193' };
const LINK = { kind: 'LINK', id: 'b2c3d4e5f6', site: 'example.com', value: 'https://example.com/pay?ref=9' };

let dom;
beforeEach(() => {
  dom = new JSDOM('<div id="chat-container"></div>');
  globalThis.document = dom.window.document;
  globalThis.NodeFilter = dom.window.NodeFilter;
});
afterEach(() => {
  delete globalThis.document;
  delete globalThis.NodeFilter;
});

/** The shown snapshot, parsed. */
function parsed(html) {
  const holder = document.createElement('div');
  holder.innerHTML = html;
  return holder;
}

describe('a stored turn\'s snapshot', () => {
  it('holds the id, and is shown with the value in every text node, emphasis and code included', async () => {
    const stored = await renderMarkdown('Your code is **[CODE_a1b2c3d4e5]**, also `[CODE_a1b2c3d4e5]`.');
    expect(stored).not.toContain('482193');
    const shown = parsed(await shownSnapshot(stored, [CODE]));
    expect(shown.textContent).toContain('Your code is 482193, also 482193.');
    expect(shown.querySelector('strong').textContent).toBe('482193');
    expect(shown.querySelector('code').textContent).toBe('482193');
    expect(shown.innerHTML).not.toContain('[CODE_');
  });

  it('shows a value holding markup as text', async () => {
    const markup = { ...CODE, value: '<img src=x onerror=alert(1)> **bold**' };
    const shown = parsed(await shownSnapshot(await renderMarkdown('It is [CODE_a1b2c3d4e5].'), [markup]));
    expect(shown.querySelector('img')).toBeNull();
    expect(shown.querySelector('strong')).toBeNull();
    expect(shown.textContent).toContain('<img src=x onerror=alert(1)> **bold**');
  });

  it('gives a link whose address is an id its decoded address', async () => {
    const stored = await renderMarkdown('[Pay here]([LINK_b2c3d4e5f6 example.com])');
    expect(stored).not.toContain('example.com/pay');
    const link = parsed(await shownSnapshot(stored, [LINK])).querySelector('a');
    expect(link.getAttribute('href')).toBe('https://example.com/pay?ref=9');
    expect(link.hasAttribute('data-tm-href')).toBe(false);
    expect(link.textContent).toBe('Pay here');
  });

  it('keeps a link inert when its decoded address is not http, https or mailto, or its id has no entry', async () => {
    const stored = await renderMarkdown('[Pay here]([LINK_b2c3d4e5f6 example.com])');
    const script = parsed(await shownSnapshot(stored, [{ ...LINK, value: 'javascript:alert(1)' }])).querySelector('a');
    expect(script.getAttribute('href')).toBe('#');
    const missing = parsed(await shownSnapshot(stored, [CODE])).querySelector('a');
    expect(missing.getAttribute('href')).toBe('#');
    expect(missing.hasAttribute('data-tm-href')).toBe(false);
  });

  it('is shown as stored for a turn with no entries, and when it cannot be decoded', async () => {
    const stored = await renderMarkdown('It is [CODE_a1b2c3d4e5].');
    vi.mocked(decodedText).mockClear();
    expect(await shownSnapshot(stored, [])).toBe(stored);
    expect(await shownSnapshot(stored, undefined)).toBe(stored);
    expect(vi.mocked(decodedText)).not.toHaveBeenCalled();
    vi.mocked(decodedText).mockRejectedValueOnce(new Error('synthetic config failure'));
    expect(await shownSnapshot(stored, [CODE])).toBe(stored);
  });

  it('maps only the turns with a snapshot and entries', async () => {
    const withEntries = { role: 'assistant', _rendered: await renderMarkdown('It is [CODE_a1b2c3d4e5].'), values: [CODE] };
    const plain = { role: 'assistant', _rendered: '<p>Hello</p>' };
    const user = { role: 'user', content: 'hi', values: [CODE] };
    const shown = await shownSnapshots([withEntries, plain, user]);
    expect([...shown.keys()]).toEqual([withEntries]);
    expect(shown.get(withEntries)).toContain('482193');
  });
});
