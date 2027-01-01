/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// emailMoveToInbox.test.js — Tests for chat/tools/email_move_to_inbox.js
//
// Tests the run() function with mocked browser APIs and dependencies.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { askedBy, confirmedTool } from './helpers/confirmedTool.js';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock('../../agent/modules/utils.js', () => ({
  log: vi.fn(),
  parseUniqueId: vi.fn((id) => {
    // Simple parser: "folder:headerID" format
    const parts = id.split(':');
    return { weFolder: parts[0] || '', headerID: parts[1] || id };
  }),
  headerIDToWeID: vi.fn(async () => null),
}));

vi.mock('../agent/modules/utils.js', () => {
  const parseUniqueId = vi.fn((id) => {
    const parts = id.split(':');
    return { weFolder: parts[0] || '', headerID: parts[1] || id };
  });
  const headerIDToWeID = vi.fn(async (headerID) => headerID === 'valid' ? 101 : null);
  return {
    log: vi.fn(),
    parseUniqueId,
    headerIDToWeID,
    resolveUniqueMessageKey: vi.fn(async (id) => {
      const parsed = parseUniqueId(id);
      const weID = await headerIDToWeID(parsed.headerID);
      return weID ? { ...parsed, weID } : null;
    }),
  };
});

vi.mock('../agent/modules/config.js', () => ({
  SETTINGS: {
    verboseLogging: false,
    debugLogging: false,
    debugMode: false,
    logTruncateLength: 100,
    getFullDiag: {},
  },
}));

vi.mock('../agent/modules/thinkBuffer.js', () => ({
  getAndClearThink: vi.fn(() => null),
}));

vi.mock('../agent/modules/quoteAndSignature.js', () => ({}));

vi.mock('../agent/modules/inboxContext.js', () => ({
  getInboxForAccount: vi.fn(async (accountId) => {
    if (accountId === 'acc1') return { id: 'inbox1', path: '/INBOX' };
    return null;
  }),
}));

// ---------------------------------------------------------------------------
// Browser mock
// ---------------------------------------------------------------------------

globalThis.browser = {
  messages: {
    get: vi.fn(async () => null),
    move: vi.fn(async () => {}),
    query: vi.fn(async () => ({ messages: [] })),
  },
  folders: {
    query: vi.fn(async () => []),
  },
  accounts: {
    list: vi.fn(async () => []),
  },
  storage: {
    local: {
      get: vi.fn(async () => ({})),
      set: vi.fn(async () => {}),
    },
    onChanged: {
      addListener: vi.fn(),
      removeListener: vi.fn(),
    },
  },
};

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

