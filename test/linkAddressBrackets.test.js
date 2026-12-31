/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// linkAddressBrackets.test.js: the address of a Markdown link may hold brackets in pairs. Where such a link ends, that
// the privacy filter reads its address whole, and that an answer gives it back letter by letter. The filter and its
// config are the add-on's own.

import { describe, expect, it, vi } from 'vitest';
import { markdownLinkRanges, unwrapMarkdownLinks } from '../agent/modules/markdownLinks.js';
import { PrivacyFilterContext } from '../agent/modules/privacyFilter/context.js';
import { safeCut } from '../agent/modules/privacyFilter/cuts.js';
import { PrivacyEngine, TEXT_READER } from '../agent/modules/privacyFilter/exchange.js';
import { PrivacyRequestFilter } from '../agent/modules/privacyFilter/requestFilter.js';
import { BOUND_TEST_TIMEOUT_MS, BUDGET_MS, config, TEST_KEY, timed } from './helpers/privacyFilter.js';

vi.mock('../agent/modules/config.js', () => ({
  SETTINGS: { verboseLogging: false, debugLogging: false, debugMode: false, logTruncateLength: 100, getFullDiag: {} },
}));
const { PrivacyLoopScope, PrivacyToolLoop } = await import('../agent/modules/privacyLoop.js');

const addresses = (text) => {
  const s = Array.from(text);
  return markdownLinkRanges(s).map(({ destination }) => s.slice(destination.start, destination.end).join(''));
};

describe('where a link ends', () => {
  it.each([
    ['one pair', '[x](https://a.example/b(1)/c) z', ['https://a.example/b(1)/c']],
    ['two pairs', '[x](https://a.example/b(1)(2)) z', ['https://a.example/b(1)(2)']],
    ['a pair inside a pair', '[x](https://a.example/b(c(1))/d) z', ['https://a.example/b(c(1))/d']],
    ['a pair at the end', '[x](https://a.example/b(1))', ['https://a.example/b(1)']],
    ['a scheme in capitals', '[x](HTTP://a.example/b(1)/c)', ['HTTP://a.example/b(1)/c']],
    ['a mail address', '[x](mailto:pat@example.com?subject=a(1)b)', ['mailto:pat@example.com?subject=a(1)b']],
    ['a pair of which one has a backslash', '[x](https://a.example/b\\(1)/c)', ['https://a.example/b\\(1']],
    ['a pair with backslashes', '[x](https://a.example/b\\(1\\)/c) z', ['https://a.example/b\\(1\\)/c']],
    ['a pair with backslashes inside a pair', '[x](https://a.example/(b\\)c)/d) z', ['https://a.example/(b\\)c)/d']],
    ['a link in brackets', '(see [x](https://a.example/b))', ['https://a.example/b']],
    ['a link right after a bracket', '([x](https://a.example/b(1)))', ['https://a.example/b(1)']],
    ['two links on a line', '[x](https://a.example/b(1)) and [y](https://a.example/c), (d)', ['https://a.example/b(1)', 'https://a.example/c']],
    ['two links that touch', '[x](https://a.example/b(1))[y](https://a.example/c)', ['https://a.example/b(1)', 'https://a.example/c']],
    // With no bracket that matches, the first closing one ends the link.
    ['only an opening bracket', '[x](https://a.example/b(1/c) z', ['https://a.example/b(1/c']],
    ['only a closing bracket', '[x](https://a.example/b)1/c) z', ['https://a.example/b']],
    ['a closing bracket first', '[x](https://a.example/b)(1/c) z', ['https://a.example/b']],
    ['one closing bracket more', '[x](https://a.example/b(1))/c) z', ['https://a.example/b(1)']],
    ['a match only after a space', '[x](https://a.example/b(1/c) z)', ['https://a.example/b(1/c']],
    ['an opening bracket, then text without a space', '([x](https://a.example/b(1),next)', ['https://a.example/b(1),next']],
    // Only a web or mail address holds brackets.
    ['a note', '[x](a(1)b)', ['a(1']],
    ['a space in the address', '[x](https://a.example/b(1) c)', ['https://a.example/b(1']],
    ['a line break in the address', '[x](https://a.example/b(1\n)c)', []],
    ['a backslash at a line end', '[x](https://a.example/b(1)\\\nc)', ['https://a.example/b(1']],
    ['a backslash at the end', '[x](https://a.example/b(1\\', []],
  ])('%s', (_, text, expected) => {
    expect(addresses(text)).toEqual(expected);
  });

  it('shows a link with brackets in its address as its words', () => {
    expect(unwrapMarkdownLinks('Read [the page](https://a.example/Name_(city)) and [more](https://a.example/b).')).toBe('Read the page and more.');
  });

  it.each([
    ['opening brackets', '('.repeat(200_000)],
    ['pairs inside pairs', '('.repeat(100_000) + ')'.repeat(100_000)],
    ['links that never end', '[x](https://a.example/('.repeat(30_000)],
    ['links with a pair', '[x](https://a.example/(1))'.repeat(8_000)],
  ])('reads many %s in time that grows with the length', (_, text) => {
    expect(timed(() => markdownLinkRanges(Array.from(text))).elapsed).toBeLessThan(BUDGET_MS);
  }, BOUND_TEST_TIMEOUT_MS);
});

