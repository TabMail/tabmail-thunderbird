/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// exactAddresses.test.js: a link the AI takes over from an email into a text it writes is the email's own address in a
// prepared reply's draft text, a compose edit and a summary. Words a person typed stay as typed. The iPhone app checks the same addresses (ExactAddressTests).
//
// Fakes: the model, which copies the address as it was given (or its placeholder, when the add-on hid it), the store
// and the browser API. The email's text, the request, the answer's stored form and getSuggestion are the add-on's own.

import { JSDOM } from 'jsdom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PrivacyEngine } from '../agent/modules/privacyFilter/exchange.js';
import { config, TEST_KEY } from './helpers/privacyFilter.js';

const h = vi.hoisted(() => {
  const event = (add = () => {}) => ({ addListener: add, removeListener() {} });
  const h = { send: null, correct: null, store: {}, html: '', message: null };
  globalThis.browser = globalThis.messenger = {
    storage: { session: { get: async () => ({}), set: async () => {}, remove: async () => {} }, local: { get: async () => ({}), set: async () => {} }, onChanged: event() },
    runtime: { getManifest: () => ({ version: '1.0.0' }), getURL: (path) => path, onMessage: event((listener) => { h.message = listener; }), onSuspend: event() },
    tmHdr: { getHasReBulk: async (ids) => ids.map(() => false) },
    messages: { get: async () => ({ id: 2, subject: 'Example' }) },
    compose: { getComposeDetails: async () => ({ type: 'reply', subject: 'Re: Plan', from: 'user@example.com', to: [], cc: [] }), setComposeDetails: async () => {}, onBeforeSend: event(), onAfterSend: event() },
    scripting: { compose: { unregisterScripts: async () => {}, registerScripts: async () => {} } },
    tmComposeRecipients: { onChanged: event(), onLinesClosed: event() },
    tabs: { sendMessage: async () => {}, onRemoved: event(), onCreated: event() },
  };
  globalThis.window ??= {};
  h.send = vi.fn();
  h.correct = vi.fn();
  return h;
});

vi.mock('../agent/modules/llm.js', async importOriginal => ({ ...(await importOriginal()), sendChat: h.send }));
vi.mock('../agent/modules/idbStorage.js', () => ({
  get: vi.fn(async key => (typeof key === 'string' ? { [key]: h.store[key] } : Object.fromEntries(key.filter(k => k in h.store).map(k => [k, h.store[k]])))),
  // A copy, as IndexedDB stores a structured clone: the caller's later changes to the object are not stored.
  set: vi.fn(async obj => { Object.assign(h.store, structuredClone(obj)); }),
  remove: vi.fn(async keys => { for (const k of keys) delete h.store[k]; }),
  getAllKeys: vi.fn(async () => Object.keys(h.store)),
}));
vi.mock('../agent/modules/utils.js', async importOriginal => ({
  ...(await importOriginal()),
  log: vi.fn(),
  getUniqueMessageKey: vi.fn(async header => header?.headerMessageId ?? null),
  getIdentityForMessage: vi.fn(async () => null),
  getRealSubject: vi.fn(async header => header?.subject || ''),
  safeGetFull: vi.fn(async () => ({ parts: [{ contentType: 'text/html', body: h.html }] })),
  indexHeader: vi.fn(),
  saveChatLog: vi.fn(),
}));
vi.mock('../chat/modules/helpers.js', () => ({
  formatTimestampForAgent: () => 'synthetic-time',
  getUserName: async () => 'Example User',
  getSenderName: async () => 'Example User',
}));
vi.mock('../agent/modules/messagePrefilter.js', () => ({ analyzeEmailForReplyFilter: async () => ({ isNoReply: false, hasUnsubscribe: false }) }));
vi.mock('../agent/modules/promptGenerator.js', () => ({ getUserCompositionPrompt: async () => '', getUserKBPrompt: async () => '' }));
vi.mock('../agent/modules/deviceSync.js', () => ({ probeAICache: vi.fn(async () => null) }));
vi.mock('../agent/modules/senderFilter.js', () => ({ computeRecipientStatus: async () => '' }));
vi.mock('../chat/tools/core.js', () => ({ executeToolsHeadless: vi.fn() }));
vi.mock('../chat/modules/idTranslator.js', () => ({ createIsolatedContext: vi.fn() }));
vi.mock('../chat/modules/persistentChatStore.js', () => ({ loadIdMap: vi.fn(), saveIdMap: vi.fn(), saveIdMapImmediate: vi.fn() }));
vi.mock('../compose/modules/autocompleteGenerator.js', () => ({ generateCorrection: h.correct }));
vi.mock('../compose/modules/edit.js', () => ({ runComposeEdit: vi.fn() }));
vi.mock('../compose/modules/draftRecipients.js', () => ({ addWords: vi.fn(), nameAdded: vi.fn(), recipientsChanged: vi.fn(), close: vi.fn(), forget: vi.fn() }));

