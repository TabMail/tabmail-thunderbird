/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// missingEntries.test.js — a bullet holding an id whose entry this device lacks, as one synced to an add-on
// version that kept no entries is. An AI writer neither sends, rewords nor deletes it; a user's edit and a chat
// tool still read it. Which ids count is read from the bundled filter config; when that can't be read, the
// device reads and writes as before and says so in its log.

import { describe, expect, it } from 'vitest';
import { lacksEntry } from '../agent/modules/bullets.js';
import { BulletDevice, BulletRelay, DeviceStore, storeStates } from './support/bulletDevices.js';
import { kbAnswer, plain, storedTextStub, textAnswer } from './helpers/storedFields.js';

const PEER = 'aaaaaaaa00000001';
const CODE = { kind: 'CODE', id: 'a1b2c3d4e5', value: '482193' };
/** The bullets of each field: one lacking its entry, one holding it, one with no id. */
const LACKING = 'Synthetic note with [CODE_c3d4e5f6g7].';
const HOLDING = 'Synthetic note with [CODE_a1b2c3d4e5].';
const ORDINARY = 'Synthetic ordinary note.';
const REWRITTEN = 'Synthetic rewritten note.';
const SECTION = { kb: '', action: 'archive' };

const CHAT_TURNS = [1, 2, 3].flatMap((i) => [{ _id: `u${i}`, role: 'user', content: `Question ${i}` }, { _id: `a${i}`, role: 'assistant', content: `Answer ${i}` }]);

const knowledge = (device) => device.realm.require('agent/modules/knowledgebase.js');
const rules = (device) => device.realm.require('agent/modules/autoUpdateUserPrompt.js');
const WRITERS = [
  { kind: 'Compress', field: 'kb', run: (device) => knowledge(device).kbCompress() },
  { kind: 'the periodic refine', field: 'kb', run: (device) => knowledge(device).periodicKbUpdate(CHAT_TURNS, {}) },
  { kind: 'an action-rule update', field: 'action', run: (device) => rules(device).autoUpdateUserPromptOnTag(1, 'archive') },
  { kind: 'Compact', field: 'action', run: (device) => rules(device).compactActionRulesNow() },
];

const FILTER_CONFIG = 'privacy-filter-config.json';

/** A device whose stored `field` holds the three bullets. `sent` collects each text its model is given; the model
 * replaces every one of the three bullets it is shown by one rewritten bullet. */
async function device(field, { config } = {}) {
  const section = SECTION[field];
  const store = new DeviceStore();
  storeStates(store, { [field]: { bullets: [[section, LACKING, PEER, 1], [section, HOLDING, PEER, 2], [section, ORDINARY, PEER, 3]], seen: { [PEER]: 3 } } });
  store.values[`bullet_state:${field}`].values = [[PEER, 2, [CODE]]];
  const sent = [];
  const sendChat = async ([request]) => {
    const text = plain(field === 'kb' ? request.current_user_kb_md : request.current_user_action_md);
    sent.push(text);
    if (field === 'kb') return kbAnswer(`- ${REWRITTEN}`);
    const removed = [LACKING, HOLDING, ORDINARY].filter((rule) => text.includes(rule)).map((rule) => `DEL\narchive\n${rule}`);
    return textAnswer(JSON.stringify({ patch: [...removed, `ADD\narchive\n${REWRITTEN}`].join('\n') }));
  };
  const a = await new BulletDevice('A', store, new BulletRelay(), {
    files: ['agent/modules/knowledgebase.js', 'agent/modules/autoUpdateUserPrompt.js', 'agent/modules/patchApplier.js'],
    ...(config && { fetch: (url, init, bundled) => (String(url).endsWith(FILTER_CONFIG) ? config() : bundled(url, init)) }),
    stubs: {
      'agent/modules/llm.js': { sendChat, processJSONResponse: JSON.parse },
      'chat/modules/helpers.js': { formatTimestampForAgent: () => 'now', renderToPlainText: async (text) => text },
      'chat/modules/persistentChatStore.js': { getTurnsAfterCursor: (turns) => turns, sendableTurn: () => true, advanceCursor() {}, saveMeta() {}, indexTurnToFTS: async () => {} },
      'agent/modules/actionCache.js': { origKey: (key) => `original:${key}`, userPromptKey: (key) => `original-prompt:${key}` },
      'agent/modules/idbStorage.js': { get: async (key) => ({ [key]: key.startsWith('summary:') ? { subject: 'Subject', blurb: 'Blurb' } : key.startsWith('original:') ? 'reply' : '' }) },
      'agent/modules/kbReminderGenerator.js': { generateKBReminders: async () => {} },
      'agent/modules/storedText.js': storedTextStub(),
    },
  });
  const stubs = a.stubs.bind(a);
  a.stubs = () => {
    const given = stubs();
    return { ...given, 'agent/modules/utils.js': { ...given['agent/modules/utils.js'], normalizeUnicode: (text) => text, saveChatLog() {}, getUniqueMessageKey: async () => 'synthetic-key', getRealSubject: async () => 'Subject' } };
  };
  await a.start();
  a.realm.context.browser.messages = { get: async () => ({ author: 'sender@example.com' }) };
  a.realm.context.browser.runtime.sendMessage = async () => {};
  return { a, sent };
}