describe('the privacy filter', () => {
  const CODE = 'K7Q2M9';
  const written = (address) => address.replace(/[\\()<>;]/g, '\\$&');

  /** The text of a request with `text` in it, and the answer that repeats it, as the person gets it. */
  const exchange = (text) => {
    const loop = new PrivacyToolLoop(TEXT_READER, PrivacyLoopScope.single(new PrivacyEngine(config, TEST_KEY)));
    const sent = loop.prepare({ messages: [{ role: 'user', content: 'system_prompt_compose', current_body: text }] }).messages[0].current_body;
    return { sent, answer: loop.restored({ assistant: sent }).assistant };
  };

  const PAIRED = {
    'before a pair': `https://files.example.com/a?invite=${CODE}&v=(1)`,
    'in a pair': `https://files.example.com/a?invite=(${CODE})`,
    'after a pair': `https://files.example.com/a(1)/b?invite=${CODE}`,
    'after a pair in a pair': `https://files.example.com/a(b(1))/c?invite=${CODE}`,
    'after two pairs': `https://files.example.com/a(1)(2)/c?invite=${CODE}`,
    'after an opening bracket': `https://files.example.com/a(1/b?invite=${CODE}`,
  };
  const UNPAIRED = {
    'after a closing bracket': `https://files.example.com/a)1/b?invite=${CODE}`,
    'after a closing and an opening bracket': `https://files.example.com/a)(1/b?invite=${CODE}`,
    'after a real backslash': `https://files.example.com/a\\(1)/b?invite=${CODE}`,
  };
  const texts = [
    ...Object.entries(PAIRED).flatMap(([name, address]) => [
      [`${name}, a link`, `See [the plan](${address}) now`],
      [`${name}, a link in brackets`, `Here (see [the plan](${address})) now`],
      [`${name}, on its own`, `See ${address} now`],
      [`${name}, a link in angle brackets`, `See [the plan](<${address}>) now`],
    ]),
    ...Object.entries({ ...PAIRED, ...UNPAIRED }).map(([name, address]) => [`${name}, a link as the reader writes it`, `See [the plan](${written(address)}) now`]),
  ];

  it.each(texts)('hides a code %s, and the answer gives the text back unchanged', (_, text) => {
    const { sent, answer } = exchange(text);
    expect(sent).not.toContain(CODE);
    expect(sent.startsWith(text.slice(0, 4)) && sent.endsWith(' now'), 'control: the text around the link is sent').toBe(true);
    expect(answer).toBe(text);
  });

  it('cuts a text before such a link, never inside its address', () => {
    const text = 'See [x](https://a.example/b(1)/c) now';
    const cut = safeCut(new PrivacyRequestFilter(config), text, text.indexOf('/c'), new PrivacyFilterContext(config, TEST_KEY));
    expect(cut.text).toBe('See ');
  });
});