const { PrivacyToolLoop } = await import('../agent/modules/privacyLoop.js');
const { cacheReply } = await import('../agent/modules/replyGenerator.js');
const { decodedSummary } = await import('../agent/modules/storedText.js');
const { exactAddresses } = await import('../agent/modules/markdownLinks.js');
const { processEditJson } = await import('../agent/modules/llm.js');
const { stripHtml } = await import('../agent/modules/utils.js');
await import('../compose/background.js');
const dom = new JSDOM('');
globalThis.DOMParser = dom.window.DOMParser;
globalThis.Node = dom.window.Node;
const engine = new PrivacyEngine(config, TEST_KEY);
const header = { id: 1, headerMessageId: 'synthetic@example.com', subject: 'Plan', author: 'Ann <ann@example.com>', date: new Date().toISOString() };

const CODE = 'c9f0f895fb98ab91';
const ADDRESSES = [
  `https://trips.example.com/share/8f14e45fceea167a5a36dedd4bea2543?invite=${CODE}`,
  `https://files.example.com/a(1)/8f14e45fceea167a5a36dedd4bea2543?invite=${CODE}`,
  `https://shop.example.com/r;v=2/8f14e45fceea167a5a36dedd4bea2543?invite=${CODE}`,
  'https://en.example.org/wiki/Name',
  'https://en.example.org/wiki/Name_(city)',
  'https://docs.example.com/guide;v=2/start',
  'https://en.example.org/~sam/New_Name_(city)/a*b[1]?page=1&view=2',
];
const CITY = ADDRESSES[4];

const html = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
/** An email's link to `address`, its words "Trip plan" or the address itself. */
const emailLink = (address, asWords) => `<p><a href="${html(address)}">${asWords ? html(address) : 'Trip plan'}</a></p>`;
/** What stands as the words and as the address of the link in the line of `text` that starts with one. */
function linkParts(text) {
  const [, words, address] = text.match(/^\[((?:\\.|[^\\\n])*?)\]\((.*)\)$/m);
  return { words, address };
}
/** `address` as the AI reads it: what the add-on's own reader writes for a link of an email. */
const given = (address) => linkParts(stripHtml(emailLink(address, false))).address;
/** The same where the address is the link's own words. */
const givenAsWords = (address) => linkParts(stripHtml(emailLink(address, true))).words;
/** `address` as an email's own link words stand in a draft: exact, but with its marks where square brackets in them would end the words. */
const shownAsWords = (address) => (address.includes('[') ? givenAsWords(address) : address);
/** What getSuggestion answers the compose window for its empty or typed draft. */
const suggestion = (userMessage) => h.message({ type: 'getSuggestion', context: { userMessage } }, { tab: { id: 41 } });

beforeEach(() => {
  for (const k of Object.keys(h.store)) delete h.store[k];
  h.correct.mockReset();
});