const moveToInbox = await import('../chat/tools/email_move_to_inbox.js');
const { resetPaginationSessions } = moveToInbox;
const { ctx } = await import('../chat/modules/context.js');
const { run } = confirmedTool(moveToInbox, ctx);

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('email_move_to_inbox run', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    browser.messages.get.mockReset().mockResolvedValue(null);
    resetPaginationSessions();
  });

  it('returns error when no unique_ids provided', async () => {
    const result = await run({});
    expect(result).toEqual({ error: 'No valid unique_ids provided' });
  });

  it('returns error when unique_ids is empty array', async () => {
    const result = await run({ unique_ids: [] });
    expect(result).toEqual({ error: 'No valid unique_ids provided' });
  });

  it('returns error when unique_ids contains only invalid values', async () => {
    const result = await run({ unique_ids: [null, '', 42] });
    expect(result).toEqual({ error: 'No valid unique_ids provided' });
  });

  it('returns error when args is null', async () => {
    const result = await run(null);
    expect(result).toEqual({ error: 'No valid unique_ids provided' });
  });

  it('handles message already in inbox (type=inbox)', async () => {
    // Mock headerIDToWeID to resolve
    const utils = await import('../agent/modules/utils.js');
    utils.headerIDToWeID.mockResolvedValueOnce(101);

    browser.messages.get.mockResolvedValueOnce({
      id: 101,
      folder: { accountId: 'acc1', type: 'inbox', path: '/INBOX' },
    });

    const result = await run({ unique_ids: ['folder:valid'] });
    expect(typeof result).toBe('string');
    expect(result).toContain('Moved 1 email');
  });

  it('handles message already in inbox (path=/INBOX)', async () => {
    const utils = await import('../agent/modules/utils.js');
    utils.headerIDToWeID.mockResolvedValueOnce(101);

    browser.messages.get.mockResolvedValueOnce({
      id: 101,
      folder: { accountId: 'acc1', type: 'folder', path: '/INBOX' },
    });

    const result = await run({ unique_ids: ['folder:valid'] });
    expect(typeof result).toBe('string');
    expect(result).toContain('Moved 1 email');
  });

  it('moves message to inbox successfully', async () => {
    const utils = await import('../agent/modules/utils.js');
    utils.headerIDToWeID.mockResolvedValueOnce(101);

    browser.messages.get.mockResolvedValueOnce({
      id: 101,
      folder: { accountId: 'acc1', type: 'trash', path: '/Trash' },
    });

    const result = await run({ unique_ids: ['folder:valid'] });
    expect(typeof result).toBe('string');
    expect(result).toContain('Moved 1 email to inbox');
    expect(browser.messages.move).toHaveBeenCalledWith(
      [101],
      'inbox1',
      { isUserAction: true }
    );
  });

  it('returns error when message not found', async () => {
    const utils = await import('../agent/modules/utils.js');
    utils.headerIDToWeID.mockResolvedValueOnce(101);

    browser.messages.get.mockResolvedValueOnce(null);

    const result = await run({ unique_ids: ['folder:valid'] });
    expect(typeof result).toBe('object');
    expect(result.error).toBe('Failed to move emails:\nNot found:\nunique_id: folder:valid');
  });

  it('returns error when message has no folder', async () => {
    const utils = await import('../agent/modules/utils.js');
    utils.headerIDToWeID.mockResolvedValueOnce(101);

    browser.messages.get.mockResolvedValueOnce({
      id: 101,
      folder: null,
    });

    const result = await run({ unique_ids: ['folder:valid'] });
    expect(typeof result).toBe('object');
    expect(result.error).toBe('Failed to move emails:\nIn no folder:\nunique_id: folder:valid');
  });

  it('returns error when inbox not found for account', async () => {
    const utils = await import('../agent/modules/utils.js');
    utils.headerIDToWeID.mockResolvedValueOnce(101);

    browser.messages.get.mockResolvedValueOnce({
      id: 101,
      folder: { accountId: 'unknown_acc', type: 'trash', path: '/Trash' },
    });

    const result = await run({ unique_ids: ['folder:valid'] });
    expect(typeof result).toBe('object');
    expect(result.error).toBe('Failed to move emails:\nNo inbox in its account:\nunique_id: folder:valid');
  });

  it('handles multiple messages with mixed results', async () => {
    const utils = await import('../agent/modules/utils.js');
    // First message resolves successfully
    utils.headerIDToWeID.mockResolvedValueOnce(101);
    // Second message resolves successfully
    utils.headerIDToWeID.mockResolvedValueOnce(102);

    // First message moves successfully, the second is not found
    browser.messages.get.mockImplementation(async (id) => (id === 101
      ? { id, folder: { accountId: 'acc1', type: 'trash', path: '/Trash' } } : null));

    const result = await run({ unique_ids: ['folder:msg1', 'folder:msg2'] });
    expect(typeof result).toBe('string');
    expect(result).toBe('Moved 1 email(s) to inbox with 1 error(s):\nNot found:\nunique_id: folder:msg2');
  });

  it('handles move API throwing error', async () => {
    const utils = await import('../agent/modules/utils.js');
    utils.headerIDToWeID.mockResolvedValueOnce(101);

    browser.messages.get.mockResolvedValueOnce({
      id: 101,
      folder: { accountId: 'acc1', type: 'archive', path: '/Archive' },
    });
    browser.messages.move.mockRejectedValueOnce(new Error('IMAP error'));

    const result = await run({ unique_ids: ['folder:valid'] });
    expect(typeof result).toBe('object');
    expect(result.error).toBe('Failed to move emails:\nCould not be moved:\nunique_id: folder:valid');
  });

  it('returns singular message for single moved email', async () => {
    const utils = await import('../agent/modules/utils.js');
    utils.headerIDToWeID.mockResolvedValueOnce(101);

    browser.messages.get.mockResolvedValueOnce({
      id: 101,
      folder: { accountId: 'acc1', type: 'trash', path: '/Trash' },
    });

    const result = await run({ unique_ids: ['folder:valid'] });
    expect(result).toBe('Moved 1 email to inbox.');
  });

  it('returns plural message for multiple moved emails', async () => {
    const utils = await import('../agent/modules/utils.js');
    utils.headerIDToWeID.mockResolvedValueOnce(101);
    utils.headerIDToWeID.mockResolvedValueOnce(102);

    browser.messages.get.mockImplementation(async (id) => ({ id, folder: { accountId: 'acc1', type: 'archive', path: '/Archive' } }));

    const result = await run({ unique_ids: ['folder:msg1', 'folder:msg2'] });
    expect(result).toBe('Moved 2 emails to inbox.');
  });
});

