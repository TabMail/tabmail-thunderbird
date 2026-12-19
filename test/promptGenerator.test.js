/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// promptGenerator.test.js — Tests for agent/modules/promptGenerator.js

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { promptStoreHost } from './support/promptStoreHost.js';
import { plain } from './helpers/storedFields.js';
import { EncodedText } from '../agent/modules/privacyFilter/encoded.js';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock('../agent/modules/config.js', () => ({
  SETTINGS: {
    verboseLogging: false,
    debugLogging: false,
    debugMode: false,
    logTruncateLength: 100,
    getFullDiag: {},
    promptSemaphore: { leaseMs: 15000, acquireWaitMs: 20 },
  },
}));
vi.mock('../agent/modules/thinkBuffer.js', () => ({
  getAndClearThink: vi.fn(() => null),
}));
vi.mock('../agent/modules/quoteAndSignature.js', () => ({}));
vi.mock('../agent/modules/templateManager.js', () => ({
  ensureMigration: vi.fn(async () => {}),
  getTemplatesAsPrimedPrompt: vi.fn(async () => ''),
}));

// The texts are read through the real client side of the prompt store, against a stand-in for the
// background (R32): `texts` is what each field reads; the getters never touch storage themselves.
const host = promptStoreHost();
const texts = {};
const storageData = {};
globalThis.browser = {
  storage: {
    local: {
      get: vi.fn(async () => ({ ...storageData })),
      set: vi.fn(async (obj) => {
        Object.assign(storageData, obj);
      }),
    },
    onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
  },
  runtime: {
    getURL: vi.fn((p) => `moz-extension://fake/${p}`),
    sendMessage: vi.fn(async (message) => host.answer(message)),
  },
};

const {
  getUserCompositionPrompt,
  getUserActionPrompt,
  getUserKBPrompt,
} = await import('../agent/modules/promptGenerator.js');

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

beforeEach(() => {
  vi.clearAllMocks();
  host.clear();
  for (const key of Object.keys(texts)) delete texts[key];
  for (const key of Object.keys(storageData)) delete storageData[key];
  host.text = async (field) => texts[field] ?? '';
  host.values = async () => undefined;
});

const GETTERS = [
  ['composition', getUserCompositionPrompt, 'My custom prompt\n====END USER INSTRUCTIONS===='],
  ['action', getUserActionPrompt, 'Action prompt content'],
  ['kb', getUserKBPrompt, 'KB prompt content'],
];

describe.each(GETTERS)('the %s getter', (field, getter, text) => {
  it('returns the text the prompt store reads, in one hold it releases', async () => {
    texts[field] = text;
    expect(plain(await getter())).toContain(text.split('\n')[0]);
    expect(host.read).toHaveBeenCalledWith(expect.objectContaining({ field }));
    expect(host.release).toHaveBeenCalledTimes(1);
    expect(host.holder).toBe(null);
  });

  it('gives stored AI text (the knowledge base, the action rules) as an encoded text with the entries the store read', async () => {
    if (field === 'composition') return;
    const values = [{ kind: 'CODE', id: 'a1b2c3d4e5', value: '482193' }];
    texts[field] = '- Code [CODE_a1b2c3d4e5]';
    host.values = async (asked) => (asked === field ? values : undefined);
    const got = await getter();
    expect(got).toBeInstanceOf(EncodedText);
    expect(got.text).toBe('- Code [CODE_a1b2c3d4e5]');
    expect(got.values).toEqual(values);
    // Serialized (as a request is), it is the stored text: the value never reaches a JSON string.
    expect(JSON.stringify({ field: got })).not.toContain('482193');
  });

  it('gives an empty stored field as an encoded text that sends as an empty string, read or refused', async () => {
    if (field === 'composition') return;
    const empty = await getter();
    expect(empty).toBeInstanceOf(EncodedText);
    expect(empty.text).toBe('');
    expect(JSON.stringify({ field: empty })).toBe('{"field":""}');
    host.text = async () => { throw new Error('synthetic read failure'); };
    const refused = await getter();
    expect(refused).toBeInstanceOf(EncodedText);
    expect(JSON.stringify({ field: refused })).toBe('{"field":""}');
  });

  it('writes nothing: neither the store nor storage', async () => {
    texts[field] = text;
    await getter();
    expect(host.write).not.toHaveBeenCalled();
    expect(browser.storage.local.set).not.toHaveBeenCalled();
    expect(storageData).toEqual({});
  });
});
