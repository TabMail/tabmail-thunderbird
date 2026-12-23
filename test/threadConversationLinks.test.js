/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// threadConversationLinks.test.js — a thread bubble shows a link as its label (#162).
// Converted text writes links as [label](address) for the agent and search; the
// bubble is a display surface and keeps showing the text the message shows.

import { JSDOM } from 'jsdom';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { tbMessages, withTbAddressFields } from './helpers/tbAddressParser.js';

const deps = vi.hoisted(() => ({ full: vi.fn() }));

vi.mock('../agent/modules/config.js', () => ({
  SETTINGS: {
    verboseLogging: false, debugLogging: false, debugMode: false, logTruncateLength: 100, getFullDiag: {},
    threadConversation: {
      source: 'folderThread', maxThreadMessages: 50, excludeCurrentMessage: false, includeBody: true,
      bodyMaxLength: null, previewLines: 2, previewLogSampleMax: 5, dedupeLogSampleMax: 5,
      excludeFutureMessages: false, futureDropLogSampleMax: 5,
    },
  },
}));
vi.mock('../agent/modules/thinkBuffer.js', () => ({ getAndClearThink: vi.fn(() => null) }));
vi.mock('../agent/modules/quoteAndSignature.js', () => ({}));
vi.mock('../agent/modules/actionCache.js', () => ({ getActionForWeId: vi.fn(async () => null) }));
vi.mock('../agent/modules/utils.js', async importOriginal => ({
  ...(await importOriginal()),
  safeGetFull: deps.full,
  getIdentityForMessage: vi.fn(async () => null),
}));

const { fetchAndSendThreadConversation } = await import('../theme/modules/threadConversation.js');

