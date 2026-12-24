/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// missingEntriesTools.test.js — a chat tool that deletes a knowledge-base line still finds and removes one whose id has no
// entry on this device (what an AI writer is not shown, test/missingEntries.test.js): it reads the whole field, shows
// the line with its id on the card, and deletes that line alone.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ctx } from '../chat/modules/context.js';
import { askedBy } from './helpers/confirmedTool.js';
import { promptStoreHost } from './support/promptStoreHost.js';

const host = promptStoreHost();

vi.mock('../agent/modules/utils.js', async (importOriginal) => ({ ...(await importOriginal()), log: vi.fn() }));
vi.mock('../agent/modules/config.js', () => ({ SETTINGS: { events: {}, promptSemaphore: { leaseMs: 15000, acquireWaitMs: 20 } } }));
vi.mock('../agent/modules/kbReminderGenerator.js', () => ({ generateKBReminders: vi.fn(async () => {}) }));
vi.mock('../agent/modules/taskScheduler.js', () => ({ clearExecutionState: vi.fn(async () => {}) }));

globalThis.browser = {
  storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) } },
  runtime: { sendMessage: vi.fn(async (message) => host.answer(message)) },
};

const kbDel = await import('../chat/tools/kb_del.js');
const taskDel = await import('../chat/tools/task_del.js');

const HELD = { kind: 'CODE', id: 'a1b2c3d4e5', value: 'synthetic-one' };
const NOTE = '- [Pinned] Synthetic note with [CODE_c3d4e5f6g7].';
const TASK = '- [Task] Schedule daily 09:00 [UTC], Send [CODE_c3d4e5f6g7]';
const COMPLETE = '- [Pinned] Synthetic note with [CODE_a1b2c3d4e5].';

// What the chat gives every tool call: the round, whose recorder puts a stored line into the answer.
const privacyRound = { values: () => [], recorder: { encoded: () => '<line>' } };

beforeEach(() => host.clear());

describe('deleting a line whose id has no entry on this device', () => {
  it.each([
    ['with other entries in the field', [HELD]],
    ['with none', []],
  ])('kb_del and task_del find it and remove it alone, %s', async (_, values) => {
    host.values = async () => values;
    for (const [tool, args, line] of [
      [kbDel, { statement: '[Pinned] Synthetic note with [CODE_c3d4e5f6g7]' }, NOTE],
      [taskDel, { text: 'send [CODE_c3d4e5f6g7]' }, TASK],
    ]) {
      const lines = [COMPLETE, NOTE, TASK];
      host.text = async () => lines.join('\n');
      host.writes.length = 0;
      host.read.mockClear();
      const { card, yes } = await askedBy(tool, ctx, args, { privacyRound });
      expect(JSON.stringify(card.lines)).toContain('[CODE_c3d4e5f6g7]');
      expect(host.writes).toEqual([]);
      expect((await yes())?.error).toBeUndefined();
      expect(host.writes).toHaveLength(1);
      expect(host.writes[0].content.split('\n').filter(Boolean)).toEqual(lines.filter((one) => one !== line));
      // The whole field was read: such a line is left out of an AI writer's read only.
      expect(host.read.mock.calls.length).toBeGreaterThan(0);
      expect(host.read.mock.calls.every(([message]) => message.forAI !== true)).toBe(true);
    }
  });
});
