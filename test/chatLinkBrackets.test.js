/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// chatLinkBrackets.test.js: a web address with brackets in an answer in the chat. The address shown and the address a
// click opens are the email's own. The renderer, the click handler, the link writer the assistant's text comes from and
// the link reader are the add-on's own; the answer is made up.

import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import { markdownLink } from '../agent/modules/markdownLinks.js';

vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn(), normalizeUnicode: (text) => text.normalize('NFKC') }));
vi.mock('../agent/modules/config.js', () => ({ SETTINGS: { debugMode: false, logFolder: 'logs' } }));
vi.mock('../chat/modules/entityResolver.js', () => ({
  resolveContactDetails: vi.fn(async () => ({ name: 'Pat Example', emails: ['pat@example.com'], email: 'pat@example.com' })),
  resolveEventDetails: vi.fn(async () => null),
}));
vi.mock('../chat/modules/helpers.js', () => ({ getGenericTimezoneAbbr: () => 'PT' }));
vi.mock('../chat/modules/idTranslator.js', () => ({ processLLMResponseLLMtoTB: (text) => text }));

const { renderMarkdown, attachSpecialLinkListeners } = await import('../chat/modules/markdown.js');
// The chat's own text for its search and the knowledge base, drawn by the same renderer.
const { renderToPlainText } = await vi.importActual('../chat/modules/helpers.js');
const { window } = new JSDOM('');

async function show(markdown) {
  const body = window.document.createElement('body');
  body.innerHTML = await renderMarkdown(markdown);
  return body;
}

/** What a click on each link of `body` opens in the default browser. */
async function opened(body) {
  const addresses = [];
  globalThis.browser = { windows: { openDefaultBrowser: async (url) => { addresses.push(url); } } };
  try {
    attachSpecialLinkListeners(body);
    for (const link of body.querySelectorAll('a')) link.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await Promise.resolve();
  } finally {
    delete globalThis.browser;
  }
  return addresses;
}

const CITY = 'https://en.example.org/wiki/Name_(city)';
// Each place an answer's text lands: the text in place of TEXT, and the element that holds it.
const PLACES = [
  ['a paragraph', 'See TEXT now', 'p'],
  ['a heading', '## See TEXT now', 'h2'],
  ['a list item', '- one\n- See TEXT now', 'ul > li:last-child'],
  ['a quote', '> See TEXT now', 'blockquote'],
  ['a reminder card', '[reminder] See TEXT now', '.tm-reminder-card-text'],
  ['a table header', '| See TEXT now | B |\n| --- | --- |\n| x | y |', 'thead th'],
  ['a table cell', '| A | B |\n| --- | --- |\n| See TEXT now | y |', 'tbody td'],
];

