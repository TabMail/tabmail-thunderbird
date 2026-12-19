/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A scheduled task that falls due before the account has a privacy key (signed out, at startup before the key is made,
// or right after an account change) sends nothing, caches and delivers nothing, and is tried again on a later pass;
// the other due tasks of the same pass still run. The scheduler, cache and delivery are stand-ins; `_executeTask` is the
// real one, its key read failing as `bundledEngine` fails with no key.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  globalThis.browser = {
    storage: { local: { get: vi.fn(async (defaults) => ({ ...defaults })), set: vi.fn(async () => {}) }, onChanged: { addListener: vi.fn() } },
    runtime: { getManifest: () => ({ version: '9.8.7' }) },
  };
  return {};
});

vi.mock('../agent/modules/utils.js', async importOriginal => ({ ...(await importOriginal()), log: vi.fn() }));
vi.mock('../chat/modules/chatWindowUtils.js', () => ({ isChatWindowOpen: vi.fn(async () => false), openOrFocusChatWindow: vi.fn() }));
vi.mock('../agent/modules/promptGenerator.js', () => ({ getUserKBPrompt: async () => ({ text: '- [Task] synthetic one\n- [Task] synthetic two', values: [] }) }));
vi.mock('../agent/modules/kbTaskParser.js', () => ({
  parseTasksFromKB: () => [
    { kind: 'once', instruction: 'Synthetic one', rawLine: '- [Task] synthetic one', timezone: 'UTC' },
    { kind: 'once', instruction: 'Synthetic two', rawLine: '- [Task] synthetic two', timezone: 'UTC' },
  ],
  getTaskHash: (task) => `hash:${task.instruction}`,
}));
vi.mock('../agent/modules/taskScheduler.js', () => ({
  shouldFire: vi.fn(async () => ({ shouldFire: true, isPrefire: false })),
  detectMiss: vi.fn(() => ({ missed: false })),
  getExecutionState: vi.fn(async () => ({})),
  markFired: vi.fn(async () => {}),
  markMissed: vi.fn(async () => {}),
  gcOrphanedStates: vi.fn(async () => {}),
  getNowInTimezone: () => ({ dateStr: 'synthetic-day' }),
  consumeMissed: vi.fn(async () => {}),
}));
vi.mock('../agent/modules/reminderStateStore.js', async importOriginal => ({ ...(await importOriginal()), getDisabledHashes: async () => new Set() }));
vi.mock('../agent/modules/taskExecutionCache.js', () => ({
  getCachedResult: vi.fn(async () => null),
  setCachedResult: vi.fn(async () => {}),
  gcOrphanedEntries: vi.fn(async () => {}),
}));
vi.mock('../agent/modules/reminderBuilder.js', () => ({ buildReminderList: async () => ({ reminders: [] }), remindersForRequest: (reminders, translated) => translated }));
vi.mock('../chat/tools/core.js', () => ({ executeToolsHeadless: vi.fn() }));
vi.mock('../chat/modules/idTranslator.js', () => ({ createIsolatedContext: () => ({}), processLLMResponseLLMtoTB: text => text }));

const { bundledEngine } = await import('../agent/modules/privacyLoop.js');
const { markFired } = await import('../agent/modules/taskScheduler.js');
const { setCachedResult } = await import('../agent/modules/taskExecutionCache.js');
const { _testExports } = await import('../agent/modules/proactiveCheckin.js');

beforeEach(() => {
  vi.clearAllMocks();
});

describe('a scheduled task with no account key yet', () => {
  it('caches and delivers nothing, is tried again, and the next due task still runs', async () => {
    const fetchMock = vi.fn(async () => { throw new Error('unexpected request'); });
    vi.stubGlobal('fetch', fetchMock);
    const noKey = () => Object.assign(new Error('no key'), { code: 'noKey' });
    bundledEngine.mockRejectedValueOnce(noKey()).mockRejectedValueOnce(noKey());
    await _testExports._handleTaskEvaluation();
    expect(bundledEngine).toHaveBeenCalledTimes(2);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(setCachedResult).not.toHaveBeenCalled();
    // Each due task of the pass was evaluated, and neither counts as fired.
    expect(markFired.mock.calls).toEqual([['hash:Synthetic one', false, 'UTC'], ['hash:Synthetic two', false, 'UTC']]);
  });
});
