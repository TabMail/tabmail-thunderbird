/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The event log records each event as it came (a message's subject and sender among it) for race debugging, so it
// runs only with debug mode on, which the user turns on in the debug settings. With it off, nothing is printed or kept.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../agent/modules/config.js', () => ({
  SETTINGS: { eventLogger: { enabled: true, persistDebounceMs: 0 } },
}));

let storageData;
let printed;
let spies;

beforeEach(() => {
  vi.resetModules();
  storageData = {};
  globalThis.browser = {
    storage: {
      local: {
        get: vi.fn(async (key) => {
          if (typeof key === 'string') return { [key]: storageData[key] ?? null };
          return Object.fromEntries(Object.entries(key).map(([k, def]) => [k, storageData[k] !== undefined ? storageData[k] : def]));
        }),
        set: vi.fn(async (values) => { Object.assign(storageData, values); }),
        remove: vi.fn(async (key) => { delete storageData[key]; }),
      },
      onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
    },
  };
  printed = [];
  spies = ['log', 'warn', 'error', 'info', 'debug'].map((level) =>
    vi.spyOn(console, level).mockImplementation((...args) => { printed.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ')); }));
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  delete globalThis.browser;
});

const folder = { id: 'f1', accountId: 'a1', path: '/INBOX', name: 'Inbox' };
const message = { id: 7, headerMessageId: 'm7@example.test', subject: 'quillfeather subject', author: 'Quill <quill@example.com>', folder };

/** Starts a fresh event logger with debug mode as given, and sends it one event of each kind. */
async function logEachKind(debugMode) {
  storageData.debugModeDevProject = debugMode;
  const mod = await import('../agent/modules/eventLogger.js');
  await mod.initEventLogger();
  mod.logMessageEvent('added', 'test', { folderPath: '/INBOX', headerMessageId: message.headerMessageId, subject: message.subject, author: message.author });
  mod.logMessageEventBatch('added', 'test', folder, [message]);
  mod.logMoveEvent('moved', 'test', folder, [message], { ...folder, path: '/Archive' });
  mod.logFtsOperation('index', 'ok', { subject: message.subject, headerMessageId: message.headerMessageId });
  mod.logFtsBatchOperation('index', 'ok', { count: 1, subject: message.subject });
  await new Promise((resolve) => setTimeout(resolve, 10));
  return mod;
}

describe('the event log with debug mode', () => {
  it('off: prints and keeps nothing of an event', async () => {
    const mod = await logEachKind(false);
    expect(printed.filter((line) => /quill/i.test(line))).toEqual([]);
    expect(Object.keys(storageData).filter((key) => key !== 'debugModeDevProject')).toEqual([]);
    expect(await mod.getEventLog()).toEqual([]);
    await mod.cleanupEventLogger();
  });

  it('on: records the events (control)', async () => {
    const mod = await logEachKind(true);
    expect((await mod.getEventLog()).length).toBeGreaterThan(0);
    expect(printed.some((line) => line.includes('quillfeather'))).toBe(true);
    await mod.cleanupEventLogger();
  });
});

describe('turning debug mode off', () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
  const turnOff = () => {
    const [listener] = browser.storage.onChanged.addListener.mock.calls.at(-1);
    storageData.debugModeDevProject = false;
    listener({ debugModeDevProject: { oldValue: true, newValue: false } }, 'local');
  };

  it('clears the events kept while it was on', async () => {
    const mod = await logEachKind(true);
    // Non-vacuous: the events were kept before the switch.
    expect(storageData.debug_event_log?.length).toBeGreaterThan(0);
    turnOff();
    await settle();
    expect(storageData).not.toHaveProperty('debug_event_log');
    expect(await mod.getEventLog()).toEqual([]);
    await mod.cleanupEventLogger();
  });

  it('keeps nothing that a write already under way would have saved', async () => {
    // A log kept earlier in the session, which the write reads and would save back with the new event.
    storageData.debug_event_log = [{ ts: Date.now(), eventType: 'added', subject: message.subject }];
    storageData.debugModeDevProject = true;
    const mod = await import('../agent/modules/eventLogger.js');
    await mod.initEventLogger();
    // The write starts at once (no debounce) and reads the stored log first; debug mode goes off during that read.
    mod.logMessageEvent('added', 'test', { headerMessageId: message.headerMessageId, subject: message.subject });
    turnOff();
    await settle();
    expect(storageData).not.toHaveProperty('debug_event_log');
    expect(await mod.getEventLog()).toEqual([]);
    await mod.cleanupEventLogger();
  });

  it('before a start clears the log left from then', async () => {
    storageData.debug_event_log = [{ ts: Date.now(), eventType: 'added', subject: message.subject }];
    storageData.debugModeDevProject = false;
    const mod = await import('../agent/modules/eventLogger.js');
    await mod.initEventLogger();
    expect(storageData).not.toHaveProperty('debug_event_log');
    await mod.cleanupEventLogger();
  });

  it('a start with debug mode on keeps the log (control)', async () => {
    storageData.debug_event_log = [{ ts: Date.now(), eventType: 'added' }];
    storageData.debugModeDevProject = true;
    const mod = await import('../agent/modules/eventLogger.js');
    await mod.initEventLogger();
    expect(storageData.debug_event_log).toHaveLength(1);
    await mod.cleanupEventLogger();
  });
});
