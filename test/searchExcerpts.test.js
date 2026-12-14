/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A search result page's excerpts: the page's sources read from the helper (`readSources`, in requests of a bounded
// number of ids, following the reply's `next`), and each excerpt recorded on the tool round with its own sources.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PrivacyToolRound } from '../agent/modules/privacyFilter/toolRound.js';
import { config } from './helpers/privacyFilter.js';

const h = vi.hoisted(() => ({ requests: [], answer: null }));
vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn() }));
vi.mock('../fts/ftsRequest.js', () => ({
  ftsRequest: vi.fn(async (cmd, fields) => {
    // A read that never ends fails the test instead of running on: past this many requests the helper answers nothing.
    if (h.requests.length >= 50) return { ok: true, results: [], next: null };
    h.requests.push({ cmd, ...fields });
    return h.answer(fields);
  }),
}));

const { pageSources, recordedExcerpt } = await import('../chat/modules/searchExcerpts.js');
const { CHAT_SETTINGS } = await import('../chat/modules/chatConfig.js');

const EMAIL_COLUMNS = ['msgId', 'subject', 'from_', 'to_', 'cc', 'bcc', 'body', 'attachmentNames'];
const emailRow = (msgId) => ({ msgId, subject: `subject ${msgId}`, from_: 'a@example.com', to_: 'b@example.com', cc: '', bcc: '', body: `body of ${msgId}`, attachmentNames: 7 });

// A helper that answers at most `perReply` ids a reply, as `readSources` does at its byte budget: `next` is the first id
// not answered, or null when every asked id was.
const helperAnswering = (perReply, row = emailRow) => (fields) => {
  const ids = fields.msgIds ?? fields.memIds;
  const results = ids.slice(0, perReply).map(row);
  return { ok: true, results, next: results.length < ids.length ? results.length : null };
};

beforeEach(() => {
  h.requests.length = 0;
  h.answer = null;
});

describe('pageSources', () => {
  it("reads every id of a page once, in requests of at most readSourcesMaxIds, following each reply's next", async () => {
    const unique = Array.from({ length: 230 }, (_, i) => `account1:/INBOX:m${i}@example.com`);
    h.answer = helperAnswering(40);
    const sources = await pageSources('email', [...unique, unique[3], '', unique[200]], 30000);
    expect(h.requests.every((r) => r.cmd === 'readSources' && r.maxUnits === 30000 && r.memIds === undefined)).toBe(true);
    expect(Math.max(...h.requests.map((r) => r.msgIds.length))).toBe(CHAT_SETTINGS.readSourcesMaxIds);
    // Each request starts at the first id not yet answered.
    expect(h.requests.map((r) => r.msgIds[0])).toEqual(unique.filter((_, i) => i % 40 === 0));
    expect([...sources.keys()]).toEqual(unique);
    // No request asks for an id twice, or for an empty one.
    for (const r of h.requests) expect(new Set(r.msgIds).size).toBe(r.msgIds.length);
    expect(new Set(h.requests.flatMap((r) => r.msgIds))).toEqual(new Set(unique));
    // The sources are the columns a snippet can come from, msgId first; a column that is not text is empty.
    expect(sources.get(unique[5])).toEqual([unique[5], `subject ${unique[5]}`, 'a@example.com', 'b@example.com', '', '', `body of ${unique[5]}`, '']);
    expect(EMAIL_COLUMNS).toHaveLength(sources.get(unique[5]).length);
  });

  it('reads memory turns by memId, their content the only source', async () => {
    h.answer = helperAnswering(100, (memId) => ({ memId, content: `turn ${memId}` }));
    const sources = await pageSources('memory', ['turn:1', 'turn:2'], 30000);
    expect(h.requests).toEqual([{ cmd: 'readSources', memIds: ['turn:1', 'turn:2'], maxUnits: 30000 }]);
    expect([...sources]).toEqual([['turn:1', ['turn turn:1']], ['turn:2', ['turn turn:2']]]);
  });

  it('ends the read when a reply answers every id it was asked', async () => {
    h.answer = helperAnswering(100);
    const sources = await pageSources('email', ['a', 'b', 'c'], 30000);
    expect(h.requests).toHaveLength(1);
    expect([...sources.keys()]).toEqual(['a', 'b', 'c']);
  });

  it('leaves out an id answered missing or too long', async () => {
    h.answer = () => ({ ok: true, results: [{ msgId: 'gone', missing: true }, { msgId: 'long', tooLong: true }, emailRow('kept')], next: null });
    const sources = await pageSources('email', ['gone', 'long', 'kept'], 30000);
    expect([...sources.keys()]).toEqual(['kept']);
  });

  it.each([
    ['throws', () => { throw new Error('helper gone'); }],
    ['answers an error', () => ({ error: 'Native helper disconnected' })],
    ['answers nothing', () => undefined],
    ['answers no results', () => ({ ok: true, results: [], next: 0 })],
  ])('reads nothing more of a page when a request %s', async (_name, failing) => {
    let replies = 0;
    h.answer = (fields) => (replies++ === 0 ? helperAnswering(2)(fields) : failing());
    const sources = await pageSources('email', ['m1', 'm2', 'm3', 'm4'], 30000);
    expect([...sources.keys()]).toEqual(['m1', 'm2']);
    expect(h.requests).toHaveLength(2);
  });

  it('asks nothing for a page with no ids', async () => {
    expect((await pageSources('email', [], 30000)).size).toBe(0);
    expect(h.requests).toEqual([]);
  });
});

describe('recordedExcerpt', () => {
  it("records an excerpt with its sources, the excerpt marks and the withheld note, and writes the round's handle", () => {
    const round = new PrivacyToolRound(config);
    const written = recordedExcerpt(round, 'the \u0001budget\u0002 plan', ['the budget plan']);
    expect(written).toBe(round.handle(0));
    expect(round.pieces.get(0)).toEqual({
      excerpt: 'the \u0001budget\u0002 plan',
      sources: ['the budget plan'],
      marks: { open: '\u0001', close: '\u0002', ellipsis: '…' },
      withheld: config.toolSources.notes.excerptWithheld,
    });
  });

  it('records an excerpt with no sources to be withheld, and writes nothing for an empty one', () => {
    const round = new PrivacyToolRound(config);
    expect(recordedExcerpt(round, 'a cut …', undefined)).toBe(round.handle(0));
    expect(round.pieces.get(0).sources).toEqual([]);
    expect(recordedExcerpt(round, '', ['text'])).toBe('');
    expect(round.registrationCount).toBe(1);
  });
});
