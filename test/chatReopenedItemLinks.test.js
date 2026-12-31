/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A chat opened again shows a link to an email or a template as the open chat did, also when the stored answer holds the link's target
// as an id, and the item keeps its number for as long as the answer is kept. Everything else about the stored answer
// stays: its text, its entries, what later requests and the chat's search get.
//
// The answer goes through the real getAgentResponse, number swap, stored picture and renderer. The assistant, the mail
// store and the chat's store are made up.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { experimentFunctions } from './helpers/experimentFunctions.js';
import './setup/privacyEngine.js';

const { logged, indexed, thoughts } = vi.hoisted(() => ({ logged: [], indexed: [], thoughts: new Map() }));
const REAL = { email: 'made-up-account:Inbox:<plan@example.com>', template: 'made-up-template' };

vi.mock('../agent/modules/utils.js', () => ({
  log: (message, level = 'info') => { logged.push({ message: String(message), level }); },
  normalizeUnicode: (text) => (typeof text === 'string' ? text.normalize('NFKC') : text),
  saveChatLog() {}, saveToolCallLog: async () => {},
  resolveUniqueMessageKey: vi.fn(async (id) => (id === REAL.email ? { weID: 7 } : null)),
}));
vi.mock('../agent/modules/config.js', () => ({ SETTINGS: { debugMode: false, logFolder: 'logs' }, getTemplateWorkerUrl: vi.fn(async () => '') }));
vi.mock('../agent/modules/templateManager.js', () => ({ getTemplate: vi.fn(async (id) => (id === REAL.template ? { name: 'Visit plan' } : null)) }));
vi.mock('../agent/modules/idbStorage.js', () => ({
  get: async (keys) => Object.fromEntries([keys].flat().filter((key) => thoughts.has(key)).map((key) => [key, thoughts.get(key)])),
  set: async () => {}, remove: async () => {}, getAllKeys: async () => [],
}));
// None is found: a number is no contact's and no event's own id.
vi.mock('../chat/modules/entityResolver.js', () => ({ resolveContactDetails: vi.fn(async () => null), resolveEventDetails: vi.fn(async () => ({ ok: false })) }));
vi.mock('../fts/memoryIndexer.js', () => ({ indexChatTurn: vi.fn(async (...row) => { indexed.push(row); }) }));

globalThis.browser = {
  storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) }, onChanged: { addListener() {} } },
  runtime: { getURL: (path) => path, sendMessage: vi.fn(async () => ({ ok: true })), getManifest: () => ({ version: 'synthetic' }) },
  messages: { get: vi.fn(async () => ({ subject: 'Plan', author: 'sender@example.com', recipients: ['reader@example.com'] })) },
};

const loop = await import('../agent/modules/privacyLoop.js');
const { TEXT_READER } = await import('../agent/modules/privacyFilter/exchange.js');
const store = await import('../chat/modules/persistentChatStore.js');
const ids = await import('../chat/modules/idTranslator.js');
const snapshots = await import('../chat/modules/storedSnapshot.js');
const { ctx } = await import('../chat/modules/context.js');
const { renderMarkdown } = await import('../chat/modules/markdown.js');

const NUMBER = 4823;
const ID = '[CODE_a1b2c3d4e5]';
const entry = (value) => [{ kind: 'CODE', id: 'a1b2c3d4e5', value: String(value) }];
function parsed(html) {
  const holder = document.createElement('div');
  holder.innerHTML = html;
  return holder;
}
const linksOf = (html) => {
  const holder = parsed(html);
  return [...holder.querySelectorAll('a')].map((link) => ({ words: link.textContent, opens: link.getAttribute('data-tm-id') }));
};
/** The log lines a person has without the detailed debug log: a `[TMDBG` line without a level is one of the detailed. */
const ordinary = (lines) => lines.filter(({ message, level }) => level !== 'debug' && !(level === 'info' && message.startsWith('[TMDBG')));

beforeEach(() => {
  const { window } = new JSDOM('<!doctype html><body></body>');
  vi.stubGlobal('document', window.document);
  vi.stubGlobal('NodeFilter', window.NodeFilter);
  Object.assign(ctx.idTranslation, { idMap: new Map([[NUMBER, REAL.email]]), nextNumericId: NUMBER + 1 });
  logged.length = 0;
  indexed.length = 0;
});
afterEach(() => vi.unstubAllGlobals());

