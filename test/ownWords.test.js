/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// ownWords.test.js: which chat messages count as the user's own words for the next draft, and that the chat's send step
// hands them over with whom that draft starts from, as written in chat.js and emailCompose.js.

import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parse } from 'acorn';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tmContact } from './helpers/contactText.js';

const shared = vi.hoisted(() => ({ ctx: {} }));
vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn(), getUniqueMessageKey: async () => 'synthetic:key' }));
vi.mock('../agent/modules/composeTracker.js', () => ({ trackComposeWindow: vi.fn(), consumeSendInitiated: () => true }));
vi.mock('../agent/modules/idbStorage.js', () => ({ get: vi.fn(async () => ({})), set: vi.fn(async () => {}) }));
vi.mock('../agent/modules/senderFilter.js', () => ({}));
vi.mock('../chat/chat.js', () => ({}));
vi.mock('../chat/fsm/core.js', () => ({ executeAgentAction: vi.fn(async () => {}) }));
vi.mock('../chat/modules/chatConfig.js', () => ({ CHAT_SETTINGS: {} }));
vi.mock('../chat/modules/context.js', () => ({ ctx: shared.ctx }));
vi.mock('../chat/modules/converse.js', () => ({}));
vi.mock('../chat/modules/helpers.js', () => ({ initialiseEmailCompose: () => { shared.ctx.composeDraft = {}; } }));
vi.mock('../chat/modules/idTranslator.js', () => ({ toRealId: (id) => `contact-${id}` }));
vi.mock('../chatlink/modules/core.js', () => ({ isChatLinkMessage: () => false }));
vi.mock('../chatlink/modules/fsm.js', () => ({}));
vi.mock('../chatlink/modules/compose.js', () => ({}));

let ownWords;
let session;
let calls;
// Whom Thunderbird's own reply window holds when it opens.
const opened = { to: [{ name: 'Kim', email: 'kim@example.com' }], cc: [{ name: '', email: 'peer@example.net' }], bcc: [{ name: '', email: 'archive@example.org' }] };
beforeEach(async () => {
  vi.resetModules();
  session = {};
  calls = [];
  shared.ctx.awaitingPid = 0;
  const step = (name, result) => vi.fn(async (...args) => { calls.push(name); return typeof result === 'function' ? result(...args) : result; });
  globalThis.browser = {
    storage: { session: { get: async (key) => (key in session ? { [key]: session[key] } : {}), set: async (values) => { Object.assign(session, values); } } },
    tmContact: tmContact(),
    addressBooks: { contacts: { get: async (id) => {
      if (id !== 'contact-5') throw new Error('no such contact');
      return { id, vCard: 'BEGIN:VCARD\r\nVERSION:4.0\r\nFN:Dana Reed\r\nN:Reed;Dana;;;\r\nEMAIL:dana@example.org\r\nEMAIL:reed@example.org\r\nEND:VCARD\r\n' };
    } } },
    compose: { beginNew: step('open', { id: 7 }), beginReply: step('open', { id: 7 }), beginForward: step('open', { id: 7 }), setComposeDetails: step('recipients') },
    tmComposeRecipients: { read: step('read', async () => structuredClone(opened)) },
    runtime: { sendMessage: step('name') },
    // The user closes the window at once, so the send step returns.
    tabs: { onRemoved: { addListener: (listener) => { calls.push('watch'); setTimeout(() => listener(7), 0); }, removeListener() {} } },
  };
  ownWords = await import('../chat/modules/ownWords.js');
});
afterEach(() => { delete globalThis.browser; });

describe('the user\'s own words', () => {
  it('are the messages since the turn that opened the last draft: each draft of that turn has them', async () => {
    ownWords.userWrote('write to Ann');
    ownWords.userWrote('and copy Dana');
    expect(await ownWords.ownWordsForDraft()).toEqual(['write to Ann', 'and copy Dana']);
    expect(await ownWords.ownWordsForDraft()).toEqual(['write to Ann', 'and copy Dana']);
    ownWords.userWrote('now one to Kim');
    ownWords.userWrote('a short one');
    expect(await ownWords.ownWordsForDraft()).toEqual(['now one to Kim', 'a short one']);
  });

  it('go on with the answer to a card, which is part of the same request', async () => {
    ownWords.userWrote('write to Ann, delete her last email and write to Dana');
    await ownWords.ownWordsForDraft();
    shared.ctx.awaitingPid = 5;
    ownWords.userWrote('yes');
    ownWords.suggestionTaken();
    shared.ctx.awaitingPid = 0;
    expect(await ownWords.ownWordsForDraft()).toEqual(['write to Ann, delete her last email and write to Dana', 'yes']);
  });

  it('do not hold a suggestion taken with Tab, which starts over after a draft like any message', async () => {
    ownWords.userWrote('write to Ann');
    ownWords.suggestionTaken();
    expect(await ownWords.ownWordsForDraft()).toEqual(['write to Ann']);
    ownWords.suggestionTaken();
    expect(await ownWords.ownWordsForDraft()).toEqual([]);
  });

  it('hold a contact picked with @ as its addresses, and an email picked with @ as nobody', async () => {
    ownWords.userWrote('[Contact](2:5) about [Email](9)');
    expect(await ownWords.ownWordsForDraft()).toEqual(['[Contact](2:5) about [Email](9)\ndana@example.org\nreed@example.org']);
  });

  it('hold no address of a picked contact that the assistant saved, or that cannot be read', async () => {
    const { markSavedByAssistant } = await import('../agent/modules/userContacts.js');
    await markSavedByAssistant('contact-5');
    ownWords.userWrote('[Contact](2:5) and [Contact](2:6)');
    expect(await ownWords.ownWordsForDraft()).toEqual(['[Contact](2:5) and [Contact](2:6)']);
  });
});

