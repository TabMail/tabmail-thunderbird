/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The search tools' excerpts as the model reads them: the real email_search and memory_search tools run on a tool
// round's recorder against a stand-in helper, and the round is filtered as the chat loop filters it. An excerpt is
// sent only aligned with its source and filtered, and is otherwise replaced by the withheld note.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TEST_KEY } from "./helpers/privacyFilter.js";

const helper = vi.hoisted(() => ({ hits: [], turns: [], sources: new Map(), readSources: null, replies: [] }));

vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn(), resolveUniqueMessageKey: vi.fn(async id => id) }));
vi.mock('../fts/attachmentFlags.js', () => ({
  accountIdOfMsgId: vi.fn(() => 'account1'),
  getAttachmentRepairedAccounts: vi.fn(async () => new Set(['account1'])),
}));
// A list shows each item's subject and snippet, one per line.
vi.mock('../chat/modules/helpers.js', () => ({
  formatMailList: vi.fn(items => items.map(i => `${i.subject} | ${i.snippet}`).join('\n')),
  toIsoNoMs: vi.fn((d = new Date()) => d.toISOString().replace(/\.\d{3}Z$/, 'Z')),
}));

// The helper's byte budget for one sources reply (native-fts ADR-NF-028), under the 1 MiB native-messaging cap.
const REPLY_BUDGET = 768 * 1024;
const MIB = 1024 * 1024;
const bytes = text => new TextEncoder().encode(text).length;

/** The stand-in helper's `readSources`: each asked id's source in order, as many as fit the reply budget, `tooLong`
 * past `maxUnits` and `missing` for an id it does not hold; `next` is how many ids it answered. */
function readSources(fields) {
  const [idsKey, idKey] = fields.msgIds ? ['msgIds', 'msgId'] : ['memIds', 'memId'];
  const results = [];
  for (const id of fields[idsKey]) {
    const source = helper.sources.get(id);
    let result;
    if (source === undefined) result = { [idKey]: id, missing: true };
    else if (Object.values(source).some(text => text.length > fields.maxUnits)) result = { [idKey]: id, tooLong: true };
    else result = { [idKey]: id, ...source };
    if (results.length > 0 && bytes(JSON.stringify({ ok: true, results: [...results, result], next: results.length + 1 })) > REPLY_BUDGET) break;
    results.push(result);
  }
  const reply = { ok: true, results, next: results.length < fields[idsKey].length ? results.length : null };
  helper.replies.push(bytes(JSON.stringify(reply)));
  return reply;
}

vi.mock('../fts/ftsRequest.js', () => ({
  ftsRequest: vi.fn(async (cmd, fields) => {
    if (cmd === 'search') return helper.hits.map(hit => ({ ...hit }));
    if (cmd === 'memorySearch') return helper.turns.map(turn => ({ ...turn }));
    // A read that never ends fails the test instead of running on: past this many replies the helper answers nothing.
    if (cmd === 'readSources' && helper.replies.length >= 50) return { ok: true, results: [], next: null };
    if (cmd === 'readSources') return helper.readSources ? helper.readSources(fields) : null;
    return undefined;
  }),
}));

globalThis.browser = {
  storage: { local: { get: vi.fn(async keys => (keys && typeof keys === 'object' && !Array.isArray(keys) ? { ...keys } : {})), set: vi.fn(async () => {}) } },
  runtime: { sendMessage: vi.fn() },
};

const { PrivacyEngine, TEXT_READER } = await import('../agent/modules/privacyFilter/exchange.js');
const { PrivacyLoopScope, PrivacyToolLoop } = await import('../agent/modules/privacyLoop.js');
const { config } = await import('./helpers/privacyFilter.js');
const emailSearch = await import('../chat/tools/email_search.js');
const memorySearch = await import('../chat/tools/memory_search.js');

const NOTE = config.toolSources.notes.excerptWithheld;
const CODE = /\[CODE_[a-z0-9]+\]/;

/** `tool` run on a round of a fresh chain, and its output as the round's filter call sends it. */
async function sentOutput(tool, args) {
  const loop = new PrivacyToolLoop(TEXT_READER, PrivacyLoopScope.single(new PrivacyEngine(config, TEST_KEY)));
  loop.prepare({ messages: [{ role: 'user', content: 'Find it.' }] });
  const recorder = loop.recorder();
  const result = await tool.run(args, { privacyRound: { recorder } });
  return loop.round([JSON.stringify(result)], recorder)[0];
}

const hit = (n, snippet) => ({ uniqueId: `account1:/INBOX:m${n}@example.com`, subject: `Note ${n}`, author: 'a@example.com', dateMs: Date.now() - n * 1000, snippet });
const emailSource = (n, body) => ({ subject: `Note ${n}`, from_: 'a@example.com', to_: '', cc: '', bcc: '', body, attachmentNames: '' });

beforeEach(() => {
  helper.hits = [];
  helper.turns = [];
  helper.sources = new Map();
  helper.readSources = readSources;
  helper.replies = [];
  emailSearch.resetPaginationSessions();
  memorySearch.resetPaginationSessions();
});

