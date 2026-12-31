/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A chat opened again shows its links as links: an answer stored as the app stores it (the real filter, stored form and
// renderer) is drawn again as it was drawn live (chat/modules/storedSnapshot.js).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import './setup/privacyEngine.js';

vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn(), normalizeUnicode: (text) => (typeof text === 'string' ? text.normalize('NFKC') : text) }));
vi.mock('../agent/modules/config.js', () => ({ SETTINGS: { debugMode: false, logFolder: 'logs' } }));
vi.mock('../chat/modules/entityResolver.js', () => ({ resolveContactDetails: vi.fn(async () => null), resolveEventDetails: vi.fn(async () => null) }));
vi.mock('../chat/modules/helpers.js', () => ({ getGenericTimezoneAbbr: vi.fn(() => 'PT') }));
vi.mock('../chat/modules/idTranslator.js', () => ({ processLLMResponseLLMtoTB: vi.fn((text) => text) }));

const { singleLoop, storedIdPattern } = await import('../agent/modules/privacyLoop.js');
const { TEXT_READER } = await import('../agent/modules/privacyFilter/exchange.js');
const { renderMarkdown } = await import('../chat/modules/markdown.js');
const { shownSnapshot, storedSnapshot } = await import('../chat/modules/storedSnapshot.js');

const ADDRESS = 'https://example.com/pay?token=made-up-value';
const LINK = { kind: 'LINK', id: 'b2c3d4e5f6', value: ADDRESS };
const CODE = { kind: 'CODE', id: 'a1b2c3d4e5', value: '482193' };
const HIDDEN = '[LINK_b2c3d4e5f6 example.com]';

beforeEach(() => {
  const { window } = new JSDOM('');
  globalThis.document = window.document;
  globalThis.NodeFilter = window.NodeFilter;
});
afterEach(() => {
  delete globalThis.document;
  delete globalThis.NodeFilter;
});

function parsed(html) {
  const holder = document.createElement('div');
  holder.innerHTML = html;
  return holder;
}
const links = (holder) => [...holder.querySelectorAll('a')].map((a) => ({ words: a.textContent, address: a.getAttribute('href') }));

/** `answer` as the app stores it, with its stored picture. */
async function answered(answer) {
  const loop = await singleLoop(TEXT_READER);
  const written = loop.prepare({ messages: [{ role: 'user', content: answer }] }).messages[0].content;
  const { assistant, assistant_encoded: stored } = loop.restored({ assistant: written });
  expect(stored.values.length).toBeGreaterThan(0);
  return { assistant, stored, picture: await storedSnapshot(stored.text) };
}
/** `answer` as the open chat draws it, and as the same chat draws it once opened again. */
async function liveAndReopened(answer) {
  const { assistant, stored, picture } = await answered(answer);
  return { live: parsed(await renderMarkdown(assistant)), reopened: parsed(await shownSnapshot(picture, stored.values)) };
}