describe('a link with its own words', () => {
  it.each(PLACES)('shows its words and opens the whole address in %s', async (_, place, holder) => {
    for (const written of ['https://en.example.org/wiki/Name_\\(city\\)', CITY]) {
      const body = await show(place.replace('TEXT', `[the page](${written})`));
      expect(body.querySelectorAll('a')).toHaveLength(1);
      expect(body.querySelector(holder).textContent).toBe('See the page now');
      expect(await opened(body)).toEqual([CITY]);
    }
  });

  it.each([
    ['brackets', CITY],
    ['brackets, then more', `${CITY}/map?view=(1)&page=2`],
    ['a pair in a pair', 'https://en.example.org/a(b(1))/c'],
    ['only an opening bracket', 'https://en.example.org/a(1/b'],
    ['only a closing bracket', 'https://en.example.org/a)1/b'],
    ['angle brackets and a semicolon', 'https://en.example.org/<a>;v=2/b'],
    ['a backslash', 'https://en.example.org/a\\b\\(c'],
    ['an ampersand written out', 'https://en.example.org/?a=1&amp;b=2'],
    ['nothing special', 'https://en.example.org/a-b?c=1&d=2#e'],
  ])('opens an email\'s own address with %s', async (_, address) => {
    const body = await show(`See ${markdownLink('the page', address)} now`);
    expect(body.textContent).toBe('See the page now');
    expect(await opened(body)).toEqual([address]);
  });

  it('shows the address it opens when its words are that address', async () => {
    for (const address of [CITY, 'https://en.example.org/~sam/New_Name_(city)/a*b[1]?page=1&view=2']) {
      const body = await show(`See ${markdownLink(address, address)} now`);
      expect(body.textContent).toBe(`See ${address} now`);
      expect(await opened(body)).toEqual([address]);
    }
  });

  it('opens the address it shows when the assistant copied the address from an email\'s words', async () => {
    const shop = 'https://shop.example.com/o?id=1&t=2&name=a_b';
    const copied = 'https://shop.example.com/o?id=1&amp;t=2&amp;name=a\\_b';
    const body = await show(`[${copied}](${copied}) or [the shop](${copied})`);
    expect(body.textContent).toBe(`${shop} or the shop`);
    expect(await opened(body)).toEqual([shop, shop]);
  });

  it.each([
    ['a marked &amp;', 'https://example.com/?a=1&amp\\;b', 'https://example.com/?a=1&amp;b'],
    ['a twice written &amp;', 'https://example.com/?a=1&amp;amp;b', 'https://example.com/?a=1&amp;b'],
    ['other names and numbers', 'https://example.com/?a=1&lt;b&#38;c&quot;d&AMP;e', 'https://example.com/?a=1&lt;b&#38;c&quot;d&AMP;e'],
    ['a backslash pair before it', 'https://example.com/a\\\\&amp;b', 'https://example.com/a\\&b'],
  ])('an address written as both parts of a link shows what it opens, with %s', async (_, written, address) => {
    const body = await show(`[${written}](${written})`);
    expect(body.textContent).toBe(address);
    expect(await opened(body)).toEqual([address]);
  });

  it('shows words with square brackets', async () => {
    const body = await show(`See ${markdownLink('[A] New_plan', 'https://example.com/a')} now`);
    expect(body.textContent).toBe('See [A] New_plan now');
    expect(await opened(body)).toEqual(['https://example.com/a']);
  });

  it('ends at its own bracket, whatever follows', async () => {
    const body = await show(`(see [one](${CITY})), [two](${CITY})[three](https://example.com/c), (d)`);
    expect(body.textContent).toBe('(see one), twothree, (d)');
    expect(await opened(body)).toEqual([CITY, CITY, 'https://example.com/c']);
  });

  it('is found whole after signs outside the basic plane', async () => {
    const body = await show(`\u{1F600} [\u{1F4C4} the\npage](${CITY}) \u{1F600} [Pay]([LINK_b2c3d4e5f6 example.com]) [two](${CITY})\u{1F600}`);
    expect(body.textContent).toBe('\u{1F600} \u{1F4C4} thepage \u{1F600} Pay two\u{1F600}');
    expect([...body.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual([CITY, '#', CITY]);
  });

  it('is a mail link with its whole address', async () => {
    const link = (await show('[Write](mailto:pat@example.com?subject=a\\(1\\)b)')).querySelector('a');
    expect(link.getAttribute('href')).toBe('mailto:pat@example.com?subject=a(1)b');
  });
});

describe('an address on its own', () => {
  it.each(PLACES)('shows as the email has it in %s', async (_, place, holder) => {
    for (const written of ['https://en.example.org/wiki/Name_\\(city\\)', 'https://en.example.org/wiki/Name\\_(city)', CITY]) {
      const body = await show(place.replace('TEXT', written));
      expect(body.querySelector(holder).textContent).toBe(`See ${CITY} now`);
    }
  });

  it('shows beside a link, a contact and code, and code stays as written', async () => {
    const body = await show('https://a.example/b\\(1\\) [x](https://a.example/c\\(2\\)) [Contact](7) `https://a.example/d\\(3\\)`\n\n```\nhttps://a.example/e\\(4\\)\n```');
    expect(body.querySelector('p').firstChild.textContent).toBe('https://a.example/b(1) ');
    expect(body.querySelector('a').getAttribute('href')).toBe('https://a.example/c(2)');
    expect(body.querySelector('.tm-contact-link').textContent).toContain('Pat Example');
    expect(body.querySelector('p code').textContent).toBe('https://a.example/d\\(3\\)');
    expect(body.querySelector('pre').textContent).toBe('https://a.example/e\\(4\\)\n');
  });
});

it('the chat\'s search text holds a link\'s words and the email\'s own address', async () => {
  const marked = 'https://en.example.org/wiki/Name_\\(city\\)';
  expect(await renderToPlainText(`See [the page](${marked}) or ${marked} now`)).toBe(`See the page or ${CITY} now`);
});

describe('as before', () => {
  it.each([['a line feed', '\n'], ['a carriage return and a line feed', '\r\n']])('a link\'s words may run over two lines, with %s', async (_, end) => {
    const body = await show(`See [the${end}page](https://example.com/a) now`);
    expect(body.querySelector('a').innerHTML.replace('\r', '')).toBe('the<br>page');
    expect(await opened(body)).toEqual(['https://example.com/a']);
  });

  it('a link with no words stays as written', async () => {
    const body = await show('See [](https://example.com/a) now');
    expect(body.querySelector('a')).toBeNull();
    expect(body.textContent).toBe('See [](https://example.com/a) now');
    expect((await show('See [](https://example.com/a\\(1\\)) now')).textContent).toBe('See [](https://example.com/a\\(1\\)) now');
  });

  it('a hidden address stays an id beside a link that opens nothing, also after a link', async () => {
    const body = await show('[one](https://example.com/a) and [Pay here]([LINK_b2c3d4e5f6 example.com]) or [two]([LINK_c3d4e5f6a7 example.org]) or [three]([LINK_b2c3d4e5f6])');
    const [one, ...hidden] = body.querySelectorAll('a');
    expect(one.getAttribute('href')).toBe('https://example.com/a');
    expect(hidden.map((a) => [a.textContent, a.getAttribute('href'), a.getAttribute('data-tm-href')])).toEqual([
      ['Pay here', '#', '[LINK_b2c3d4e5f6 example.com]'], ['two', '#', '[LINK_c3d4e5f6a7 example.org]'], ['three', '#', '[LINK_b2c3d4e5f6]'],
    ]);
  });

  it('a link to a hidden address shows the same words as one to an address', async () => {
    for (const address of ['https://example.com/a', '[LINK_b2c3d4e5f6 example.com]']) {
      expect((await show(`[\\[A\\] New\\_plan](${address})`)).querySelector('a')?.textContent).toBe('[A] New_plan');
    }
  });

  it('another kind of address opens nothing', async () => {
    expect((await show('[x](javascript:alert\\(1\\))')).querySelector('a')?.getAttribute('href')).toBe('#');
  });

  it('a backslash outside an address stays', async () => {
    expect((await show('a \\(b\\) C:\\(dir\\)')).textContent).toBe('a \\(b\\) C:\\(dir\\)');
  });
});
