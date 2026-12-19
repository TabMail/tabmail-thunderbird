/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A sign-out never waits (DS-DEVICE), a section reset commits against the labels it showed (DS-DISPLAYED),
// and a refine whose model answers after a sign-out is saved like any device data (DS-DEVICE). These run the
// real Device Sync, prompt store and engine modules on simulated devices, pausing an apply at a read inside
// its hold, or a reset at its defaults fetch, while something else happens.

import { describe, expect, it, vi } from 'vitest';
import { BulletDevice, BulletRelay, DeviceStore, PRIVACY_FILES, PROMPT_KEYS } from './support/bulletDevices.js';
import { createRealm } from './support/deviceRealm.js';
import { kbAnswer, plain } from './helpers/storedFields.js';

/** Bounds every relay flush: a test that would loop fails instead. */
const MAX_DELIVERIES = 100;

function gate() {
  let open;
  const promise = new Promise((resolve) => { open = resolve; });
  return { promise, open };
}

async function flush(relay) {
  for (let i = 0; i < MAX_DELIVERIES; ++i) if (!(await relay.deliverOldest())) return;
  throw new Error('relay flush exceeded its bound');
}

async function connected(options = {}) {
  const relay = new BulletRelay();
  const a = await new BulletDevice('A', new DeviceStore(), relay, options).start();
  const b = await new BulletDevice('B', new DeviceStore(), relay, options).start();
  await a.connect();
  await b.connect();
  await flush(relay);
  return { a, b, relay };
}

/** The real supabaseAuth on device `d`, as its background page runs it (the one place the session is stored). */
function authOn(d) {
  const auth = createRealm({
    files: ['agent/modules/supabaseAuth.js', 'agent/modules/ownServerFetch.js'],
    stubs: {
      'agent/modules/config.js': { SETTINGS: {}, getBackendUrl: async () => 'https://backend.example.com' },
      'agent/modules/utils.js': { log() {} },
      'agent/modules/deviceSync.js': d.sync,
      'agent/modules/promptStore.js': d.prompts,
    },
    globals: { browser: { storage: d.store.api() }, atob: globalThis.atob, setTimeout, clearTimeout },
  }).require('agent/modules/supabaseAuth.js');
  auth.initSessionHost();
  return auth;
}

/** Pauses `d`'s first read of the prompt history: a merge reads it in its hold, just before it commits. */
function pauseAtHistoryRead(d) {
  const stop = gate();
  const state = { paused: false, open: stop.open };
  d.store.beforeGet = async (keys) => {
    if (keys === 'prompt_history' && !state.paused) {
      state.paused = true;
      await stop.promise;
    }
  };
  return state;
}

describe('a received message and a sign-out (DS-RECEIVE, DS-DEVICE)', () => {
  it('a snapshot whose merge pauses inside its hold is saved', async () => {
    const { a, b, relay } = await connected();
    await b.add('kb', '', 'Peer note on a live connection');
    const part = relay.pending.find((e) => e.to === 'A' && e.snapshot.field === 'kb');
    const pause = pauseAtHistoryRead(a);
    const delivery = relay.deliver(part.snapshot.id, 'A', part.part);
    await vi.waitFor(() => expect(pause.paused).toBe(true));
    pause.open();
    await delivery;
    expect(a.store.values[PROMPT_KEYS.kb]).toContain('Peer note on a live connection');
  });

  it('a sign-out never waits for a merge paused in its hold, and keeps the stored texts (DS-DEVICE)', async () => {
    const { a, b, relay } = await connected();
    await a.add('kb', '', 'Own note');
    await flush(relay);
    await b.add('kb', '', 'Peer note');
    const part = relay.pending.find((e) => e.to === 'A' && e.snapshot.field === 'kb');
    expect(part).toBeDefined();
    const pause = pauseAtHistoryRead(a);
    const delivery = relay.deliver(part.snapshot.id, 'A', part.part);
    let signedOut;
    try {
      await vi.waitFor(() => expect(pause.paused).toBe(true));
      // Awaited before the merge may go on: a sign-out that waited for it would never return.
      signedOut = await authOn(a).signOut();
    } finally {
      pause.open();
    }
    await delivery;
    expect(signedOut).toBe(true);
    expect(a.store.values.supabaseSession).toBeUndefined();
    expect(a.store.values[PROMPT_KEYS.kb]).toContain('Own note');
  });
});