describe('a chat opened again', () => {
  const own = `[${ADDRESS}](${ADDRESS})`;
  it.each([
    ['a paragraph', `Open ${own} today.`],
    ['a list item', `- Open ${own} today.`],
    ['a heading', `## Open ${own}`],
    ['a quote', `> Open ${own}`],
    ['a table cell', `| Link |\n| --- |\n| ${own} |`],
    ['bold text', `Open **${own}** today.`],
    ['a row of links', `${own} ${own} [the page](${ADDRESS})`],
    ['several blocks', `Open ${own} today.\n\nOr ${own} later.\n\n- See ${own}\n- Done`],
    ['words around the address', `Open [Pay at ${ADDRESS} now](${ADDRESS}) today.`],
    ['a code in the words of an ordinary link', 'Your verification code is 482193. Open [Use 482193](https://example.com/verify) today.'],
    ['signs of two units around it', `\u{1F600} [\u{1F600} ${ADDRESS} \u{1F600}](${ADDRESS}) \u{1F600}`],
    ['emphasis in the words', `Open [**${ADDRESS}**](${ADDRESS}) today.`],
    ['a link with its own words', `Open [the page](${ADDRESS}) today.`],
  ])('shows its links as before it was closed: %s', async (_, answer) => {
    const { live, reopened } = await liveAndReopened(answer);
    expect(links(live).length).toBeGreaterThan(0);
    expect(reopened.innerHTML).toBe(live.innerHTML);
  });

  it.each([
    ['https://example.com/Name_\\(a\\)?token=made-up-value', 'https://example.com/Name_(a)?token=made-up-value'],
    ['https://example.com/a\\-b?token=made-up-value', 'https://example.com/a-b?token=made-up-value'],
    [`${ADDRESS}&amp;t=2`, `${ADDRESS}&t=2`],
    [`${ADDRESS}&amp\\;t=2`, `${ADDRESS}&amp;t=2`],
  ])('shows the address it opens: %s', async (written, address) => {
    const { live, reopened } = await liveAndReopened(`Open [${written}](${written}) today.`);
    expect(links(reopened)).toEqual([{ words: address, address }]);
    expect(links(reopened)).toEqual(links(live));
  });

  it.each([
    ['INV\\_2024\\_001.pdf', 'INV_2024_001.pdf'],
    ['john\\_doe@example.com', 'john_doe@example.com'],
    ['AT&amp;T', 'AT&T'],
    ['Name\\_\\(a\\)', 'Name_(a)'],
    ['\\*a1\\* \\_b2\\_', '*a1* _b2_'],
  ])('shows words that were hidden as before it was closed: %s', async (written, words) => {
    for (const label of [written, `${ADDRESS} ${written}`, `See ${written}`]) {
      const { live, reopened } = await liveAndReopened(`Open [${label}](${ADDRESS}) or ${written}.`);
      expect(links(reopened)).toEqual([{ words: label.replace(written, words), address: ADDRESS }]);
      expect(reopened.innerHTML).toBe(live.innerHTML);
    }
  });

  it('keeps code as it is written', async () => {
    for (const answer of [`Open \`${own}\` today.`, `\`\`\`\n${own}\n\`\`\``]) {
      const { live, reopened } = await liveAndReopened(answer);
      expect(links(reopened)).toEqual([]);
      expect(reopened.innerHTML).toBe(live.innerHTML);
    }
  });

  it('reads a hidden value as the open chat does in a link, in code there and beside it', async () => {
    const value = 'INV\\_2024\\_001.pdf';
    const draw = (hidden) => `[Use ${hidden}](https://example.com/a), [\`${hidden}\`](https://example.com/a) or ${hidden}`;
    const reopened = parsed(await shownSnapshot(await storedSnapshot(draw('[CODE_a1b2c3d4e5]')), [{ ...CODE, value }]));
    expect(reopened.innerHTML).toBe(parsed(await renderMarkdown(draw(value))).innerHTML);
    expect(reopened.textContent.trim()).toBe(`Use INV_2024_001.pdf, ${value} or ${value}`);
  });

  it('gives the search text and the knowledge base text the words of a link, its ids in place', async () => {
    const { renderToPlainText } = await vi.importActual('../chat/modules/helpers.js');
    expect(await renderToPlainText('Open [Use [CODE_a1b2c3d4e5]](https://example.com/verify) today.')).toBe('Open Use [CODE_a1b2c3d4e5] today.');
  });

  it('stores the picture of an answer with ids in place of what they hide', async () => {
    const { stored, picture } = await answered(`Your verification code is 482193. Open ${own}, [Use 482193](${ADDRESS}) or [the page](${ADDRESS}).`);
    expect(stored.values.map((entry) => entry.value).sort()).toEqual(['482193', ADDRESS]);
    expect(links(parsed(picture)).length).toBe(3);
    for (const { value } of stored.values) expect(picture).not.toContain(value);
    expect(picture).not.toContain('made-up-value');
  });

  it('never makes markup or another link out of a value', async () => {
    const value = '1](https://example.com/other) [x](https://example.com/x) <img src=x>';
    const reopened = parsed(await shownSnapshot(await storedSnapshot('[Use [CODE_a1b2c3d4e5]](https://example.com/verify)'), [{ ...CODE, value }]));
    expect(reopened.querySelector('img')).toBeNull();
    expect(links(reopened)).toEqual([{ words: `Use ${value}`, address: 'https://example.com/verify' }]);
  });

  it('opens nothing at an address that is not http, https or mailto', async () => {
    for (const value of ['javascript:alert(1)', 'data:text/html,x', 'file:///x']) {
      const reopened = parsed(await shownSnapshot(await storedSnapshot(`[${HIDDEN}](${HIDDEN})`), [{ ...LINK, value }]));
      expect(links(reopened)).toEqual([{ words: value, address: '#' }]);
    }
  });

  it('shows an id with no entry as the id', async () => {
    const reopened = parsed(await shownSnapshot(await storedSnapshot(`[See ${HIDDEN}](${HIDDEN}) and [CODE_a1b2c3d4e5]`), [CODE]));
    expect(links(reopened)).toEqual([{ words: `See ${HIDDEN}`, address: '#' }]);
    expect(reopened.textContent).toBe(`See ${HIDDEN} and 482193`);
  });

  it('draws an id that is itself followed by an address, and brackets that are no id, as if no id were read', async () => {
    for (const text of ['[CODE_a1b2c3d4e5](https://example.com/a)', '[Use [CODE_a1b2c3d4e5](https://example.com/a)', '[a [b] c](https://example.com/a)', '[a [CODE_12] c](https://example.com/a)']) {
      const picture = await storedSnapshot(text);
      vi.mocked(storedIdPattern).mockRejectedValueOnce(new Error('not read'));
      expect(picture).toBe(await storedSnapshot(text));
    }
  });

  it('opens a chat stored before its links were read as it was drawn then', async () => {
    const old = `<p>Open [${HIDDEN}](${HIDDEN}) or <a href="#" data-tm-href="${HIDDEN}" target="_blank" rel="noopener noreferrer">the page</a>.</p>`;
    const reopened = parsed(await shownSnapshot(old, [LINK]));
    expect(reopened.textContent).toBe(`Open [${ADDRESS}](${ADDRESS}) or the page.`);
    expect(links(reopened)).toEqual([{ words: 'the page', address: ADDRESS }]);
  });

  it('draws an answer when the filter config cannot be read, such a link as written', async () => {
    vi.mocked(storedIdPattern).mockRejectedValueOnce(new Error('synthetic config failure'));
    const picture = parsed(await storedSnapshot(`**Open** [${HIDDEN}](${HIDDEN}) or [the page](${HIDDEN})`));
    expect(picture.querySelector('strong').textContent).toBe('Open');
    expect(links(picture).map((link) => link.words)).toEqual(['the page']);
    expect(picture.textContent).toContain(`[${HIDDEN}](${HIDDEN})`);
  });
});
