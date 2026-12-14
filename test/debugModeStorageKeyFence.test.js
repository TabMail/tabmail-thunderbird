/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Debug mode is stored as `debugModeDevProject`, not the earlier `debugMode`: an install that had debug mode on
// holds a production session, and the earlier key would send it to the dev project. Every reader, writer and
// change listener uses the new key; no production file touches the earlier one.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const SKIP = new Set(['node_modules', 'test', '.git', 'coverage', 'dist']);

function productionFiles(dir = ROOT) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...productionFiles(path));
    else if (name.endsWith('.js') || name.endsWith('.mjs')) out.push(path);
  }
  return out;
}

// Storage uses of the earlier key: get/set/remove with it, or a change listener reading it.
const EARLIER_KEY_USES = [
  /\b(?:get|set)\(\s*\{\s*['"]?debugMode['"]?\s*:/g,
  /\b(?:get|remove)\(\s*\[?\s*['"]debugMode['"]/g,
  /\bchanges\.debugMode\b(?!DevProject)/g,
  /\bchanges\[\s*['"]debugMode['"]\s*\]/g,
];

function earlierKeyUses(text) {
  return EARLIER_KEY_USES.flatMap((re) => [...text.matchAll(re)].map((m) => m[0]));
}

describe('debug mode storage key', () => {
  it('finds every form of the earlier key (positive control)', () => {
    const sample = [
      'browser.storage.local.get({ debugMode: false })',
      "browser.storage.local.get('debugMode')",
      "browser.storage.local.get(['debugMode'])",
      'browser.storage.local.set({ debugMode: true })',
      "browser.storage.local.remove('debugMode')",
      'if (changes.debugMode) {}',
      "if (changes['debugMode']) {}",
    ].join('\n');
    expect(earlierKeyUses(sample)).toHaveLength(7);
    expect(earlierKeyUses('get({ debugModeDevProject: false }); changes.debugModeDevProject; SETTINGS.debugMode = x')).toEqual([]);
  });

  it('no production file reads, writes or listens on the earlier key', () => {
    const found = productionFiles().flatMap((path) =>
      earlierKeyUses(readFileSync(path, 'utf8')).map((use) => `${relative(ROOT, path)}: ${use}`));
    expect(found).toEqual([]);
  });

  it('each reader uses the new key as many times as it reads the setting', () => {
    const count = (file) => (readFileSync(join(ROOT, file), 'utf8').match(/\bdebugModeDevProject\b/g) || []).length;
    // config.js: four storage reads (11 mentions with their uses), the change listener's test and read, and the comment.
    expect(count('agent/modules/config.js')).toBe(14);
    expect(count('agent/modules/eventLogger.js')).toBe(4);
    expect(count('agent/modules/contextMenus.js')).toBe(2);
    expect(count('agent/modules/supabaseAuth.js')).toBe(2);
    expect(count('config/modules/debugSettings.js')).toBe(5);
    expect(count('prompts/prompts.js')).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// The change listeners follow the new key, and ignore the earlier one.
// ---------------------------------------------------------------------------

const storageData = {};
const listeners = [];
globalThis.browser = {
  runtime: { getManifest: () => ({ version: '0.0.0' }), sendMessage: vi.fn(async () => {}) },
  storage: {
    local: {
      get: vi.fn(async (keys) => {
        if (typeof keys === 'string') return { [keys]: storageData[keys] };
        if (Array.isArray(keys)) return Object.fromEntries(keys.map((k) => [k, storageData[k]]));
        const out = {};
        for (const [k, def] of Object.entries(keys || {})) out[k] = storageData[k] !== undefined ? storageData[k] : def;
        return out;
      }),
      set: vi.fn(async (obj) => Object.assign(storageData, obj)),
      remove: vi.fn(async (k) => { for (const key of [].concat(k)) delete storageData[key]; }),
    },
    onChanged: { addListener: vi.fn((fn) => listeners.push(fn)), removeListener: vi.fn() },
  },
};

describe('config.js change listener', () => {
  beforeEach(() => { for (const k of Object.keys(storageData)) delete storageData[k]; });

  it('turns SETTINGS.debugMode on for the new key and ignores the earlier one', async () => {
    const { SETTINGS } = await import('../agent/modules/config.js');
    await vi.waitFor(() => expect(listeners.length).toBeGreaterThan(0));
    SETTINGS.debugMode = false;
    for (const fn of listeners) fn({ debugMode: { newValue: true } }, 'local');
    expect(SETTINGS.debugMode).toBe(false);
    for (const fn of listeners) fn({ debugModeDevProject: { newValue: true } }, 'local');
    expect(SETTINGS.debugMode).toBe(true);
    for (const fn of listeners) fn({ debugModeDevProject: { newValue: false } }, 'local');
    expect(SETTINGS.debugMode).toBe(false);
  });
});

describe('eventLogger.js change listener', () => {
  it('starts logging for the new key and ignores the earlier one', async () => {
    const { SETTINGS } = await import('../agent/modules/config.js');
    SETTINGS.eventLogger.enabled = true;
    SETTINGS.eventLogger.persistDebounceMs = 0;
    const logger = await import('../agent/modules/eventLogger.js');
    const before = listeners.length;
    await logger.initEventLogger();
    expect(listeners.length).toBe(before + 1);
    const listener = listeners.at(-1);
    const logged = async (label) => {
      logger.logMessageEvent('keyFenceProbe', label, {});
      await new Promise((resolve) => setTimeout(resolve, 20));
      return (await logger.getEventLog({ eventType: 'keyFenceProbe' })).map((e) => e.source);
    };

    expect(await logged('off at start')).toEqual([]);
    listener({ debugMode: { newValue: true } }, 'local');
    expect(await logged('earlier key')).toEqual([]);
    listener({ debugModeDevProject: { newValue: true } }, 'local');
    expect(await logged('new key')).toEqual(['new key']);
    await logger.cleanupEventLogger();
  });
});
