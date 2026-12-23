/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The message view finds an email's quotes on a real DOM: which one collapses, which answers stay visible, and that the
// time grows with the email's length.

import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { timed } from './helpers/cpuTime.js';

const script = (file) => readFileSync(resolve(import.meta.dirname, '..', file), 'utf8');
const DETECTION = script('agent/modules/quoteAndSignature.js');
const BUBBLE = ['theme/modules/messageBubbleConfig.js', 'theme/modules/messageBubbleStyles.js', 'theme/modules/messageBubble.js'].map(script);
const REPLY = '<div>Sure.</div><div>On Monday, Kim wrote:</div>';

/** The page with its scripts loaded; `show` runs the message view on it. */
function page(html) {
  const { window } = new JSDOM(`<!doctype html><body>${html}</body>`, { runScripts: 'outside-only' });
  window.console = { log() {}, error() {}, warn() {}, debug() {} };
  window.eval(DETECTION);
  const show = () => {
    for (const code of BUBBLE) window.eval(code);
    if (window.document.readyState === 'loading') window.document.dispatchEvent(new window.Event('DOMContentLoaded'));
    const quote = window.document.querySelector('.tm-quote-wrapper');
    return quote && quote.textContent.replace(/Show quoted text/g, '').trim();
  };
  return { window, body: window.document.body, detect: window.TabMailQuoteDetection, show };
}

describe('answers between quotes', () => {
  const quote = (text) => `<blockquote>${text}</blockquote>`;
  it.each([
    ['an answer between two quotes', quote('a') + 'yes' + quote('b'), true],
    ['nothing between two quotes', quote('a') + '<br> ' + quote('b'), false],
    ['one letter is no answer', quote('a') + 'x' + quote('b'), false],
    ['an answer after an empty pair', quote('a') + quote('b') + 'yes' + quote('c'), true],
    ['an answer beside a quote in its own block', quote('a') + `<div>yes${quote('b')}</div>`, true],
    ['quotes in blocks of their own', `<div>${quote('a')}</div><div>${quote('b')}</div>`, false],
    ['text after the last quote only', quote('a') + quote('b') + 'bye', false],
    ['text after a block that holds the last quote', quote('a') + `<div>${quote('b')}</div>bye`, true],
    ['one block after another, then an answer', `<div>${quote('a')}<div>${quote('b')}</div></div>${quote('c')}yes${quote('d')}`, true],
  ])('%s', (_name, html, answers) => {
    const { detect, body } = page(html);
    expect(detect.hasInlineAnswersInDOM(body)).toBe(answers);
  });

  it.each([
    ['answers between quotes stay, the last quote collapses', `${REPLY}${quote('first')}<div>yes</div>${quote('second')}`, 'second'],
    ['empty quotes after it collapse with the last one', `${REPLY}${quote('first')}<div>yes</div>${quote('second')}${quote('')}`, ''],
    ['a last quote whose neighbour in another block has text after it',
      `${REPLY}${quote('first')}<div>yes</div><div>${quote('second')}</div><div>${quote('third')}no thanks</div>`, 'second'],
    ['an attribution on two lines, the first one ending in a line break', `<div>Noon works.</div><div>Kim \u4E8E\n</div><div>2026 \u5199\u9053\uFF1A</div>${quote('When?')}`, 'Kim \u4E8E\n2026 \u5199\u9053\uFF1AWhen?'],
    ['an attribution on two lines, the first one in a block of its own', `<div>Noon works.</div><div><div>Kim \u4E8E</div></div><div>2026 \u5199\u9053\uFF1A</div>${quote('When?')}`, 'Kim \u4E8E2026 \u5199\u9053\uFF1AWhen?'],
    ['a last quote in a block of its own', `${REPLY}${quote('first')}<div>yes</div><div>${quote('second')}</div>`, 'second'],
  ])('%s', (_name, html, collapsed) => {
    expect(page(html).show()).toBe(collapsed);
  });

  it('no last quote stands alone when every quote has an answer after it: the whole quoted part collapses', () => {
    expect(page(`${REPLY}${quote('first')}<div>yes</div>${quote('second')}<div>no thanks</div>`).show()).toBe('On Monday, Kim wrote:firstyessecondno thanks');
  });
});

describe('the time grows with the length', () => {
  const quotes = (n) => '<blockquote></blockquote>'.repeat(n);
  it.each([
    ['many answer lines', 30000, (n) => REPLY + '<div>' + 'a<br>'.repeat(n) + '</div>', ({ detect, body }) => detect.findQuoteBoundaryByText(body)],
    ['quotes beside quotes in blocks', 1000, (n) => '<blockquote></blockquote><div><blockquote></blockquote></div>'.repeat(n), ({ detect, body }) => detect.hasInlineAnswersInDOM(body)],
    ['many quotes before the last answer', 2000, (n) => `${REPLY}<blockquote>a</blockquote><div>ok</div><blockquote>b</blockquote>${quotes(n)}<div>end</div>`, ({ show }) => show()],
  ])('%s', (_name, count, html, run) => {
    const times = [count, 4 * count].map((n) => { const p = page(html(n)); const { elapsed } = timed(() => run(p)); p.window.close(); return elapsed; });
    // Four times the length: about four times the time, sixteen times when each part is read again for every other.
    expect(times[1]).toBeLessThan(8 * Math.max(times[0], 50));
  }, 120_000);
});
