/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The logs of the message view, the compose window, the popup, the settings page and the sign-in window name ids,
// counts and states: never a subject, a sender, a draft, a file name, an address or a whole answer or preference.

import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { logCalls, topLevelArguments } from './helpers/logCalls.js';
import { tbMessages, withTbAddressFields } from './helpers/tbAddressParser.js';

vi.mock('../agent/modules/config.js', () => ({
  SETTINGS: {
    verboseLogging: false, debugLogging: false, debugMode: false, logTruncateLength: 100, getFullDiag: {},
    threadConversation: {
      source: 'folderThread', maxThreadMessages: 50, excludeCurrentMessage: true, includeBody: true,
      bodyMaxLength: null, previewLines: 2, previewLogSampleMax: 5, dedupeLogSampleMax: 5,
      excludeFutureMessages: true, futureDropLogSampleMax: 5,
    },
  },
}));
vi.mock('../agent/modules/thinkBuffer.js', () => ({ getAndClearThink: vi.fn(() => null) }));
vi.mock('../agent/modules/quoteAndSignature.js', () => ({}));
vi.mock('../agent/modules/actionCache.js', () => ({ getActionForWeId: vi.fn(async () => null) }));
vi.mock('../agent/modules/utils.js', async importOriginal => ({
  ...(await importOriginal()),
  safeGetFull: vi.fn(async () => ({ parts: [{ contentType: 'text/plain', body: 'Private body' }] })),
  getIdentityForMessage: vi.fn(async () => null),
  getUniqueMessageKey: vi.fn(async () => ''),
}));
vi.mock('../theme/modules/snippetCache.js', () => ({ getSnippetsBatch: vi.fn(async () => new Map()), setSnippet: vi.fn(async () => {}), getStats: () => ({}) }));

const { createCardSnippetProvider } = await import('../theme/modules/cardSnippetProvider.js');
const { fetchAndSendThreadConversation, handleThreadDownloadAttachment } = await import('../theme/modules/threadConversation.js');

const read = (file) => fs.readFileSync(path.resolve(import.meta.dirname, '..', file), 'utf8');