/** The turn the chat stores for an answer whose stored form is `text` with `values`, and what the storing logged. */
async function storedTurn(text, values) {
  const written = values.reduce((out, { kind, id, value }) => out.replaceAll(`[${kind}_${id}]`, value), text);
  const stored = [];
  const bubble = () => ({ classList: { add() {}, remove() {}, contains: () => false }, remove() {} });
  const { getAgentResponse } = experimentFunctions(resolve('chat/modules/converse.js'), ['getAgentResponse'], {
    window: {}, document, AbortController, setTimeout, createNewAgentBubble: async () => bubble(), appendSystemBubble: bubble, streamText: async () => {},
    updateConversationTokenUsage() {}, saveThinking: async () => {},
    generateTurnId: () => 'answer', appendTurn: async (turn) => { stored.push(turn); return { evictedTurns: [] }; }, indexTurnToFTS: async () => {},
  }, {
    './storedSnapshot.js': snapshots, './idTranslator.js': ids, './context.js': { ctx },
    './providerFailure.js': await import('../chat/modules/providerFailure.js'),
    './chatConfig.js': { CHAT_SETTINGS: { llmEmptyResponseMaxRetries: 0, toolBubbleFadeMs: 0 } },
    './privacySettings.js': { getPrivacyOptOutAllAiEnabled: async () => false },
    './toolCollapse.js': { isToolCollapseEnabled: () => false, finalizeToolGroup: async () => {} },
    '../../chatlink/modules/core.js': { isChatLinkMessage: () => false, relayStatusMessage: async () => {} },
    '../../agent/modules/privacyFilter/exchange.js': { TEXT_READER },
    '../../agent/modules/privacyLoop.js': { ...loop, bundledSessionContext: async () => ({}), PrivacyLoopScope: { session: () => ({}) } },
    '../../agent/modules/utils.js': await import('../agent/modules/utils.js'),
    '../../agent/modules/llm.js': { sendChatLoop: () => ({}), sendChat: async () => ({ assistant: written, assistant_encoded: { text, values } }) },
  });
  Object.assign(ctx, { persistedTurns: [], chatMeta: {}, chatLinkSource: null });
  const from = logged.length;
  await getAgentResponse([{ role: 'user', content: 'Show it again' }]);
  expect(stored).toHaveLength(1);
  return { turn: stored[0], written, lines: logged.slice(from) };
}
const reopened = (turn) => snapshots.shownSnapshot(turn._rendered, turn.values);

describe('a stored answer whose item link holds its target as an id', () => {
  it.each([
    ['Email', REAL.email, '📧 Plan'],
    ['Template', REAL.template, '📝 Visit plan'],
  ])('shows the link when the chat is opened again: %s', async (kind, real, words) => {
    ctx.idTranslation.idMap.set(NUMBER, real);
    const { turn, written } = await storedTurn(`Here it is again: [${kind}](${ID}).`, entry(NUMBER));
    const html = await reopened(turn);
    expect(linksOf(html)).toEqual([{ words, opens: real }]);
    expect(parsed(html).innerHTML).toBe(parsed(await renderMarkdown(written)).innerHTML);
  });

  it.each([
    ['a list', (link) => `- ${link}\n- another`],
    ['a table', (link) => `| Email |\n|---|\n| ${link} |`],
    ['bold text', (link) => `**Use ${link} today**`],
    ['backticks', (link) => `Use \`${link}\` today`],
    ['a row of links', (link) => `${link} ${link}, or ${link}`],
  ])('shows it in %s', async (_place, around) => {
    const { turn, written } = await storedTurn(around(`[Email](${ID})`), entry(NUMBER));
    expect(linksOf(await reopened(turn)).length).toBeGreaterThan(0);
    expect(parsed(await reopened(turn)).innerHTML).toBe(parsed(await renderMarkdown(written)).innerHTML);
  });

  it('keeps the item\'s number when the chat is opened with no other message naming it', async () => {
    ctx.idTranslation.idMap.set(17, 'made-up-account:Inbox:<other@example.com>');
    const { turn } = await storedTurn(`Here it is again: [Email](${ID}).`, entry(NUMBER));
    expect(turn._refs).toEqual([NUMBER]);
    ids.freeUnreferencedIds([turn]);
    expect([...ctx.idTranslation.idMap]).toEqual([[NUMBER, REAL.email]]);
  });

  it('puts the number in no other place of the stored picture', async () => {
    const { turn } = await storedTurn(`Number ${ID}: [Email](${ID}), [the page](https://example.com/${ID}), [${ID}](https://example.com/a), \`${ID}\`.`, entry(NUMBER));
    expect(linksOf(turn._rendered)[0]).toEqual({ words: '📧 Plan', opens: REAL.email });
    expect(turn._rendered).not.toContain(String(NUMBER));
    expect(turn._rendered).toContain(`Number ${ID}: `);
    expect(turn._rendered).toContain(`<code>${ID}</code>`);
  });
});

