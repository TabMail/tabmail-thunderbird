/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// While the chat renderer works on a reply it sets each finished part aside (code, links, tables, quotes, reminder
// cards, line breaks) and leaves a placeholder. No text of a reply, and no name looked up for it, can stand for a
// placeholder (#231), and none is ever left showing (#229), whatever is written inside or after what (#230).

import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';

vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn(), normalizeUnicode: text => text }));
vi.mock('../agent/modules/config.js', () => ({ SETTINGS: { debugMode: false, logFolder: 'logs' } }));
const names = vi.hoisted(() => ({ contact: 'Sam' }));
vi.mock('../chat/modules/entityResolver.js', () => ({
  resolveContactDetails: vi.fn(async () => ({ name: names.contact, email: 'sam@example.com', emails: ['sam@example.com'] })),
  resolveEventDetails: vi.fn(async () => null),
}));
vi.mock('../chat/modules/helpers.js', () => ({ getGenericTimezoneAbbr: vi.fn(() => 'PT') }));
vi.mock('../chat/modules/persistentChatStore.js', () => ({ loadIdMap: vi.fn(), saveIdMap: vi.fn(), saveIdMapImmediate: vi.fn() }));

const { renderMarkdown } = await import('../chat/modules/markdown.js');
const { restoreIdMap } = await import('../chat/modules/idTranslator.js');
const { resolveContactDetails } = await import('../chat/modules/entityResolver.js');
// The numbers the assistant was given for real ids; 7 and 8 have none.
restoreIdMap([[1, 'real-book'], [2, 'real-contact'], [3, 'real-calendar'], [4, 'real-event'], [5, 'account1:/INBOX:real@example.com']]);

const { document } = new JSDOM('').window;
const show = async (md) => {
  const body = document.createElement('body');
  body.innerHTML = await renderMarkdown(md);
  return body;
};

// One of every part the renderer sets aside, so each kind's number 0 exists.
const EVERY_PART = [
  '```js\nfenced\n```', '`code` and [Contact](7) and [docs](https://example.com/d) and one<br>two',
  '| A | B |\n| --- | --- |\n| c<br>d | &amp; |', '[reminder] Call', '> quoted',
].join('\n\n');
const KINDS = ['CODEBLOCK', 'SPECIAL_LINK', 'CODE', 'LINK', 'TABLE', 'REMINDER', 'REMINDER_END', 'BLOCKQUOTE_START',
  'BLOCKQUOTE_END', 'BR', 'TABLECELL_BR', 'TABLECELL_ENTITY'];
// Everywhere a reply's text lands, with TEXT for the text.
const PLACES = [
  ['a line of its own', 'TEXT'],
  ['a paragraph', 'a TEXT b'],
  ['bold text', '**a TEXT b**'],
  ['a heading', '## a TEXT b'],
  ['a list item', '- a TEXT b'],
  ['a quote', '> a TEXT b\n> TEXT'],
  ['a reminder card', '[reminder] TEXT'],
  ['inline code', '`a TEXT b`'],
  ['a code block', '```\nTEXT\n```'],
  ['a table header and cell', '| a TEXT b | B |\n| --- | --- |\n| a TEXT b | TEXT |'],
  ['a link\'s text', '[a TEXT b](https://example.com/x)'],
  ['a link\'s address', '[docs](https://example.com/TEXT/x)'],
  ['a hidden address', '[docs]([TEXT])'],
  ['a contact link\'s id', '[Contact](TEXT)'],
];

