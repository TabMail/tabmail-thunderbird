/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The chat renders what the user typed and the answer as shown (hidden values written out) through renderMarkdown.
// A link's id is whatever sat in its parentheses, so it can be an address or an event's title, and an event link's
// tooltip holds the event's title and attendees: the log names a link's type and the id's length only.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';

const h = vi.hoisted(() => ({ event: null }));

vi.mock('../agent/modules/utils.js', () => ({
  log: vi.fn(),
  normalizeUnicode: (s) => s,
  resolveUniqueMessageKey: vi.fn(async () => null),
}));
vi.mock('../chat/modules/entityResolver.js', () => ({
  resolveContactDetails: vi.fn(async () => null),
  resolveEventDetails: vi.fn(async () => h.event),
}));
vi.mock('../chat/modules/helpers.js', () => ({ getGenericTimezoneAbbr: () => '' }));
// The template store's read fails, as when the background holding it does not answer.
vi.mock('../agent/modules/templateManager.js', () => ({ getTemplate: vi.fn(async () => { throw new Error('template store unavailable'); }) }));

const { log } = await import('../agent/modules/utils.js');
const { renderMarkdown, attachSpecialLinkListeners } = await import('../chat/modules/markdown.js');

let dom;

beforeEach(() => {
  // A shown tooltip starts listening for clicks a moment later. That timer waits here, and goes at the
  // teardown, so it never fires once the page is gone.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  dom = new JSDOM('<body><div id="chat"></div></body>', { pretendToBeVisual: true });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  const start = new Date(new Date().getFullYear() + 1, 10, 12, 10, 0, 0).getTime();
  h.event = {
    ok: true, title: 'quillfeather dinner', start, end: start + 3600000, attendees: 1,
    attendeeList: ['quill@example.com'], organizer: 'quill@example.com', location: 'quillfeather hall',
  };
  log.mockClear();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  dom.window.close();
  delete globalThis.window;
  delete globalThis.document;
});

const logged = () => log.mock.calls.map(([message]) => String(message));

describe('markdown link logs', () => {
  it('log a shorthand link, a link and a failed resolution without the text in its parentheses', async () => {
    h.event = null;
    const html = await renderMarkdown('Write to (email quill@example.com) about (contact Quill Person), (contact quill book:Quill Person), '
      + '[Event](quillfeather dinner), [Event](Lunch: quillfeather dinner) and [Template](quill template).');
    // Non-vacuous: each link was converted, found and tried (no email, contact or event resolves, so none of those is
    // drawn), and each step was logged.
    expect(html).not.toMatch(/tm-(?:email|contact|event)-link/);
    for (const step of ['Converting shorthand Email link', 'Converting shorthand Contact link', 'Found special Event link',
      'Failed to resolve email', 'Failed to resolve contact', 'Failed to resolve event', 'Extracted from compound ID',
      'Extracted event ID from compound', 'Failed to resolve template']) {
      expect(logged().some((message) => message.includes(step)), step).toBe(true);
    }
    expect(logged().filter((message) => /quill/i.test(message))).toEqual([]);
  });

  it('log an event link\'s click without its tooltip', async () => {
    const container = document.getElementById('chat');
    container.innerHTML = await renderMarkdown('See [Event](quillfeather cal:evt-1) today.');
    attachSpecialLinkListeners(container);
    const link = container.querySelector('.tm-event-link');
    // Non-vacuous: the link carries the event's title, and clicking it draws the tooltip and logs the click.
    expect(link.getAttribute('data-tm-tooltip')).toContain('quillfeather dinner');
    link.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    expect(document.querySelector('.tm-tooltip')).not.toBeNull();
    expect(logged().some((message) => message.includes('Tooltip data attr (len='))).toBe(true);
    expect(logged().some((message) => message.includes('Event link clicked (id len='))).toBe(true);
    expect(logged().filter((message) => /quill/i.test(message))).toEqual([]);
  });
});