/** What every console method was given, as the console would show it. */
function recordConsole() {
  const lines = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug', 'table', 'groupCollapsed']) {
    vi.spyOn(console, method).mockImplementation((...args) => {
      lines.push(args.map((arg) => arg?.outerHTML ?? (typeof arg === 'object' && !(arg instanceof Error) ? JSON.stringify(arg) : String(arg))).join(' '));
    });
  }
  return lines;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('log calls, by source', () => {
  const FILES = [
    'theme/background.js', 'theme/modules/threadConversation.js', 'theme/modules/threadBubble.js',
    'theme/modules/messageBubble.js', 'theme/modules/cardSnippetProvider.js',
    'compose/background.js', 'compose/modules/api.js', 'compose/modules/caret.js', 'compose/modules/core.js',
    'compose/modules/edit.js', 'compose/modules/events.js', 'compose/modules/diff.js', 'compose/modules/inlineEditor.js', 'popup/popup.js', 'popup/auth/stay-in-window.js',
    'config/modules/planUsage.js', 'config/modules/integrations.js', 'config/modules/fts.js',
  ];
  const CALL = /(?:(?<![\w$.])(?:log|_plog|_perr)|console\.(?:log|warn|error|info|debug)|TabMail\.log\.(?:info|warn|error))\(/g;
  // A length, a key count, a yes or no and an element's kind say nothing of the text.
  const SAFE = /\([\w$.?]+ *\|\| *\)\.length|String\([\w$.?]+(?: *\|\| *)?\)\.length|[\w$.?[\]]+\.(?:length|tagName)\b|Object\.keys\([^()]*\)\.length|!![\w$.?]+/g;
  const PRIVATE = new RegExp(`(?<![\\w$])(?:${[
    'subject', '(?<!Array\\.)from', 'sender\\??\\.(?:name|email)', 'author', 'filename', 'fname', 'url', 'href', 'folderUri', 'hdrKey', 'cacheKey',
    'email', 'displayText', 'raw', 'rejectedText', 'fullSentence', 'text', 'sentences', 'innerHTML', 'correctedMessage', 'originalUserMessage', 'currentText', 'currentCleanedText', '(?<!resetLabel\\.)textContent', 'diff: *diff',
    'folder\\??\\.(?:name|path)', 'ab\\??\\.name', 'internalName', 'response\\??\\.err', 'result\\??\\.error', 'd\\[1\\]',
  ].join('|')})(?![\\w$])`);
  // Whole objects these files hold: an answer, preferences, a message, a page element.
  const WHOLE = /^(?:data|books|ab|addressBookPrefs|abInfo|props|message|composeDetails|button|a|e\.target|res|result|editor)$|fromEntries/;
  // Texts of our own, counts and dates; and the search index's own states, behind the settings page's debug buttons.
  const HARMLESS = [
    ['popup/popup.js', 'Opening consent page in default browser'], // a fixed address
    ['theme/background.js', 'Native theme apply result'],
    ['popup/popup.js', 'Update check error'], // Thunderbird's own updater
    ['popup/popup.js', 'Update check result'],
    ['config/modules/fts.js', 'FTS Debug Checkpoints'],
    ['config/modules/fts.js', 'FTS Maintenance Status'],
    ['config/modules/fts.js', 'FTS Maintenance Debug'],
    ['compose/modules/core.js', 'returned suggestion'], // the text's presence decides between its length and NULL
  ];
  const offending = (file, source) => logCalls(source, CALL)
    .filter(({ text }) => !HARMLESS.some(([where, words]) => where === file && text.includes(words)))
    .filter(({ code, text }) => PRIVATE.test(code.replace(SAFE, ' ')) || topLevelArguments(text).some((arg) => WHOLE.test(arg)))
    .map(({ line, code }) => `${file}:${line}: ${code.replace(/\s+/g, ' ').trim()}`);

  it.each(FILES)('%s names no private value', (file) => {
    const source = read(file);
    expect(logCalls(source, CALL).length).toBeGreaterThan(0);
    expect(offending(file, source)).toEqual([]);
  });

  it('catches each shape of a private value, and lets a length through (control)', () => {
    const caught = (line, file = 'x.js') => offending(file, `${line};`).length === 1;
    for (const line of [
      'console.log(`subject: "${primaryMessage?.subject}"`)', 'console.log(`url="${url}"`)', 'console.log(`f=${folder?.path}`)',
      'console.log("x", document.location.href)', 'console.log("x", data)', 'console.log("x", ab)', 'console.log("x", e.target)',
      'console.log("x", { url, target })', 'console.log(`${idx + 1} from ${msg.from}`)', 'console.log("x", Object.fromEntries(byUuid))', 'console.log("x", res)', 'console.log("x", editor)', 'console.log("x", { diff: diff })', 'console.log(node.textContent)', 'TabMail.log.info("core", `was: "${originalUserMessage.substring(0, 50)}" now: "${currentText.substring(0, 50)}"`)', 'console.log(`filename="${fname}"`)', 'console.log(`as ${displayText}`)',
      'TabMail.log.info("core", diffs.map(d => `${d[1].substring(0, 30)}`))', '_plog("x", { hdrKey, weId })',
      'console.log("HTML:", editor.innerHTML.substring(0, 200))', 'console.log(`err ${response.err}`, "error")',
    ]) expect(caught(line), line).toBe(true);
    for (const line of [
      'console.log(`Subject is ${composeDetails.subject.length} chars`)', 'console.log("x", editor.innerHTML.length)',
      'console.log("x", button.tagName)', 'console.log(`error of ${String(result.error || "").length} chars`)', 'console.log(`ok=${!!res?.ok}`)',
    ]) expect(caught(line), line).toBe(false);
  });

  it('prints only the length of a suggestion for the draft', () => {
    const [call] = logCalls(read('compose/modules/core.js'), CALL).filter(({ text }) => text.includes('returned suggestion'));
    expect(call.code.replace(/\s+/g, ' ')).toContain('correctedMessage.length');
    expect(call.text).not.toMatch(/substring|slice|\$\{correctedMessage\}/);
  });
});

describe('log lines, by running the code', () => {
  const PRIVATE_VALUES = ['Quarterly plan', 'Bob', 'bob@example.com', 'me@example.com', 'imap://', 'report.pdf', 'Private body'];
  const holding = (lines, values = PRIVATE_VALUES) => lines.filter((line) => values.some((value) => line.includes(value)));

  it('opening a thread logs ids and counts, with an earlier message, its copy in another folder and a later one', async () => {
    const lines = recordConsole();
    const messages = tbMessages();
    const shown = messages.add({ from: 'Bob <bob@example.com>' }).id;
    const folderUri = 'imap://me%40example.com@mail.example.com/INBOX';
    const hour = 60 * 60 * 1000;
    const listed = (headerMessageId, offset, from = 'Bob <bob@example.com>') => ({
      weId: messages.add({ from }).id, headerMessageId, date: Date.now() + offset, from, subject: 'Quarterly plan', folderUri,
    });
    const related = [listed('a@example.com', -hour), listed('a@example.com', -hour), listed('b@example.com', hour)];
    const unnamed = { ...listed('c@example.com', -2 * hour), weId: 999, from: 'Identity:email:me@example.com' };
    vi.stubGlobal('browser', withTbAddressFields({
      threadMessages: { getThreadParents: vi.fn(), getThreadMessages: vi.fn(async () => ({ success: true, messages: [...related, unnamed] })) },
      messages: { get: vi.fn(async (id) => ({ id, headerMessageId: 'now@example.com', date: new Date() })), listAttachments: vi.fn(async () => []) },
      accounts: { list: vi.fn(async () => []) },
      messageDisplay: { getDisplayedMessages: async () => ({ messages: [{ id: shown }] }) },
      tabs: { sendMessage: vi.fn(async () => {}) },
    }, messages));

    await fetchAndSendThreadConversation(7, shown);

    const logged = lines.join('\n');
    for (const line of ['Thread messages preview', 'Deduped related messages', 'droppedFuture=1', 'Identity author not resolved', 'Thread conversation sent to']) expect(logged).toContain(line);
    expect(logged).toContain(`"weId":${related[0].weId}`);
    expect(holding(lines)).toEqual([]);
  });

  it('filling in the message list snippets logs message ids and counts', async () => {
    const lines = recordConsole();
    let needed;
    vi.stubGlobal('browser', { tmMessageListCardView: { onSnippetsNeeded: { addListener: (listener) => { needed = listener; }, removeListener: () => {} } } });
    const hdrKey = 'imap://me%40example.com@mail.example.com/INBOX::7391';
    const provideSnippets = vi.fn(async () => ({ ok: true, applied: 1 }));
    const provider = createCardSnippetProvider({ getNeeds: vi.fn(async () => [{ hdrKey, msgId: 'a-message-id', weId: 41, subject: 'Quarterly plan' }]), provideSnippets });
    provider.start();
    needed({ count: 1 });
    await vi.waitFor(() => expect(provideSnippets).toHaveBeenCalled());
    await vi.waitFor(() => expect(lines.some((line) => line.includes('cachedProvided'))).toBe(true));
    provider.stop();

    expect(provideSnippets.mock.calls[0][0].items).toEqual([{ hdrKey, snippet: 'Private body' }]);
    const logged = lines.join('\n');
    for (const line of ['getNeedsReturned', 'missing uniqueKey', '"sample":[{"msgId":"a-message-id","weId":41']) expect(logged).toContain(line);
    expect(holding(lines)).toEqual([]);
  });

  it('showing a message with a quoted reply logs where the quote starts, and none of its text', async () => {
    const lines = recordConsole();
    const dom = new JSDOM('<!doctype html><body><p>My answer 7391</p><p>On Monday, Bob &lt;bob@example.com&gt; wrote:</p><blockquote><pre style="background: url(https://example.com/7391)">Quarterly plan</pre></blockquote></body>', { runScripts: 'outside-only', pretendToBeVisual: true });
    dom.window.console = console;
    for (const file of ['agent/modules/quoteAndSignature.js', 'theme/modules/messageBubbleConfig.js', 'theme/modules/messageBubbleStyles.js', 'theme/modules/messageBubble.js']) dom.window.eval(read(file));
    await vi.waitFor(() => expect(lines.join('\n')).toContain('Message bubble ready'));

    expect(lines.join('\n')).toContain('Quote boundary is in a text node of');
    expect(lines.join('\n')).toContain('"firstHasInlineStyle":true');
    expect(holding(lines, [...PRIVATE_VALUES, '7391', 'https://'])).toEqual([]);
    dom.window.close();
  });

  it('downloading an attachment saves it under its name and logs only its message and part', async () => {
    const lines = recordConsole();
    const download = vi.fn(async () => 5);
    vi.stubGlobal('browser', { messages: { getAttachmentFile: vi.fn(async () => new File(['x'], 'report.pdf')) }, downloads: { download } });
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} });

    expect(await handleThreadDownloadAttachment(3, '1.2', 'report.pdf')).toMatchObject({ ok: true });

    expect(download).toHaveBeenCalledWith(expect.objectContaining({ filename: 'report.pdf' }));
    expect(lines.join('\n')).toContain('messageId=3 partName="1.2"');
    expect(holding(lines)).toEqual([]);
  });

  it('the sign-in window logs that a link was clicked, and not which', async () => {
    const lines = recordConsole();
    const dom = new JSDOM('<a id="in" href="https://example.com/#in-7391">in</a><a id="out" data-external="true" href="https://example.com/#out-7391">out</a><button id="b" value="7391">b</button>', { runScripts: 'outside-only', url: 'https://example.com/' });
    dom.window.console = console;
    const sendMessage = vi.fn(async () => {});
    dom.window.browser = { runtime: { sendMessage } };
    dom.window.eval(read('popup/auth/stay-in-window.js'));
    for (const id of ['in', 'out', 'b']) dom.window.document.getElementById(id).dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(dom.window.location.hash).toBe('#in-7391');
    dom.window.open('https://example.com/#open-7391');

    expect(dom.window.location.hash).toBe('#open-7391');
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', { source: dom.window, data: { type: 'TABMAIL_RESIZE_REQUEST', width: 400, height: 600, note: '7391' } }));
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ command: 'auth-window-resize', width: 400, height: 600 }));
    const logged = lines.join('\n');
    for (const line of ['Received resize request: 400 600', 'Link clicked, external=false', 'Link clicked, external=true', 'Button clicked: BUTTON', 'window.open intercepted']) expect(logged).toContain(line);
    expect(holding(lines, ['7391', 'https://'])).toEqual([]);
    dom.window.close();
  });

  it('the compose window prints its diagnostic lines, which hold the draft, only at the debug level', () => {
    const lines = recordConsole();
    const dom = new JSDOM('<body contenteditable="true"></body>', { runScripts: 'outside-only' });
    dom.window.console = console;
    for (const file of ['libs/jsdiff.min.js', 'libs/diff-match-patch.js', 'modules/config.js', 'modules/logger.js', 'modules/sentences.js', 'modules/tokens.js', 'modules/dom.js', 'modules/diff.js', 'modules/caret.js']) dom.window.eval(read(`compose/${file}`));
    const { TabMail } = dom.window;
    TabMail.config.diffLogGrouping = true;
    const suggest = () => { TabMail.computeDiff('Quarterly plan is redy.', 'Quarterly plan is ready.'); TabMail.createArrow(3, 'down'); };

    suggest();
    expect(lines).toEqual([]);

    TabMail.config.LOG_LEVEL = TabMail.log.LEVELS.DEBUG;
    suggest();
    for (const line of ['origTokens sample:', 'newTokens sample:', 'Token diff blocks:', 'Token-level diffs:', 'Creating arrow', 'Arrow styles applied']) expect(lines.join('\n')).toContain(line);
    expect(holding(lines, ['redy']).length).toBeGreaterThan(0);
    dom.window.close();
  });
});