describe('resetPaginationSessions', () => {
  it('is a function that does not throw', () => {
    expect(typeof resetPaginationSessions).toBe('function');
    expect(() => resetPaginationSessions()).not.toThrow();
  });
});

describe('moving emails to the inbox asks from the second email of a turn on', () => {
  const chat = { callId: 'call-1' };
  const move = (names, options = chat) => moveToInbox.run({ unique_ids: names.map((n) => `folder:${n}`) }, options);
  beforeEach(async () => {
    vi.clearAllMocks();
    resetPaginationSessions();
    const utils = await import('../agent/modules/utils.js');
    utils.headerIDToWeID.mockImplementation(async (name) => Number(name));
    browser.messages.get.mockReset().mockImplementation(async (id) => ({
      id, subject: `Subject\n${id}`, author: `Kim ${id} <kim${id}@example.com>`, folder: { accountId: 'acc1', type: 'archive', path: '/Archive' },
    }));
  });

  it('the first email moves at once, the second one asks', async () => {
    expect(await move(['1'])).toBe('Moved 1 email to inbox.');
    expect(await move(['2'])).toMatchObject({ fsm: true });
    expect(browser.messages.move).toHaveBeenCalledTimes(1);
  });

  it('several emails in one call ask, each on a line, and all of them move once confirmed', async () => {
    const { card, yes } = await askedBy(moveToInbox, ctx, { unique_ids: ['folder:1', 'folder:2', 'folder:1'] });
    expect(card.title).toContain('these 2 emails');
    expect(card.lines).toEqual([{ text: '- Subject 1, from Kim 1 <kim1@example.com>\n- Subject 2, from Kim 2 <kim2@example.com>' }]);
    expect(browser.messages.move).not.toHaveBeenCalled();
    const moved = await yes();
    expect(card.done(moved)).toBe('Moved 2 emails to inbox.');
    expect(browser.messages.move.mock.calls.map(([ids]) => ids)).toEqual([[1], [2]]);
  });

  it('the next turn starts again with one email', async () => {
    await move(['1']);
    resetPaginationSessions();
    expect(await move(['2'])).toBe('Moved 1 email to inbox.');
  });

  it('a run by itself moves one email at most, and leaves the chat its own first one', async () => {
    const run = { callId: 'call-1', headlessRun: {} };
    expect(await move(['1'], run)).toBe('Moved 1 email to inbox.');
    expect((await move(['2'], run)).error).toContain('requires user interaction');
    expect((await move(['3', '4'], { headlessRun: {} })).error).toContain('requires user interaction');
    expect(await move(['5'])).toBe('Moved 1 email to inbox.');
    expect(browser.messages.move).toHaveBeenCalledTimes(2);
  });
});
