/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A link to a template in the chat shows the template's name, and its details on a click: the real search tool, number
// swap (chat/modules/idTranslator.js), template store and renderer, over a made-up storage.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import './setup/privacyEngine.js';

const store = {};
globalThis.browser = {
  storage: {
    local: {
      get: vi.fn(async (key) => (typeof key === 'string' ? { [key]: store[key] } : store)),
      set: vi.fn(async (values) => { Object.assign(store, values); }),
    },
  },
  runtime: { getURL: (path) => path, sendMessage: vi.fn() },
};
vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn(), normalizeUnicode: (text) => (typeof text === 'string' ? text.normalize('NFKC') : text), resolveUniqueMessageKey: vi.fn(async () => null) }));
vi.mock('../agent/modules/config.js', () => ({ SETTINGS: { debugMode: false, logFolder: 'logs' }, getTemplateWorkerUrl: vi.fn(async () => '') }));
vi.mock('../agent/modules/supabaseAuth.js', () => ({ getAccessToken: vi.fn(async () => ''), getSession: vi.fn(async () => null) }));
vi.mock('../chat/modules/entityResolver.js', () => ({ resolveContactDetails: vi.fn(async () => null), resolveEventDetails: vi.fn(async () => null) }));
vi.mock('../chat/modules/helpers.js', () => ({ getGenericTimezoneAbbr: vi.fn(() => 'PT') }));

const { createTemplate } = await import('../agent/modules/templateManager.js');
const { run: searchTemplates } = await import('../chat/tools/template_search.js');
const { createIsolatedContext, processLLMResponseLLMtoTB, processToolResultTBtoLLM, toNumericId } = await import('../chat/modules/idTranslator.js');
const { attachSpecialLinkListeners, renderMarkdown } = await import('../chat/modules/markdown.js');
const { shownSnapshot, storedSnapshot } = await import('../chat/modules/storedSnapshot.js');

const NAME = 'Visit plan';
let visit;

beforeEach(() => {
  // A click starts a timer that reads `document`, which is gone after the test.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { window } = new JSDOM('<!doctype html><body></body>', { pretendToBeVisual: true });
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', window.document);
  vi.stubGlobal('NodeFilter', window.NodeFilter);
  visit = createTemplate({ name: NAME, instructions: ['Offer a time'], exampleReply: 'See you then.' });
  store.user_templates = [visit];
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function drawn(html) {
  const bubble = document.createElement('div');
  bubble.innerHTML = html;
  document.body.appendChild(bubble);
  return bubble;
}
const linksOf = (bubble) => Array.from(bubble.querySelectorAll('a.tm-template-link'));
const words = (bubble) => linksOf(bubble).map((link) => link.textContent);

describe('A template link in the chat', () => {
  it('shows the name of the template the search found', async () => {
    const answer = processToolResultTBtoLLM(await searchTemplates({ query: 'visit' }));
    const number = answer.templates[0].template_id;
    expect(typeof number).toBe('number');
    expect(words(drawn(await renderMarkdown(`I'd use [Template](${number}) here.`)))).toEqual([`📝 ${NAME}`]);
  });

  it.each([
    ['a list', (link) => `- ${link}\n- another`],
    ['a heading', (link) => `## ${link}`],
    ['a quote', (link) => `> ${link}`],
    ['a table', (link) => `| Plan |\n|---|\n| ${link} |`],
    ['bold text', (link) => `**Use ${link} today**`],
    ['backticks', (link) => `Use \`${link}\` today`],
  ])('shows the name in %s', async (_place, around) => {
    const link = `[Template](${toNumericId(visit.id)})`;
    expect(words(drawn(await renderMarkdown(around(link))))).toEqual([`📝 ${NAME}`]);
  });

  it('shows each of two templates by its own name', async () => {
    const other = createTemplate({ name: 'Second plan' });
    store.user_templates.push(other);
    const text = `[Template](${toNumericId(other.id)}) or [Template](${toNumericId(visit.id)})`;
    expect(words(drawn(await renderMarkdown(text)))).toEqual(['📝 Second plan', `📝 ${NAME}`]);
  });

  it('shows a name with signs as it was typed', async () => {
    visit.name = '<b>A</b> & *B* [c](d)';
    const bubble = drawn(await renderMarkdown(`Use [Template](${toNumericId(visit.id)}).`));
    expect(words(bubble)).toEqual([`📝 ${visit.name}`]);
    expect(linksOf(bubble)[0].children).toHaveLength(0);
  });

  it('shows the details on a click', async () => {
    const bubble = drawn(await renderMarkdown(`Use [Template](${toNumericId(visit.id)}).`));
    attachSpecialLinkListeners(bubble);
    const [link] = linksOf(bubble);
    expect(link).toBeDefined();
    link.click();
    const details = document.querySelector('.tm-tooltip')?.textContent ?? '';
    for (const part of [NAME, 'Enabled', 'Offer a time', 'See you then.']) expect(details).toContain(part);
  });

  it('shows the details of a template that is switched off, each text as it was typed', async () => {
    const typed = (word) => `<img src="x"> ${word} & 'one' "two"`;
    Object.assign(visit, { name: typed('N'), instructions: [typed('I')], exampleReply: typed('E'), enabled: false });
    const bubble = drawn(await renderMarkdown(`Use [Template](${toNumericId(visit.id)}).`));
    attachSpecialLinkListeners(bubble);
    expect(linksOf(bubble)).toHaveLength(1);
    linksOf(bubble)[0].click();
    const details = document.querySelector('.tm-tooltip');
    expect(details).not.toBeNull();
    const fields = Array.from(details.children).map((field) => field.textContent.trim());
    expect(fields).toEqual([`📝 ${typed('N')}`, 'Status: Disabled', `Instructions:• ${typed('I')}`, `Example: ${typed('E')}`]);
    expect(details.querySelector('img')).toBeNull();
  });

  it('shows the name when the chat is opened again', async () => {
    const stored = await storedSnapshot(`Use [Template](${toNumericId(visit.id)}).`);
    expect(words(drawn(await shownSnapshot(stored, {})))).toEqual([`📝 ${NAME}`]);
  });

  it('shows the name in a background task\'s answer, whose numbers are its own', async () => {
    toNumericId('made-up-chat-email');
    const task = createIsolatedContext();
    const answer = processLLMResponseLLMtoTB(`Use [Template](${toNumericId(visit.id, task)}).`, task);
    expect(words(drawn(await renderMarkdown(answer)))).toEqual([`📝 ${NAME}`]);
  });

  it('says only "Template", without details, when there is none to name', async () => {
    const gone = createTemplate({ name: 'Old plan', deleted: true });
    store.user_templates.push(gone);
    const numbers = [987654, toNumericId(gone.id), toNumericId('made-up-chat-email')];
    for (const number of numbers) {
      const bubble = drawn(await renderMarkdown(`Use [Template](${number}) today.`));
      expect(bubble.textContent.trim()).toBe('Use 📝 Template today.');
      expect(linksOf(bubble).map((link) => link.hasAttribute('data-tm-tooltip'))).toEqual([false]);
    }
  });
});