let savedNode;
beforeAll(() => {
  const { window } = new JSDOM('');
  savedNode = globalThis.Node;
  globalThis.Node = window.Node;
  globalThis.DOMParser = window.DOMParser;
});
afterAll(() => {
  globalThis.Node = savedNode;
  delete globalThis.DOMParser;
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

// Renders the thread view for these related messages (as the thread experiment lists them),
// with `messages` (tbMessages()) answering tmHdr.getAddressFields; returns the bubbles sent.
async function renderThread(related, messages, fulls, shown = async () => [{ id: 1 }]) {
  for (const full of fulls) deps.full.mockResolvedValueOnce(full);
  const sendMessage = vi.fn(async () => {});
  vi.stubGlobal('browser', withTbAddressFields({
    threadMessages: {
      getThreadParents: vi.fn(),
      getThreadMessages: vi.fn(async () => ({ success: true, messages: related })),
    },
    messages: { get: vi.fn(async id => ({ id })), listAttachments: vi.fn(async () => []) },
    accounts: { list: vi.fn(async () => []) },
    messageDisplay: { getDisplayedMessages: async () => ({ messages: await shown() }) },
    tabs: { sendMessage },
  }, messages));
  await fetchAndSendThreadConversation(7, 1);
  expect(sendMessage.mock.calls.length).toBeLessThanOrEqual(1);
  return sendMessage.mock.calls[0]?.[1].messages ?? null;
}

describe('the thread of an email', () => {
  it.each([
    ['is not sent when the tab shows another email by the time it is read', [{ id: 2 }]],
    ['is not sent when several other emails are selected by then', [{ id: 2 }, { id: 3 }]],
    ['is not sent when no email is shown by then', []],
  ])('%s', async (_name, shown) => {
    const messages = tbMessages();
    const { id } = messages.add({ from: 'Bob <bob@example.com>' });
    const full = { __tmSynthetic: true, body: 'Hello' };
    const related = [{ weId: id, date: earlier(), from: 'Bob' }];
    expect(await renderThread(related, messages, [full], async () => shown)).toBeNull();
    expect(await renderThread(related, messages, [full])).toHaveLength(1);
  });
});

const earlier = () => new Date(Date.now() - 60 * 60 * 1000).toISOString();

async function bubble(full, rawFrom = 'Bob <bob@example.com>') {
  const messages = tbMessages();
  const { id } = messages.add({ from: rawFrom });
  const bubbles = await renderThread([{ weId: id, date: earlier(), from: 'Bob' }], messages, [full]);
  expect(bubbles).toHaveLength(1);
  return bubbles[0];
}

async function bubbleBody(full) {
  return (await bubble(full)).body;
}

describe('thread bubble body', () => {
  it('shows a converted HTML body with each link as its label', async () => {
    const body = await bubbleBody({ parts: [{ contentType: 'text/html', body:
      '<p>Read <a href="https://example.com/a">the *post*</a> and <a href="mailto:a@example.com">a@example.com</a>.</p>' }] });
    expect(body).toBe('Read the *post* and a@example.com.');
  });

  it('shows text an HTML body writes as Markdown as written, and only its anchors as their label', async () => {
    const body = await bubbleBody({ parts: [{ contentType: 'text/html', body:
      '<p>Type [x](https://example.com/x) exactly, then <a href="https://example.com/y">the link</a>.</p>' }] });
    expect(body).toBe('Type [x](https://example.com/x) exactly, then the link.');
  });

  it('shows an FTS cache body with each link as its label', async () => {
    const body = await bubbleBody({ __tmSynthetic: true, body: 'Read [the \\*post\\*](https://example.com/a) and [Q&amp;A](https://example.com/q).' });
    expect(body).toBe('Read the *post* and Q&A.');
  });

  it('shows a text/plain body as written', async () => {
    const body = await bubbleBody({ parts: [
      { contentType: 'text/plain', body: 'Written as [a](https://example.com/a) by hand' },
      { contentType: 'text/html', body: '<p>Written as <a href="https://example.com/a">a</a> by hand</p>' },
    ] });
    expect(body).toBe('Written as [a](https://example.com/a) by hand');
  });
});

// The bubble shows the sender's name from Thunderbird's own parse of the raw From header,
// or its address when it has none.
describe('thread bubble sender', () => {
  it.each([
    ['"Me <me@example.com>" <other@example.net>', 'Me <me@example.com>'],
    ['"Doe, John" <john@example.com>', 'Doe, John'],
    ['"Ann \\"x\\"" <a@example.com>', 'Ann "x"'],
    ['=?UTF-8?Q?Ren=C3=A9?= <r@example.com>', 'Ren\u00e9'],
    ['John@Example.com', 'John@Example.com'],
    ['MAILER-DAEMON', 'MAILER-DAEMON'],
    ['"\\"x\\" <me@example.com> \\"" <bob@example.net>', '"x" <me@example.com> "'],
    ['=?UTF-8?Q?=22x=22_<me@example.com>,_=22y=22?= <bob@example.net>', '"x" <me@example.com>, "y"'],
  ])('From: %s → %s', async (rawFrom, expected) => {
    const message = await bubble({ parts: [{ contentType: 'text/plain', body: 'Hi' }] }, rawFrom);
    expect(message.from).toBe(expected);
  });

  it('reads every bubble\'s sender in one call', async () => {
    const messages = tbMessages();
    const ids = ['Ann <a@example.com>', 'b@example.net', '"Doe, John" <john@example.com>'].map(from => messages.add({ from }).id);
    const spy = vi.spyOn(messages, 'getAddressFields');
    const text = { parts: [{ contentType: 'text/plain', body: 'Hi' }] };
    const bubbles = await renderThread(ids.map(weId => ({ weId, date: earlier(), from: 'unused' })), messages, [text, text, text]);
    expect(bubbles.map(b => b.from)).toEqual(['Ann', 'b@example.net', 'Doe, John']);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(ids);
  });

  it('shows the thread source\'s own sender text, as it is, when the header cannot be read', async () => {
    const messages = tbMessages();
    const text = { parts: [{ contentType: 'text/plain', body: 'Hi' }] };
    const bubbles = await renderThread([
      { weId: 41, date: earlier(), from: 'Doe, John' },
      { weId: 42, date: earlier(), from: 'Me <me@example.com>' },
      { weId: 43, date: earlier(), from: '' },
    ], messages, [text, text, text]);
    expect(bubbles.map(b => b.from)).toEqual(['Doe, John', 'Me <me@example.com>', 'Unknown']);
  });

  it('still shows the thread, with the source\'s own sender text, when reading the senders fails', async () => {
    const messages = tbMessages();
    const ids = ['Ann <a@example.com>', '"Doe, John" <john@example.com>'].map(from => messages.add({ from }).id);
    vi.spyOn(messages, 'getAddressFields').mockRejectedValueOnce(new Error('synthetic read failure'));
    const text = { parts: [{ contentType: 'text/plain', body: 'Hi' }] };
    const bubbles = await renderThread([
      { weId: ids[0], date: earlier(), from: 'Ann' },
      { weId: ids[1], date: earlier(), from: 'Doe, John' },
    ], messages, [text, text]);
    expect(bubbles.map(b => [b.from, b.body])).toEqual([['Ann', 'Hi'], ['Doe, John', 'Hi']]);
  });
});