/** A handler as chat.js assigns it to `chatDOMListeners.<name>`, with `globals` around it. */
function chatHandler(name, globals) {
  const source = readFileSync('chat/chat.js', 'utf8');
  let found;
  (function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'AssignmentExpression' && node.left.object?.name === 'chatDOMListeners' && node.left.property.name === name
      && node.right.type === 'ArrowFunctionExpression') found = source.slice(node.right.start, node.right.end);
    Object.values(node).forEach(visit);
  })(parse(source, { ecmaVersion: 'latest', sourceType: 'module' }));
  return runInNewContext(`(${found})`, globals);
}

describe('the chat window', () => {
  const press = async (handler, typed, event = {}) => {
    const calls = [];
    await chatHandler(handler, {
      window: {}, log() {}, chatMode: 'send', textarea: {}, ctx: { pendingSuggestion: 'copy records@example.net' },
      extractMarkdownFromContentEditable: () => typed, createNewUserBubble() {}, clearContentEditable() {}, adjustHeight() {},
      setChatMode() {}, updateSuggestionVisibility() {}, processUserInput: async (text) => { calls.push(['sent', text]); },
      userWrote: (text) => calls.push(['wrote', text]), suggestionTaken: () => calls.push(['took']),
    })({ preventDefault() {}, ...event });
    return calls;
  };

  it.each([['Enter', 'textareaKeydownHandler', { key: 'Enter' }], ['the send button', 'sendClickHandler', {}]])('counts the words before they are sent with %s', async (_, handler, event) => {
    expect(await press(handler, ' write to Ann ', event)).toEqual([['wrote', 'write to Ann'], ['sent', 'write to Ann']]);
  });

  it('takes a suggestion with Tab as a message that is not the user\'s writing', async () => {
    expect(await press('textareaKeydownHandler', '', { key: 'Tab' })).toEqual([['took'], ['sent', 'copy records@example.net']]);
  });
});

describe('the send step', () => {
  const people = { recipients: [{ name: 'Ann', email: 'ann@example.com' }], cc: [{ name: '', email: 'records@example.net' }], bcc: [] };
  const replyAll = { to: [{ name: 'Ann', email: 'ann@example.com' }], cc: [], bcc: [] };
  const send = async (draft) => {
    Object.assign(shared.ctx, { activePid: 7, fsmSessions: { 7: {} }, composeDraft: { subject: 'S', body: 'B', ...people, ...draft } });
    ownWords.userWrote('write to Ann');
    const { runStateSendEmail } = await import('../chat/fsm/emailCompose.js');
    await runStateSendEmail();
  };

  it.each([
    ['a new email starts from nobody', {}, null],
    ['a forward starts from nobody', { forwardOfId: 3 }, null],
    ['a reply starts in the fields the assistant fills from those it answers, in the others from the opened window\'s',
      { replyToId: 3, replyAll }, { ...replyAll, bcc: opened.bcc }],
    ['a reply to an email of the user\'s own starts from the To and Bcc Thunderbird fills in',
      { replyToId: 3, replyAll: { to: [], cc: [{ name: '', email: 'peer@example.net' }], bcc: [] }, recipients: [] },
      { to: opened.to, cc: [{ name: '', email: 'peer@example.net' }], bcc: opened.bcc }],
  ])('%s', async (_, draft, before) => {
    await send(draft);
    expect(browser.runtime.sendMessage.mock.calls).toEqual([[{ type: 'nameAddedRecipients', tabId: 7, before, words: ['write to Ann'] }]]);
    expect(calls.filter((call) => call !== 'watch').at(-1)).toBe('name');
    if (draft.replyToId) expect(calls.indexOf('read')).toBeLessThan(calls.indexOf('recipients'));
  });

  it('starts a reply from those it answers when its window cannot be read', async () => {
    browser.tmComposeRecipients.read.mockRejectedValue(new Error('synthetic failure'));
    await send({ replyToId: 3, replyAll });
    expect(browser.runtime.sendMessage.mock.calls[0][0].before).toEqual(replyAll);
    expect(calls).toContain('recipients');
  });

  it('watches for the closed window without waiting, and still ends when the recipients cannot be named', async () => {
    browser.runtime.sendMessage.mockImplementation(() => { calls.push('name'); return Promise.reject(new Error('synthetic failure')); });
    await send({});
    expect(calls).toEqual(['open', 'watch', 'name']);
    expect(shared.ctx.state).toBe('exec_success');
  });
});