describe('text shaped like a placeholder shows as written (#231)', () => {
  it.each(PLACES)('in %s', async (_, place) => {
    const render = text => renderMarkdown(`${EVERY_PART}\n\n${place.replaceAll('TEXT', text)}`);
    const plain = await render('PLAIN');
    expect(plain).toContain('PLAIN');
    for (const kind of KINDS) {
      expect(await render(`@@${kind}_0@@`), kind).toBe(plain.replaceAll('PLAIN', `@@${kind}_0@@`));
      // The renderer's own placeholder, written out: only the characters around its name go.
      expect(await render(`\uE000${kind}_0\uE001`), kind).toBe(plain.replaceAll('PLAIN', `${kind}_0`));
    }
  });

  it('between two parts the renderer set aside', async () => {
    for (const kind of KINDS) {
      const { textContent } = await show(`${EVERY_PART}\n\n\`a\`${kind}_0\`b\` and [Contact](7)${kind}_0[docs](https://example.com/e)${kind}_0<br>x`);
      expect(textContent, kind).toContain(`a${kind}_0b and 👤 Sam${kind}_0docs${kind}_0x`);
    }
  });

  it('in a contact\'s name', async () => {
    names.contact = '\uE000LINK_0\uE001 @@CODE_0@@';
    try {
      for (const md of [EVERY_PART, '`c` [docs](https://example.com/d)\n\n| [Contact](7) | B |\n| --- | --- |\n| x | y |']) {
        const link = (await show(md)).querySelector('.tm-contact-link');
        expect(link.textContent).toBe('👤 LINK_0 @@CODE_0@@');
        expect(link.children).toHaveLength(0);
        expect(JSON.parse(link.getAttribute('data-tm-tooltip')).name).toBe('LINK_0 @@CODE_0@@');
      }
    } finally {
      names.contact = 'Sam';
    }
  });
});

describe('a part written inside another shows, never its placeholder (#229)', () => {
  const inCell = md => `| ${md} | B |\n| --- | --- |\n| x | y |`;

  it.each([
    ['a contact link', 'see [Contact](7) here'],
    ['two links', '[Contact](7) [Email](8)'],
    ['a link at its start', '[Contact](7) here'],
    ['a contact in the short form', 'see (contact 7) here'],
    ['an ordinary link', 'see [docs](https://example.com/d) here'],
    ['an email link with a known id', 'see [Email](5) here'],
    ['an email in the short form with a known id', 'see (email 5) here'],
    ['an email named without brackets', 'see Email 5 here'],
    ['a contact link with a known id', 'see [Contact](1:2) here'],
    ['an event link with a known id', 'see [Event](3:4) here'],
  ])('%s inside a longer code span is the code\'s text', async (_, code) => {
    for (const md of [`Type \`${code}\` now`, inCell(`Type \`${code}\` now`)]) {
      const body = await show(md);
      expect([...body.querySelectorAll('code')].map(c => c.textContent)).toEqual([code]);
      expect(body.querySelector('a')).toBeNull();
    }
  });

  it.each(['`[Contact](7)`', '`(contact 7)`', '[Contact](7)', '(contact 7)', 'an open ` tick, [Contact](7)'])(
    '%s is still a link', async (md) => {
      for (const text of [md, inCell(md)]) {
        const body = await show(text);
        expect(body.querySelectorAll('.tm-contact-link')).toHaveLength(1);
        expect(body.querySelector('.tm-contact-link').getAttribute('data-tm-id')).toBe('7');
        expect(body.querySelector('code')).toBeNull();
      }
    });

  it.each(['[Contact](1:2)', '`[Contact](1:2)`', '`addressbook_id: 1:contact_id: 2`'])('%s links the real contact', async (md) => {
    for (const text of [md, `see ${md} here`, inCell(md)]) {
      resolveContactDetails.mockClear();
      const body = await show(text);
      expect(body.querySelector('.tm-contact-link').getAttribute('data-tm-id')).toBe('real-book:real-contact');
      expect(resolveContactDetails).toHaveBeenCalledWith('real-contact');
      expect(body.querySelector('code')).toBeNull();
      expect(body.textContent).not.toContain('`');
    }
  });

  it('a fenced block shows a link written in it as written', async () => {
    expect((await show('```\nsee [Email](5) and (contact 1)\n```')).querySelector('pre').textContent).toBe('see [Email](5) and (contact 1)\n');
  });

  it('a backtick on one line and one on a later line make no code of what is between', async () => {
    const body = await show('one ` tick\n[Contact](7) and (contact 8)\nanother ` tick');
    expect(body.querySelectorAll('.tm-contact-link')).toHaveLength(2);
    expect(body.querySelector('code')).toBeNull();
  });

  it('a reminder that starts with > shows its text, and a quoted [reminder] is a quote', async () => {
    const card = (await show('[reminder] > 5 invoices need approval\n[reminder] Call Sam\n> [reminder] x'));
    expect(card.textContent).not.toMatch(/BLOCKQUOTE|REMINDER/);
    const cards = [...card.querySelectorAll('[data-reminder-index]')].filter(c => !c.parentElement.closest('[data-reminder-index]'));
    // The number is the reminder its button hides.
    expect(cards.map(c => c.getAttribute('data-reminder-index'))).toEqual(['0', '1']);
    expect(cards[0].textContent).toContain('> 5 invoices need approval');
    expect(cards[1].textContent).toContain('Call Sam');
    expect(card.querySelector('blockquote').textContent).toBe('[reminder] x');
  });

  it('code after a link keeps its own text', async () => {
    const body = await show('[Contact](7) then `a` and [Contact](8) then `b`');
    expect([...body.querySelectorAll('code')].map(c => c.textContent)).toEqual(['a', 'b']);
    expect([...body.querySelectorAll('a')].map(a => a.getAttribute('data-tm-id'))).toEqual(['7', '8']);
  });

  it.each([['~~~', '```'], ['```', '~~~']])('a %s block shows a %s fence inside it as text', async (outer, inner) => {
    const text = `${inner}js\nconst a = 1;\n${inner}\n`;
    const body = await show(`${outer}\n${text}${outer}\n\nafter`);
    expect([...body.querySelectorAll('pre')].map(p => p.textContent)).toEqual([text]);
    expect(body.querySelector('p').textContent).toBe('after');
  });

  it('a link whose text holds a contact shows the contact', async () => {
    for (const md of ['[ask (contact 7)](https://example.com/d)', inCell('[ask (contact 7)](https://example.com/d)')]) {
      const body = await show(md);
      expect(body.querySelector('.tm-contact-link').textContent).toBe('👤 Sam');
      expect(body.textContent).not.toContain('SPECIAL_LINK');
    }
  });

  it('code written in a link\'s address is code, never put inside the address', async () => {
    const body = await show('[docs](https://example.com/`a`)');
    expect(body.querySelector('a')).toBeNull();
    expect(body.textContent).toBe('[docs](https://example.com/a)');
    expect(body.querySelector('code').textContent).toBe('a');
    const hidden = await show('[docs]([`a`])');
    expect(hidden.querySelector('[data-tm-href]')).toBeNull();
    expect(hidden.textContent).toBe('[docs]([a])');
    for (const [md, text] of [['[Contact](`7`)', '[Contact](7)'], ['(contact `7`)', '(contact 7)']]) {
      const special = await show(md);
      expect(special.querySelector('a')).toBeNull();
      expect(special.querySelector('code').textContent).toBe('7');
      expect(special.textContent).toBe(text);
    }
  });
});