describe('a section reset and a newer action (DS-DISPLAYED, DS-SEMAPHORE request order)', () => {
  /** The prompts page's storage module on a fresh device holding `line` in the section `key` of `field`, the
   * page's view read, and the section's Reset started on it with its defaults fetch paused until `open()`. */
  async function pausedSectionReset(field = 'composition', key = 'general', line = 'Line the reset replaces') {
    const a = await new BulletDevice('A', new DeviceStore(), new BulletRelay()).start();
    await a.editSection(field, key, () => [line]);
    const page = a.page(['prompts/modules/storage.js', 'prompts/modules/markdown.js']);
    const storage = page.require('prompts/modules/storage.js');
    const view = await page.require('agent/modules/promptStore.js').readView(field);
    expect(view.content).toContain(line);
    const fetchDefaults = page.context.fetch;
    const stop = gate();
    const state = { paused: false };
    page.context.fetch = async (url) => {
      const response = await fetchDefaults(url);
      state.paused = true;
      await stop.promise;
      return response;
    };
    const resetting = storage.resetSection(field, view, { key, copy: 0 })
      .then((value) => ({ value }), (error) => ({ error: String(error) }));
    await vi.waitFor(() => expect(state.paused).toBe(true));
    return { a, resetting, open: stop.open };
  }

  it('a whole-field reset and a newer line asked for while a section reset reads its defaults land after it: the newer line is kept', async () => {
    const { a, resetting, open } = await pausedSectionReset();
    let later;
    try {
      let done = false;
      later = (async () => {
        await a.reset('composition');
        await a.add('composition', 'general', 'Newer user action');
      })().finally(() => { done = true; });
      // Asked for: in line behind the Reset, or done if nothing held the store.
      await vi.waitFor(() => expect(done || a.prompts.waiting.length === 1).toBe(true));
    } finally {
      open();
    }
    // The Reset asked first, so it saves first; the later reset and line follow it.
    expect(await resetting).toEqual({ value: 'saved' });
    await later;
    expect(a.store.values[PROMPT_KEYS.composition]).toContain('Newer user action');
    expect(a.store.values[PROMPT_KEYS.composition]).not.toContain('Line the reset replaces');
  });

  it.each([
    ['composition', 'general', 'General writing style'],
    ['action', 'delete', 'Emails to be marked as `delete`'],
  ])('a %s section reset reading its defaults never adds them back after a later history restore that empties the section', async (field, key, header) => {
    // The section holds only the user's own rule, none of its defaults: the Reset would add them.
    const { a, resetting, open } = await pausedSectionReset(field, key, 'Custom rule');
    let restoring;
    try {
      let restored = false;
      restoring = a.sync.restoreFromHistory({ [field]: `# ${header} (DO NOT EDIT/DELETE THIS SECTION HEADER)\n`, templatesJSON: '[]' }).finally(() => { restored = true; });
      // Asked for: in line behind the Reset, or done if nothing held the store.
      await vi.waitFor(() => expect(restored || a.prompts.waiting.length === 1).toBe(true));
    } finally {
      open();
    }
    expect(await resetting).toEqual({ value: 'saved' });
    await restoring;
    // The restore was asked for last, so the section ends as it left it: empty.
    expect((await a.state(field)).bullets.filter((bullet) => bullet.section === key)).toEqual([]);
  });

  it('a section reset with nothing else happening while it fetches is saved', async () => {
    const { a, resetting, open } = await pausedSectionReset();
    open();
    expect(await resetting).toEqual({ value: 'saved' });
    expect(a.store.values[PROMPT_KEYS.composition]).not.toContain('Line the reset replaces');
  });
});