describe('a stored answer\'s item link stays as it is stored', () => {
  const asStored = async (text, values) => {
    const { turn, lines } = await storedTurn(text, values);
    expect(turn._refs).toEqual([]);
    expect(turn._rendered).toBe(await snapshots.storedSnapshot(text));
    for (const { value } of values) for (const { message } of lines) expect(message).not.toContain(value);
  };

  it('for a number the chat has dropped', async () => {
    ids.freeUnreferencedIds([]);
    expect(ctx.idTranslation.idMap.size).toBe(0);
    await asStored(`See [Email](${ID}).`, entry(NUMBER));
  });

  it.each([
    ['a number with a zero in front', '0482'],
    ['digits with a sign', '+482'],
    ['digits with a space', '482 '],
    ['digits of another script', '\u0664\u0668\u0662'],
    ['an exponent', '482e0'],
    ['letters and digits', 'A482'],
  ])('for %s', async (_what, value) => {
    ctx.idTranslation.idMap.set(482, REAL.email);
    await asStored(`See [Email](${ID}).`, entry(value));
  });

  it('for a link of another kind, an id with words beside it, and an id with no entry', async () => {
    const others = `See [Page](${ID}), [Contact](${ID}), [Event](${ID}), [Email](${ID} x) or [Email](x ${ID}).`;
    await asStored(others, entry(NUMBER));
    expect(await snapshots.withItemNumbers({ text: others, values: entry(NUMBER) })).toBe(others);
    await asStored(`See [Email](${ID}).`, []);
    await asStored('See [Email]([CODE_zzzzzzzzzz]).', entry(NUMBER));
  });
});

describe('only the stored picture and the kept numbers know the target', () => {
  const TEXT = `The number is ${ID}. Here it is again: [Email](${ID}).`;

  it('keeps the stored text and its entries', async () => {
    const { turn } = await storedTurn(TEXT, entry(NUMBER));
    const { _rendered, _refs, _ts, ...rest } = turn;
    expect(rest).toEqual({ role: 'assistant', content: TEXT, values: entry(NUMBER), _id: 'answer', _type: 'normal', _chars: TEXT.length });
  });

  it('sends the same in later requests, the number in none', async () => {
    const { turn } = await storedTurn(TEXT, entry(NUMBER));
    const sent = async (turns) => (await loop.singleLoop(TEXT_READER)).prepare({ messages: await store.turnsToLLMMessages(turns) });
    const request = await sent([turn]);
    expect(request).toEqual(await sent([{ role: 'assistant', content: TEXT, values: entry(NUMBER), _id: 'answer' }]));
    expect(JSON.stringify(request)).toContain('[Email]([CODE_');
    expect(JSON.stringify(request)).not.toContain(String(NUMBER));
  });

  it('gives the chat\'s search the same text, without the number', async () => {
    const { turn } = await storedTurn(TEXT, entry(NUMBER));
    await store.indexTurnToFTS({ user_message: 'Show it again' }, turn);
    expect(indexed).toHaveLength(1);
    const [, answer, , , values] = indexed[0];
    expect(answer).toContain(`The number is ${ID}.`);
    expect(answer).not.toContain(String(NUMBER));
    expect(values).toEqual(entry(NUMBER));
  });

  it('writes the number into no ordinary log line, and into the detailed log only what showing the link writes', async () => {
    const { written, lines } = await storedTurn(TEXT, entry(NUMBER));
    const naming = (all) => all.filter(({ message }) => message.includes(String(NUMBER)));
    expect(ordinary(naming(lines))).toEqual([]);
    const from = logged.length;
    await renderMarkdown(written);
    const shown = new Set(naming(logged.slice(from)).map(({ message }) => message));
    expect(shown.size).toBeGreaterThan(0);
    for (const { message } of naming(lines)) expect(shown).toContain(message);
  });
});
