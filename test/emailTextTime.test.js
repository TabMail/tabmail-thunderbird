/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// An email's way from its raw body to a request's filtered texts takes time that grows with its length, whatever it
// repeats: its text, the search text, the reply filter, the split into message and quote, and the privacy filter. A new
// step on that way belongs in `read`.

import { JSDOM } from 'jsdom';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { PrivacyFilterContext } from '../agent/modules/privacyFilter/context.js';
import { filterParts } from '../agent/modules/privacyFilter/parts.js';
import { PrivacyRequestFilter } from '../agent/modules/privacyFilter/requestFilter.js';
import { cpuTimer } from './helpers/cpuTime.js';
import { config, TEST_KEY } from './helpers/privacyFilter.js';

vi.mock('../agent/modules/config.js', () => ({
  SETTINGS: { verboseLogging: false, debugLogging: false, debugMode: false, logTruncateLength: 100, getFullDiag: {} },
}));
vi.mock('../agent/modules/thinkBuffer.js', () => ({ getAndClearThink: vi.fn(() => null) }));

const { window } = new JSDOM('');
const parser = new window.DOMParser();
let parsed = null;
vi.stubGlobal('Node', window.Node);
// The page is parsed before the clock starts: Thunderbird's own parser does that step.
vi.stubGlobal('DOMParser', class { parseFromString() { return parsed; } });
vi.stubGlobal('browser', { storage: { onChanged: { addListener: () => {} } } });
afterAll(() => vi.unstubAllGlobals());

await import('../agent/modules/quoteAndSignature.js');
const { extractBodyFromParts, splitConvertedTextForQuote } = await import('../agent/modules/utils.js');
const { analyzeEmailForReplyFilter } = await import('../agent/modules/messagePrefilter.js');
const { extractPlainText } = await import('../fts/bodyExtract.js');

/** The email's texts as a request carries them, and the CPU time from the raw body to them. */
async function read(contentType, body) {
  parsed = contentType === 'text/html' ? parser.parseFromString(body, contentType) : null;
  const message = { contentType: 'multipart/mixed', parts: [{ contentType, body }] };
  const elapsed = cpuTimer();
  const text = await extractBodyFromParts(message, 1);
  const search = await extractPlainText(message, 1);
  await analyzeEmailForReplyFilter({ id: 1, author: 'kim@example.com' }, message, text);
  const { main, quote } = splitConvertedTextForQuote(text);
  const { parts } = filterParts(new PrivacyRequestFilter(config), [{ json: { message: main, quotes_section: quote } }],
    new PrivacyFilterContext(config, TEST_KEY));
  return { ms: elapsed(), search, sent: parts[0].json };
}

const repeated = (part) => (length) => part.repeat(Math.ceil(length / part.length));
// A hundred levels deep, again and again.
const nested = (open, close) => (length) => {
  const levels = 100;
  return `${open.repeat(levels)}a${close.repeat(levels)}`.repeat(Math.ceil(length / (levels * (open.length + close.length))));
};

const PLAIN = {
  blanks: repeated(' '), 'no-break spaces': repeated('\u00a0'), '<': repeated('<'), '[': repeated('['), '](': repeated(']('), '(': repeated('('),
  '>': repeated('>'), digits: repeated('7'), 'web addresses': repeated('http://a'), 'short lines': repeated('a\n'), 'empty lines': repeated('\n'),
  'quoted lines': repeated('> a\n'), 'mail addresses': repeated('a@example.com '), 'password cues': repeated('password: '),
};
const PAGE = {
  'no-break spaces': repeated('&nbsp;'), 'line breaks': repeated('a<br>'), 'empty quotes': repeated('<blockquote></blockquote>'),
  'nested quotes': nested('<blockquote>', '</blockquote>'), 'nested tables': nested('<table><tr><td>', '</td></tr></table>'),
  links: repeated('<a href="https://example.com/a">a</a> '),
  'nested links': nested('<a href="https://example.com/a"><table><tr><td>', '</td></tr></table></a>'),
  'an address with blanks': (length) => `<a href="a${' '.repeat(length)}b">a</a>`,
};

describe('an email is read in time that grows with its length', () => {
  const cases = [
    ...Object.entries(PLAIN).flatMap(([name, body]) => [['text/plain', name, body], ['text/plain', `Em, then ${name}`, (length) => `Em ${body(length)}`]]),
    ...Object.entries(PAGE).map(([name, body]) => ['text/html', name, body]),
  ];
  it.each(cases)('%s: %s', async (type, _name, body) => {
    // Longer each time, so that a slow step fails here at a short length.
    // A page stops earlier: the test's own parser takes most of the time there.
    for (const length of [150, 1000, 10000, 100000, ...(type === 'text/plain' ? [400000] : [])]) {
      const { ms, search, sent } = await read(type, `Noon works.\n${body(length)} Bye.`);
      expect(ms, `${length} characters`).toBeLessThan(200 + length / 100);
      expect(search).toContain('Bye.');
      expect(sent.message + sent.quotes_section).toContain('Bye.');
    }
  }, 60_000);
});
