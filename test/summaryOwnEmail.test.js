/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// summaryOwnEmail.test.js: what is made for one email never shows above another (#599). A tab keeps its id from one
// email to the next, so a summary, a notice or the loading text that is ready after the user moved on is not sent.
// The real summary.js, in a tab whose shown emails the test changes.

import { describe, expect, it } from 'vitest';
import { createRealm } from './support/deviceRealm.js';

const SUMMARY = 'agent/modules/summary.js';
const FIRST = { id: 1, folder: {} };
const SECOND = { id: 2, folder: {} };
const TAB = { id: 7 };

const held = () => {
  let open;
  const until = new Promise((resolve) => { open = resolve; });
  return { until, open };
};

/** summary.js with one tab. `shown` is what the tab shows, `summaries` the stored summaries by email id, `made` what
 * the AI answers, `token` the session's; `sent` is what reached the tab. */
function pane() {
  const p = {
    shown: [FIRST],
    sent: [],
    summaries: {},
    cached: async (id) => p.summaries[id] ?? null,
    made: async (id) => ({ id: `key-${id}`, blurb: `Summary ${id}`, todos: '' }),
    token: async () => 'token',
    deliver: async () => {},
  };
  const realm = createRealm({
    files: [SUMMARY, 'agent/modules/displayedMessage.js'],
    stubs: {
      'agent/modules/config.js': { SETTINGS: { summaryBanner: { bubbleReadyTimeoutMs: 0, sendRetryDelaysMs: [0, 0] } } },
      'agent/modules/utils.js': { log() {}, getUniqueMessageKey: async (m) => `key-${m.id}` },
      'agent/modules/supabaseAuth.js': { getAccessToken: () => p.token(), noTokenText: async (text) => text },
      'chat/modules/privacySettings.js': { getPrivacyOptOutAllAiEnabled: async () => false },
      'agent/modules/actionGenerator.js': { getAction: async () => null },
      'agent/modules/folderUtils.js': { isInboxFolder: () => true },
      'agent/modules/deviceSync.js': { isAutoEnabled: async () => false },
      'agent/modules/senderFilter.js': { isInternalSender: async () => false },
      'agent/modules/summaryDisplaySettings.js': { getShowAiSummariesEnabled: async () => true },
      'agent/modules/storedText.js': { decodedSummary: async (stored) => stored },
      'agent/modules/summaryGenerator.js': { getSummary: async (m, _force, cacheOnly) => (cacheOnly ? p.cached(m.id) : p.summaries[m.id] ?? p.made(m.id)) },
      'agent/modules/tagHelper.js': { runThreadAggregation: async () => {} },
      'agent/modules/messageProcessorQueue.js': { enqueueProcessMessage: async () => {} },
    },
    globals: {
      browser: {
        messageDisplay: { getDisplayedMessages: async (tab) => ({ messages: tab === TAB.id ? p.shown : [] }) },
        tabs: { sendMessage: async (tab, m) => { await p.deliver(m); p.sent.push(m.blurb ?? m.command); } },
      },
      setTimeout: (run) => setTimeout(run, 0), clearTimeout,
    },
  });
  /** The user selects these emails: the summary pipeline runs for what the tab shows. */
  p.select = (...messages) => {
    p.shown = messages;
    return realm.require(SUMMARY).retrySummary(TAB);
  };
  return p;
}

/** Waits until `check` passes. */
async function until(check) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(check()).toBe(true);
}

describe('what reaches the bubble above an email', () => {
  it('is its loading text, then its summary, while it stays shown', async () => {
    const p = pane();
    await p.select(FIRST);
    expect(p.sent).toEqual(['summaryProcessing', 'Summary 1']);
  });

  it('is not the summary of the email before it, however late that one is ready', async () => {
    const p = pane();
    const slow = held();
    p.summaries[2] = { id: 'key-2', blurb: 'Summary 2', todos: '' };
    p.made = async (id) => { await slow.until; return { id: `key-${id}`, blurb: `Summary ${id}`, todos: '' }; };
    const first = p.select(FIRST);
    await until(() => p.sent.includes('summaryProcessing'));
    await p.select(SECOND);
    slow.open();
    await first;
    expect(p.sent).toEqual(['summaryProcessing', 'Summary 2', 'Summary 2']);
  });

  it.each([
    ['its loading text', async () => null],
    ['its stored summary', async (id) => ({ id: `key-${id}`, blurb: `Summary ${id}`, todos: '' })],
    ['its loading text after a failed read', async () => { throw new Error('synthetic storage failure'); }],
  ])('is not what the email before it sends after its stored summary was looked for: %s', async (_name, read) => {
    const p = pane();
    const slow = held();
    let looking = false;
    p.cached = async (id) => {
      if (id === 2) return { id: 'key-2', blurb: 'Summary 2', todos: '' };
      looking = true;
      await slow.until;
      return read(id);
    };
    p.summaries[2] = { id: 'key-2', blurb: 'Summary 2', todos: '' };
    const first = p.select(FIRST);
    await until(() => looking);
    await p.select(SECOND);
    slow.open();
    await first;
    expect(new Set(p.sent)).toEqual(new Set(['Summary 2']));
  });

  it('is not the notice of the email before it', async () => {
    const p = pane();
    const slow = held();
    p.summaries[2] = { id: 'key-2', blurb: 'Summary 2', todos: '' };
    p.token = async () => { p.token = async () => 'token'; await slow.until; return null; };
    const first = p.select(FIRST);
    await until(() => p.sent.includes('summaryProcessing'));
    await p.select(SECOND);
    slow.open();
    await first;
    expect(p.sent).toEqual(['summaryProcessing', 'Summary 2', 'Summary 2']);
  });

  it('is nothing of that email once several others are selected', async () => {
    const p = pane();
    const slow = held();
    p.made = async (id) => { await slow.until; return { id: `key-${id}`, blurb: `Summary ${id}`, todos: '' }; };
    const first = p.select(FIRST);
    await until(() => p.sent.includes('summaryProcessing'));
    p.shown = [SECOND, { id: 3, folder: {} }];
    slow.open();
    await first;
    expect(p.sent).toEqual(['summaryProcessing']);
  });

  it('is still its summary when a reply to it arrives meanwhile, and Thunderbird lists the whole thread', async () => {
    const p = pane();
    const slow = held();
    p.made = async (id) => { await slow.until; return { id: `key-${id}`, blurb: `Summary ${id}`, todos: '' }; };
    const first = p.select(FIRST);
    await until(() => p.sent.includes('summaryProcessing'));
    p.shown = [SECOND, FIRST];
    slow.open();
    await first;
    expect(p.sent).toEqual(['summaryProcessing', 'Summary 1']);
  });

  it('is its own on the next try, when its scripts were not ready for the first', async () => {
    const p = pane();
    let tries = 0;
    p.deliver = async () => {
      tries += 1;
      if (tries % 2 === 1) throw new Error('Could not establish connection. Receiving end does not exist.');
    };
    await p.select(FIRST);
    expect(p.sent).toEqual(['summaryProcessing', 'Summary 1']);
    expect(tries).toBe(4);
  });

  it('is looked at again before each try', async () => {
    const p = pane();
    let tries = 0;
    p.deliver = async () => {
      tries += 1;
      p.shown = [SECOND];
      throw new Error('Could not establish connection. Receiving end does not exist.');
    };
    await p.select(FIRST);
    expect(tries).toBe(1);
    expect(p.sent).toEqual([]);
  });
});