describe('exactAddresses', () => {
  it.each(ADDRESSES)('reads %s exact again, on its own and in a link', (address) => {
    for (const inMarkdownLinks of [true, false]) {
      for (const copied of [given(address), givenAsWords(address)]) {
        expect(exactAddresses(`Here it is: ${copied} (see you)`, { inMarkdownLinks })).toBe(`Here it is: ${address} (see you)`);
      }
      expect(exactAddresses(address, { inMarkdownLinks })).toBe(address);
    }
    const link = `Here is [the plan](${given(address)}).`;
    expect(exactAddresses(link, { inMarkdownLinks: false })).toBe(link);
    expect(exactAddresses(link, { inMarkdownLinks: true })).toBe(`Here is [the plan](${address}).`);
    expect(exactAddresses(`[${givenAsWords(address)}](${given(address)})`, { inMarkdownLinks: true })).toBe(`[${shownAsWords(address)}](${address})`);
  });

  // In a link of a draft the marks go only where the link reads back whole with the exact text.
  it.each([
    ['only an opening bracket', 'https://files.example.com/a(1/b', 'https://files.example.com/a(1/b'],
    ['a pair, one inside another', 'https://files.example.com/a(b(1))/c', 'https://files.example.com/a(b(1))/c'],
    ['a semicolon', 'https://files.example.com/a;b', 'https://files.example.com/a;b'],
    ['only a closing bracket', 'https://files.example.com/a)1/b', 'https://files.example.com/a\\)1/b'],
    ['a closing and an opening bracket', 'https://files.example.com/a)(1/b', 'https://files.example.com/a\\)\\(1/b'],
    ['one closing bracket more', 'https://files.example.com/a(1))/b', 'https://files.example.com/a\\(1\\)\\)/b'],
    ['a real backslash before a bracket', 'https://files.example.com/a\\(1)/b', 'https://files.example.com/a\\\\\\(1\\)/b'],
    ['a real backslash', 'https://files.example.com/a\\b', 'https://files.example.com/a\\\\b'],
  ])('in a link of a draft, an address with %s', (_, address, inLink) => {
    const link = `[the plan](${given(address)})`;
    expect(exactAddresses(`See ${link}, (${link})`, { inMarkdownLinks: true })).toBe(`See [the plan](${inLink}), ([the plan](${inLink}))`);
    expect(exactAddresses(`See ${link}`, { inMarkdownLinks: false }), 'on a screen: as written').toBe(`See ${link}`);
    expect(exactAddresses(`See ${given(address)}`, { inMarkdownLinks: true }), 'on its own: exact').toBe(`See ${address}`);
  });

  it('keeps the marks of a link only in the part that needs them', () => {
    const at = (words, address) => exactAddresses(`[${words}](${address})`, { inMarkdownLinks: true });
    expect(at('https://a.example/x\\_y', 'https://a.example/x\\)y')).toBe('[https://a.example/x_y](https://a.example/x\\)y)');
    expect(at('https://a.example/x\\[1\\]', 'https://a.example/x\\(1\\)')).toBe('[https://a.example/x\\[1\\]](https://a.example/x(1))');
    expect(at('https://a.example/x\\[1', 'https://a.example/y\\;1'), 'only an opening square bracket').toBe('[https://a.example/x\\[1](https://a.example/y;1)');
    expect(at('https://a.example/x\\\\\\_y', 'https://a.example/y\\;1'), 'a real backslash').toBe('[https://a.example/x\\\\\\_y](https://a.example/y;1)');
    expect(at('a \\[note\\]', 'notes\\(1\\)'), 'no address: as written').toBe('[a \\[note\\]](notes\\(1\\))');
  });

  it.each([
    ...['\\', '(', ')', '<', '>', ';'].map((sign) => [sign, "a link's address", given]),
    ...['\\', '[', ']', '`', '*', '_', '<', '>', '~'].map((sign) => [sign, "a link's words", givenAsWords]),
  ])('reads the sign %s back from %s', (sign, _, read) => {
    const marked = read(`https://files.example.com/a${sign}b`);
    expect(marked, 'control: the reader marks it').toBe(`https://files.example.com/a\\${sign}b`);
    expect(exactAddresses(marked, { inMarkdownLinks: false })).toBe(`https://files.example.com/a${sign}b`);
  });

  it.each(['https://files.example.com/r?a=1&b=2', 'https://files.example.com/r?a=1&amp;b=2'])('reads the ampersand of %s back, once', (address) => {
    expect(givenAsWords(address), 'control: the reader marks each one').toBe(address.replaceAll('&', '&amp;'));
    expect(given(address), 'control: the reader marks the semicolon').toBe(address.replaceAll(';', '\\;'));
    for (const copied of [given(address), givenAsWords(address)]) expect(exactAddresses(copied, { inMarkdownLinks: false })).toBe(address);
    expect(exactAddresses('Q&amp;A', { inMarkdownLinks: false }), 'no address: as written').toBe('Q&amp;A');
  });

  it.each([
    // No address: as written.
    ['Use C:\\(old\\) and \\; here', 'Use C:\\(old\\) and \\; here'],
    ['files.example.com/a\\(1\\)', 'files.example.com/a\\(1\\)'],
    // The address ends at a space or a new line.
    ['https://a.example.com/x\\(1\\) and \\(this\\)', 'https://a.example.com/x(1) and \\(this\\)'],
    ['https://a.example.com/x\n\\(this\\)', 'https://a.example.com/x\n\\(this\\)'],
    ['https://a.example.com/x\u00A0\\(this\\)', 'https://a.example.com/x\u00A0\\(this\\)'],
    // Another backslash in an address, and one at the end.
    ['https://a.example.com/x\\y\\', 'https://a.example.com/x\\y\\'],
    // Capital letters, a mail address, two addresses.
    ['HTTP://A.example.com/X\\(1\\)', 'HTTP://A.example.com/X(1)'],
    ['mailto:pat@example.com?subject=a\\;b', 'mailto:pat@example.com?subject=a;b'],
    ['https://a.example.com/\\(1\\) https://b.example.com/\\(2\\)', 'https://a.example.com/(1) https://b.example.com/(2)'],
    // A sign that carries an accent mark.
    ['https://a.example.com/x\\(\u0301y', 'https://a.example.com/x(\u0301y'],
    ['', ''],
    [undefined, undefined],
  ])('changes only an address: %j', (text, exact) => {
    for (const inMarkdownLinks of [true, false]) expect(exactAddresses(text, { inMarkdownLinks })).toBe(exact);
  });

  it('makes an address beside a link exact while the link stays as written', () => {
    const link = '[the plan](https://a.example.com/x\\(1\\))';
    const text = `https://b.example.com/\\(2\\) ${link} https://c.example.com/\\(3\\)`;
    expect(exactAddresses(text, { inMarkdownLinks: false })).toBe(`https://b.example.com/(2) ${link} https://c.example.com/(3)`);
    expect(exactAddresses(text, { inMarkdownLinks: true })).toBe('https://b.example.com/(2) [the plan](https://a.example.com/x(1)) https://c.example.com/(3)');
    // A real backslash right before a sign: the reader doubles it, and it is kept.
    const real = 'https://files.example.com/a\\(b';
    expect(given(real)).toBe('https://files.example.com/a\\\\\\(b');
    expect(exactAddresses(given(real), { inMarkdownLinks: false })).toBe(real);
    // Two links stay; a link ends the address it touches.
    expect(exactAddresses(`${link} and ${link} https://b.example.com/\\(2\\)`, { inMarkdownLinks: false })).toBe(`${link} and ${link} https://b.example.com/(2)`);
    const touching = `https://b.example.com/x${link}\\(d\\)`;
    expect(exactAddresses(touching, { inMarkdownLinks: false })).toBe(touching);
  });
});