describe('Sync Now on a connected pair (DS-NO-REQUEST)', () => {
  it('sends the three bullet fields: a note whose send was lost reaches the peer', async () => {
    const relay = new BulletRelay();
    const a = await new BulletDevice('A', new DeviceStore(), relay).start();
    const b = await new BulletDevice('B', new DeviceStore(), relay).start();
    try {
      await a.connect();
      await b.connect();
      await flush(relay);
      await a.add('kb', '', 'Own note');
      for (const snapshot of relay.snapshots.values()) relay.drop(snapshot.id);
      expect(await b.prompts.readText('kb')).not.toContain('Own note');
      const before = Object.fromEntries(['kb', 'composition', 'action'].map((field) => [field, relay.sent('A', field)]));

      await a.sync.syncNow();
      await flush(relay);

      expect(Object.fromEntries(['kb', 'composition', 'action'].map((field) => [field, relay.sent('A', field) - before[field]]))).toEqual({ kb: 1, composition: 1, action: 1 });
      expect(await b.prompts.readText('kb')).toContain('Own note');
    } finally {
      await a.sync.cleanupDeviceSync();
      await b.sync.cleanupDeviceSync();
    }
  });
});

describe('a refine whose model answers after a sign-out (DS-DEVICE)', () => {
  /** knowledgebase.js on device `a`, reaching the prompt store as a page does (each message copied), with
   * `whileAsking()` run while its model call is in flight. Counts the sessions indexed and remembered. */
  function refineOn(a, whileAsking) {
    const counts = { indexed: 0, remembered: 0 };
    const realm = createRealm({
      files: [...PRIVACY_FILES, 'agent/modules/knowledgebase.js', 'agent/modules/gregorianDate.js', 'agent/modules/promptStore.js', 'agent/modules/bulletSync.js', 'agent/modules/bullets.js'],
      stubs: {
        'agent/modules/utils.js': { log() {}, saveChatLog() {}, normalizeUnicode: (t) => t },
        'agent/modules/config.js': { SETTINGS: { promptSemaphore: { acquireWaitMs: 20 }, events: {} } },
        'agent/modules/llm.js': { sendChat: async () => { await whileAsking(); return kbAnswer('- Refined note'); } },
        'agent/modules/storedText.js': { encodedText: (text, values) => ({ text: typeof text === 'string' ? text : '', values: values ?? [] }) },
        'agent/modules/chatHistoryQueue.js': {
          addChatToQueue: async () => 'session-one',
          getUnrememberedSessions: async () => [{ id: 'session-one', timestamp: Date.now(), messages: [{ role: 'user', content: 'Synthetic question' }] }],
          markSessionsAsRemembered: async () => { counts.remembered++; },
        },
        'chat/modules/helpers.js': { formatTimestampForAgent: () => 'now', renderToPlainText: async (text) => text },
        'fts/memoryIndexer.js': { indexChatSession: async () => { counts.indexed++; } },
      },
      globals: {
        browser: { storage: a.store.api(), runtime: { sendMessage: async (message) => {
          return structuredClone(await a.prompts.handlePromptStoreMessage(structuredClone(message)));
        } } },
        crypto: globalThis.crypto, TextEncoder, setTimeout, clearTimeout,
      },
    });
    return { counts, kbUpdate: realm.require('agent/modules/knowledgebase.js').kbUpdate };
  }

  it('a refine whose model answers after a sign-out is saved, indexed and marked: the sign-out drops nothing pending', async () => {
    const a = await new BulletDevice('A', new DeviceStore(), new BulletRelay()).start();
    await a.add('kb', '', 'Stored note');
    const { counts, kbUpdate } = refineOn(a, async () => {
      expect(await authOn(a).signOut()).toBe(true);
    });
    await kbUpdate([{ role: 'user', content: 'Synthetic question' }]);
    expect(a.store.values.supabaseSession).toBeUndefined();
    expect(a.store.values[PROMPT_KEYS.kb]).toContain('Refined note');
    expect(counts).toMatchObject({ indexed: 1, remembered: 1 });
  });

  it('the same refine with nothing in between is saved, indexed and marked', async () => {
    const a = await new BulletDevice('A', new DeviceStore(), new BulletRelay()).start();
    await a.add('kb', '', 'Stored note');
    const { counts, kbUpdate } = refineOn(a, async () => {});
    await kbUpdate([{ role: 'user', content: 'Synthetic question' }]);
    expect(a.store.values[PROMPT_KEYS.kb]).toContain('Refined note');
    expect(counts).toMatchObject({ indexed: 1, remembered: 1 });
  });
});