describe('a written <br> is a line break whatever follows it (#230)', () => {
  it.each(['[docs](https://example.com/d)', '`code`', '[Contact](7)', 'a <br> b', '@@ -1,3 +1,4 @@'])('before %s', async (after) => {
    for (const br of ['<br>', '<BR />', '&lt;br&gt;']) {
      for (const md of [`one${br}two ${after}`, `- one${br}two ${after}`, `> one${br}two ${after}`]) {
        const body = await show(md);
        const first = body.querySelector('br');
        expect(first?.previousSibling.textContent, md).toBe('one');
        expect(first.nextSibling.textContent, md).toMatch(/^two /);
        expect(body.textContent, md).not.toMatch(/<br|&lt;br/i);
      }
    }
  });

  it('inside code it stays the text written', async () => {
    const body = await show('`a<br>b` then `c`');
    expect([...body.querySelectorAll('code')].map(c => c.textContent)).toEqual(['a<br>b', 'c']);
    expect(body.querySelector('br')).toBeNull();
  });
});

it('a link\'s text shows as written, with no markup of its own (#235)', async () => {
  const text = 'a <b>b</b> & "c" \'d\' &lt;e';
  for (const md of [`See [${text}](https://example.com/d)`, `| [${text}](https://example.com/d) | B |\n| --- | --- |\n| x | y |`]) {
    const link = (await show(md)).querySelector('a');
    expect(link.textContent).toBe(text);
    expect(link.children).toHaveLength(0);
  }
});