describe('a text the AI wrote', () => {
  // The second time the email shows the address itself as the link's words, and the model copies those.
  it.each(ADDRESSES.flatMap((address) => [[address, false], [address, true]]))('a prepared reply puts %s in the draft (copied from the words: %s)', async (address, asWords) => {
    h.html = `<p>Can you send me the trip plan again?</p>${emailLink(address, asWords)}`;
    let sent;
    h.send.mockImplementation(async (messages, options) => {
      const loop = new PrivacyToolLoop(options.privacyReader, options.privacyScope(engine));
      sent = loop.prepare({ messages }).messages.map((m) => Object.values(m).join('\n')).join('\n');
      const link = linkParts(sent);
      const copied = asWords ? link.words : link.address;
      const answer = JSON.stringify({ subject: 'Re: Plan', body: `Here it is: ${copied} or [${asWords ? copied : 'the plan'}](${link.address})`, text_message: '', change_command: '' });
      return { assistant: loop.restoredAnswer(answer), assistant_encoded: loop.encodedAnswer(answer) };
    });
    await cacheReply('synthetic:key', header, {});
    expect(sent, 'control: a code in it was hidden from the model').not.toContain(CODE);
    // As composeTracker copies it for the window.
    const { reply, values } = h.store['reply:synthetic:key'];
    h.store['activePrecompose:41'] = { content: reply, values, directReplace: false };
    expect((await suggestion('')).suggestion).toBe(`Here it is: ${address} or [${asWords ? shownAsWords(address) : 'the plan'}](${address})`);
  });

  it('a compose edit gives the draft the exact address', () => {
    const answer = JSON.stringify({
      subject: 'Re: Plan', body: `See ${given(CITY)} or [this](${given(CITY)})`,
      add_to: [], remove_to: [], add_cc: [], remove_cc: [], add_bcc: [], remove_bcc: [],
    });
    expect(processEditJson(answer).body).toBe(`See ${CITY} or [this](${CITY})`);
  });

  it('a summary shows the exact address; a link with words stays as written', async () => {
    const link = `[the page](${given(CITY)})`;
    const text = `See ${given(CITY)}`;
    const shown = await decodedSummary({ blurb: text, detailed: `${text} ${link}`, todos: text, reminder: { content: text }, values: [] });
    expect(shown).toEqual({ blurb: `See ${CITY}`, detailed: `See ${CITY} ${link}`, todos: `See ${CITY}`, reminder: { content: `See ${CITY}` } });
    const words = givenAsWords(CITY);
    expect((await decodedSummary({ blurb: `See ${words}`, values: [] })).blurb).toBe(`See ${CITY}`);
    const whole = `See [${words}](${given(CITY)})`;
    expect((await decodedSummary({ blurb: whole, values: [] })).blurb, "a whole link stands with its marks").toBe(whole);
    // An address that was hidden from the model as a whole: exact once its value is back.
    const values = [{ kind: 'CODE', id: 'a1b2c3d4e5', value: given(CITY) }];
    expect((await decodedSummary({ blurb: 'See [CODE_a1b2c3d4e5]', values })).blurb).toBe(`See ${CITY}`);
  });
});

it('words a person typed stay as typed', async () => {
  const typed = 'I typed https://files.example.com/a\\(1\\)/b\\;c';
  h.correct.mockResolvedValue(`${typed}.`);
  const answer = await suggestion(typed);
  expect(h.correct.mock.calls[0][0].userMessage).toBe(typed);
  expect(answer).toMatchObject({ usertext: typed, suggestion: `${typed}.` });
});