const bullets = async (a, field) => (await a.state(field)).bullets;
const patternsLog = (a) => a.logs.filter(({ message }) => message.includes('id patterns could not be read'));

describe('an AI writer and a bullet lacking its entry', () => {
  it.each(WRITERS)('$kind is not shown it, and leaves it as it is', async ({ field, run }) => {
    const { a, sent } = await device(field);
    await run(a);

    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toContain(LACKING);
    expect(sent[0]).toContain(HOLDING);
    expect(sent[0]).toContain(ORDINARY);
    const after = await bullets(a, field);
    expect(after.find((bullet) => bullet.text === LACKING)).toEqual({ section: SECTION[field], text: LACKING, name: PEER, n: 1 });
    // The write went through: the bullets it was shown are replaced.
    expect(after.map((bullet) => bullet.text)).toEqual([LACKING, REWRITTEN]);
  });
});

describe('every other reader of such a bullet', () => {
  it('a screen, a chat tool and the text shown still have it, and a user can delete it', async () => {
    const { a } = await device('kb');
    const texts = (read) => read.captured.map(([, text]) => text);
    const view = await a.prompts.readView('kb');
    expect(view.content).toContain(LACKING);
    expect(texts(view)).toEqual([LACKING, HOLDING, ORDINARY]);
    expect(await a.prompts.readText('kb')).toContain(LACKING);
    let shown = null;
    await a.prompts.editText('kb', 'synthetic tool', (text) => { shown = text; return { done: true }; });
    expect(shown).toContain(LACKING);

    await a.delete('kb', '', LACKING);
    expect((await bullets(a, 'kb')).map((bullet) => bullet.text)).toEqual([HOLDING, ORDINARY]);
  });
});

describe('the bundled filter config', () => {
  it.each([
    ['fails to load', async () => { throw new Error('synthetic read failure'); }],
    ['is missing', async () => ({ ok: false, status: 404 })],
    ['is not a filter config', async () => ({ ok: true, status: 200, text: async () => '{}' })],
  ])('when it %s, the log says so once and an AI writer reads every bullet as before', async (_, config) => {
    const { a, sent } = await device('kb', { config });
    expect(patternsLog(a)).toHaveLength(1);
    expect(patternsLog(a)[0].level).toBe('error');

    await knowledge(a).kbCompress();
    expect(sent[0]).toContain(LACKING);
    expect((await bullets(a, 'kb')).map((bullet) => bullet.text)).toEqual([REWRITTEN]);
  });

  it('when it loads, nothing is logged', async () => {
    const { a } = await device('kb');
    expect(patternsLog(a)).toEqual([]);
  });
});

describe('which bullets lack an entry', () => {
  const patterns = async () => {
    const { decodeConfig } = await import('../agent/modules/privacyFilter/config.js');
    const { PrivacyPlaceholderPatterns } = await import('../agent/modules/privacyFilter/placeholder.js');
    const { readFileSync } = await import('node:fs');
    return new PrivacyPlaceholderPatterns(decodeConfig(readFileSync(new URL(`../agent/modules/privacyFilter/${FILTER_CONFIG}`, import.meta.url), 'utf8')).config);
  };

  it.each([
    ['an id and no entry', 'Note [CODE_a1b2c3d4e5].', undefined, true],
    ['an id and its entry', 'Note [CODE_a1b2c3d4e5].', [CODE], false],
    ['an id in capitals and its entry', 'Note [CODE_A1B2C3D4E5].', [CODE], false],
    ['an id and its entry in capitals', 'Note [CODE_a1b2c3d4e5].', [{ ...CODE, id: 'A1B2C3D4E5' }], false],
    ['one of two ids without its entry', 'Note [CODE_a1b2c3d4e5] and [CODE_c3d4e5f6g7].', [CODE], true],
    ['the entry of another kind only', 'Note [PHONE_a1b2c3d4e5].', [CODE], true],
    ['a link id with its site and no entry', 'See [LINK_a1b2c3d4e5 example.com].', undefined, true],
    ['a link id with its site and its entry', 'See [LINK_a1b2c3d4e5 example.com].', [{ ...CODE, kind: 'LINK' }], false],
    ['no id', 'Note 482193.', undefined, false],
    ['a word of no configured kind', 'Note [TODO_a1b2c3d4e5].', undefined, false],
    ['a letter no id has', 'Note [CODE_a1b2c3d4el].', undefined, false],
    ['a run of another length', 'Note [CODE_a1b2c3d4e].', undefined, false],
  ])('%s: %s', async (_, text, values, lacks) => {
    expect(lacksEntry({ section: '', text, name: PEER, n: 1, ...(values && { values }) }, await patterns())).toBe(lacks);
  });
});