describe('search excerpts at the wire', () => {
  it('replaces a value the marks split, and sends an excerpt with no value as its source has it', async () => {
    helper.hits = [
      hit(1, '\u2026verification code is \u0001482\u0002\u0001193\u0002. Thanks.'),
      // A snippet that starts or ends inside its column carries the helper's ellipsis there.
      hit(2, '\u2026the \u0001harbour\u0002 trip on Friday.'),
    ];
    helper.sources.set(hit(1).uniqueId, emailSource(1, 'Hello. Your verification code is 482193. Thanks.'));
    helper.sources.set(hit(2).uniqueId, emailSource(2, 'Plans for the harbour trip on Friday.'));
    const sent = await sentOutput(emailSearch, { query: 'code' });
    expect(sent).toMatch(new RegExp(`Note 1 \\| \u2026verification code is ${CODE.source}\\. Thanks\\.`));
    expect(sent).toContain('Note 2 | \u2026the harbour trip on Friday.');
    expect(sent).not.toMatch(/482|193|\u0001|\u0002/);
  });

  // The value is found from its cue in the source, so the part of it the excerpt holds is not sent; the words after it
  // are. With the cue inside the excerpt it is replaced (above).
  it("sends no value whose cue is in the source but outside the excerpt, and the words after it", async () => {
    helper.hits = [hit(1, '\u2026is \u0001482193\u0002. More text follows here\u2026')];
    helper.sources.set(hit(1).uniqueId, emailSource(1, 'Your verification code is 482193. More text follows here and ends.'));
    const sent = await sentOutput(emailSearch, { query: '482193' });
    expect(sent).toContain('Note 1 | \u2026. More text follows here\u2026');
    expect(sent).not.toMatch(/482|193|\u0001|\u0002/);
  });

  it('withholds an excerpt whose source changed or went away after the search, and sends the unchanged one', async () => {
    helper.hits = [hit(1, '\u2026the \u0001harbour\u0002 trip.'), hit(2, '\u2026the \u0001harbour\u0002 walk.'), hit(3, '\u2026the \u0001harbour\u0002 lunch.')];
    helper.sources.set(hit(1).uniqueId, emailSource(1, 'Plans for the harbour trip.'));
    helper.sources.set(hit(2).uniqueId, emailSource(2, 'Plans were changed since.'));
    const sent = await sentOutput(emailSearch, { query: 'harbour' });
    expect(sent).toContain('Note 1 | \u2026the harbour trip.');
    expect(sent).toContain(`Note 2 | ${NOTE}`);
    expect(sent).toContain(`Note 3 | ${NOTE}`);
    expect(sent).not.toMatch(/walk|lunch/);
  });

  it("withholds every excerpt of a helper that reads no sources, with the note, for both tools", async () => {
    helper.readSources = null;
    helper.hits = [hit(1, 'the [harbour] trip')];
    helper.turns = [{ memId: 'masked:1', dateMs: Date.now() - 1000, content: 'User: the harbour trip', snippet: 'the [harbour] trip' }];
    const email = await sentOutput(emailSearch, { query: 'harbour' });
    expect(email).toContain(`Note 1 | ${NOTE}`);
    expect(email).not.toContain('harbour');
    const memory = await sentOutput(memorySearch, { query: 'harbour' });
    expect(memory).toContain(NOTE);
    expect(memory).not.toContain('harbour');
  });

  it("aligns a memory turn's snippet with its turn and filters it", async () => {
    helper.turns = [{ memId: 'masked:1', dateMs: Date.now() - 1000, content: 'User: my code', snippet: '\u2026verification \u0001code\u0002 is 482193.' }];
    helper.sources.set('masked:1', { content: 'User: Your verification code is 482193.' });
    const sent = await sentOutput(memorySearch, { query: 'code' });
    expect(sent).toMatch(new RegExp(`\u2026verification code is ${CODE.source}\\.`));
    expect(sent).not.toContain('482193');
  });

  it('reads long CJK and escape-heavy sources across replies that each stay under 1 MiB, and aligns every excerpt', async () => {
    const maxUnits = config.toolSources.excerptSourceMaximumUnits;
    const cjk = n => `\u6e2f${String(n).padStart(2, '0')}${'\u5927\u962a\u65c5\u884c'.repeat((maxUnits - 3) / 4)}`.slice(0, maxUnits);
    // Every filler unit is one JSON escapes (a control character, a quote, a backslash, a newline): about 3.5 bytes a
    // unit on the wire. The source is exactly the most units read, ending in the excerpt's words.
    const tail = 'harbour end';
    const escaped = `${'\u0003"\\\n'.repeat(maxUnits / 4).slice(0, maxUnits - tail.length)}${tail}`;
    // One page (20 hits): 19 CJK sources of the most units read, and one escape-heavy source.
    for (let n = 0; n < 19; n++) {
      helper.hits.push(hit(n, `\u0001\u6e2f\u0002${String(n).padStart(2, '0')}\u5927\u962a\u2026`));
      helper.sources.set(hit(n).uniqueId, emailSource(n, cjk(n)));
    }
    helper.hits.push(hit(19, `\u2026\u0001harbour\u0002 end`));
    helper.sources.set(hit(19).uniqueId, emailSource(19, escaped));
    const sent = await sentOutput(emailSearch, { query: 'harbour' });
    expect(helper.replies.length).toBeGreaterThan(1);
    for (const size of helper.replies) expect(size).toBeLessThan(MIB);
    expect(escaped).toHaveLength(maxUnits);
    for (let n = 0; n < 19; n++) expect(sent).toContain(`Note ${n} | \u6e2f${String(n).padStart(2, '0')}\u5927\u962a\u2026`);
    expect(sent).toContain('Note 19 | \u2026harbour end');
    expect(sent).not.toContain(NOTE);
  });
});
