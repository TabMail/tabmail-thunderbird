/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A reach-out about reminders shows each reminder decoded: the values, never their keyed ids. A reminder's stored text
// holds its hidden values as ids, and its entries are found by the list's own object (reminderBuilder.js keeps them
// by object), so the message is built from the decoded copies of the list's objects, and the reached-out marks stay
// keyed as before.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ reminders: [], store: {}, entries: new WeakMap() }));

vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn() }));
vi.mock('../agent/modules/config.js', () => ({ SETTINGS: { notifications: {} } }));
vi.mock('../agent/modules/reminderStateStore.js', () => ({ hashReminder: vi.fn((r) => `hash:${r.content}`) }));
// Entries by object, as reminderBuilder.js keeps them: a copy has none.
vi.mock('../agent/modules/reminderBuilder.js', () => ({
  buildReminderList: vi.fn(async () => ({ reminders: h.reminders })),
  decodedReminders: vi.fn(async (list) => list.map((r) => ({
    ...r,
    content: (h.entries.get(r) ?? []).reduce((text, e) => text.replaceAll(`[${e.kind}_${e.id}]`, e.value), r.content),
  }))),
}));
vi.mock('../chat/modules/chatWindowUtils.js', () => ({
  isChatWindowOpen: vi.fn(async () => true),
  openOrFocusChatWindow: vi.fn(async () => {}),
}));
vi.mock('../chat/modules/helpers.js', () => ({ getUserName: vi.fn(async () => 'Alex') }));

// The module keeps its last reach-out time (a rate limit), so each test loads it fresh.
let log, onInboxUpdated, _testExports;

const CODE = { kind: 'CODE', id: 'a1b2c3d4e5', value: '482193' };

/** YYYY-MM-DD and HH:MM, `minutes` from now on the local clock. */
function inMinutes(minutes) {
  const d = new Date(Date.now() + minutes * 60_000);
  const pad = (n) => String(n).padStart(2, '0');
  return { dueDate: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, dueTime: `${pad(d.getHours())}:${pad(d.getMinutes())}` };
}

/** A reminder whose stored text holds `entries`' ids. */
function reminder(fields, entries) {
  const r = { ...fields };
  h.entries.set(r, entries);
  return r;
}

function sent() {
  return browser.runtime.sendMessage.mock.calls.filter(([m]) => m?.command === 'proactive-checkin-message').map(([m]) => m.message);
}

beforeEach(async () => {
  vi.resetModules();
  ({ log } = await import('../agent/modules/utils.js'));
  ({ onInboxUpdated, _testExports } = await import('../agent/modules/proactiveCheckin.js'));
  h.store = { 'notifications.proactive_enabled': true };
  globalThis.browser = {
    storage: {
      local: {
        get: vi.fn(async (keys) => {
          if (typeof keys === 'string') return keys in h.store ? { [keys]: h.store[keys] } : {};
          const out = {};
          for (const [k, def] of Object.entries(keys || {})) out[k] = k in h.store ? h.store[k] : def;
          return out;
        }),
        set: vi.fn(async (obj) => { Object.assign(h.store, structuredClone(obj)); }),
        remove: vi.fn(async () => {}),
      },
    },
    alarms: { create: vi.fn(async () => {}), clear: vi.fn(async () => {}) },
    runtime: { sendMessage: vi.fn(async () => {}) },
  };
});

afterEach(() => {
  vi.useRealTimers();
  delete globalThis.browser;
});

describe('a reach-out about reminders', () => {
  it('a due reminder with entries is delivered decoded, and marked reached out by its own key', async () => {
    h.reminders = [reminder({ source: 'kb', content: 'Call about order [CODE_a1b2c3d4e5]', hash: 'r-due', ...inMinutes(5) }, [CODE])];
    await _testExports._handleAlarmFired();
    const [message] = sent();
    expect(message).toContain('Call about order 482193');
    expect(message).not.toContain('[CODE_');
    expect(h.store['notifications.reached_out_ids']?.['r-due']?.trigger).toBe('due_approaching');
  });

  it('several due reminders are each delivered decoded from their own entries', async () => {
    const OTHER = { kind: 'CODE', id: 'b2c3d4e5f6', value: '771234' };
    h.reminders = [
      reminder({ source: 'kb', content: 'Call about [CODE_a1b2c3d4e5]', hash: 'r-1', ...inMinutes(5) }, [CODE]),
      reminder({ source: 'kb', content: 'Pay [CODE_b2c3d4e5f6]', hash: 'r-2', ...inMinutes(6) }, [OTHER]),
    ];
    await _testExports._handleAlarmFired();
    const [message] = sent();
    expect(message).toContain('Call about 482193');
    expect(message).toContain('Pay 771234');
    expect(message).not.toContain('[CODE_');
  });

  it('a new message reminder with entries is delivered decoded', async () => {
    vi.useFakeTimers();
    h.reminders = [reminder({ source: 'message', action: 'reply', content: 'Confirm code [CODE_a1b2c3d4e5]', hash: 'r-new' }, [CODE])];
    await onInboxUpdated();
    await vi.runOnlyPendingTimersAsync();
    await vi.waitFor(() => {
      const failed = log.mock.calls.some(([msg]) => String(msg).includes('Debounced new-reminder handler failed'));
      if (!failed && !h.store['notifications.last_reachout']) throw new Error('nudge still pending');
    });
    const [message] = sent();
    expect(message).toContain('Confirm code 482193');
    expect(message).not.toContain('[CODE_');
    expect(h.store['notifications.reached_out_ids']?.['r-new']?.trigger).toBe('new_reminder');
  });
});
