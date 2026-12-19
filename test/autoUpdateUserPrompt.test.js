/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// autoUpdateUserPrompt.test.js — Tests for agent/modules/autoUpdateUserPrompt.js

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { promptStoreHost } from './support/promptStoreHost.js';
import { plain, textAnswer } from './helpers/storedFields.js';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock('../agent/modules/config.js', async (importOriginal) => ({
  SETTINGS: {
    verboseLogging: false,
    debugLogging: false,
    debugMode: false,
    logTruncateLength: 100,
    getFullDiag: {},
    actionCompaction: (await importOriginal()).SETTINGS.actionCompaction,
    promptSemaphore: { leaseMs: 15000, acquireWaitMs: 20 },
  },
}));
vi.mock('../agent/modules/thinkBuffer.js', () => ({
  getAndClearThink: vi.fn(() => null),
}));
vi.mock('../agent/modules/quoteAndSignature.js', () => ({}));
vi.mock('../agent/modules/idbStorage.js', () => ({
  get: vi.fn(async () => ({})),
  set: vi.fn(async () => {}),
}));
vi.mock('../agent/modules/llm.js', () => ({
  FENCED_JSON_READER: { kind: 'json', read: () => null },
  processJSONResponse: vi.fn(() => null),
  sendChat: vi.fn(async () => null),
}));
vi.mock('../agent/modules/patchApplier.js', () => ({
  applyActionPatch: vi.fn(() => null),
}));
// The action rules are read and saved through the real client side of the prompt store, against a
// stand-in for the background (DS-CAPTURE, R32): `actionText` drives what each read returns; a read and its
// write are each one hold of the prompt semaphore, neither held across the backend call.
const host = promptStoreHost();
const actionText = vi.fn(async () => '');
vi.mock('../agent/modules/utils.js', () => ({
  getUniqueMessageKey: vi.fn(async () => 'acct:INBOX:msg-1'),
  getRealSubject: vi.fn(async () => 'test subject'),
  log: vi.fn(),
  saveChatLog: vi.fn(() => {}),
  // Provide normalizeUnicode so the real patchApplier can be exercised in the
  // integration test below — existing mocked-patchApplier tests are unaffected.
  normalizeUnicode: (text) => {
    if (!text || typeof text !== 'string') return text;
    return text.normalize('NFKC');
  },
}));

globalThis.browser = {
  messages: {
    get: vi.fn(async () => null),
  },
  storage: {
    local: {
      get: vi.fn(async () => ({})),
      set: vi.fn(async () => {}),
    },
    onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
  },
  runtime: {
    sendMessage: vi.fn(async (message) => host.answer(message)),
  },
};

const {
  autoUpdateUserPromptOnMove,
  autoUpdateUserPromptOnTag,
  compactActionRulesNow,
} = await import('../agent/modules/autoUpdateUserPrompt.js');
const idb = await import('../agent/modules/idbStorage.js');
const llm = await import('../agent/modules/llm.js');
const patchApplier = await import('../agent/modules/patchApplier.js');

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

/** The texts saved, in order. */
const committed = () => savedTexts.slice();
const savedTexts = [];

beforeEach(() => {
  vi.clearAllMocks();
  host.clear();
  host.text = async (field) => (field === 'action' ? actionText() : '');
  host.values = async () => undefined;
  savedTexts.length = 0;
  host.saved = async (message) => { savedTexts.push(message.content); };
});

describe('autoUpdateUserPromptOnMove', () => {
  it('does not throw with valid input', async () => {
    await autoUpdateUserPromptOnMove(123, { source: 'test', action: 'archive' });
    // No error expected
  });

  it('handles missing payload', async () => {
    await autoUpdateUserPromptOnMove(123);
    // No error expected
  });

  it('handles null payload', async () => {
    await autoUpdateUserPromptOnMove(123, null);
    // No error expected
  });
});

describe('autoUpdateUserPromptOnTag', () => {
  it('does not throw with valid input', async () => {
    // getUniqueMessageKey will be called but returns based on mock
    await autoUpdateUserPromptOnTag(123, 'reply', { source: 'manual-tag' });
    // Should complete without throwing
  });

  it('serializes concurrent calls', async () => {
    // Multiple calls should queue up
    const p1 = autoUpdateUserPromptOnTag(1, 'reply');
    const p2 = autoUpdateUserPromptOnTag(2, 'archive');
    await Promise.all([p1, p2]);
    // Both should complete
  });

  it('drops the update when user_action.md changes during the backend call: nothing saved', async () => {
    idb.get.mockImplementation(async (key) => {
      if (key.startsWith('summary:')) {
        return { [key]: { blurb: 'b', subject: 's', fromSender: 'f', todos: '' } };
      }
      if (key.startsWith('action:orig:')) return { [key]: 'archive' };
      if (key.startsWith('action:userprompt:')) return { [key]: '' };
      return {};
    });
    actionText.mockResolvedValue('base v1');
    llm.sendChat.mockImplementationOnce(async () => {
      expect(host.holder).toBeNull();
      host.move(); // an edit or a sync lands during the call
      return textAnswer('{"patch":"some patch text"}');
    });
    llm.processJSONResponse.mockReturnValueOnce({ patch: 'some patch text' });
    patchApplier.applyActionPatch.mockReturnValueOnce('base v1 updated');

    await autoUpdateUserPromptOnTag(123, 'reply', { source: 'test' });

    expect(host.writes).toHaveLength(1);
    expect(committed()).toEqual([]);
    expect(host.reads).toHaveLength(1);
  });

  it('applies patch on happy path (no drift)', async () => {
    idb.get.mockImplementation(async (key) => {
      if (key.startsWith('summary:')) {
        return { [key]: { blurb: 'b', subject: 's', fromSender: 'f', todos: '' } };
      }
      if (key.startsWith('action:orig:')) return { [key]: 'archive' };
      if (key.startsWith('action:userprompt:')) return { [key]: '' };
      return {};
    });

    actionText.mockResolvedValue('stable base');

    llm.sendChat.mockResolvedValueOnce(textAnswer('{"patch":"some patch text"}'));
    llm.processJSONResponse.mockReturnValueOnce({ patch: 'some patch text' });
    patchApplier.applyActionPatch.mockReturnValueOnce('stable base updated');

    await autoUpdateUserPromptOnTag(123, 'reply', { source: 'test' });

    expect(patchApplier.applyActionPatch).toHaveBeenCalledWith('stable base', 'some patch text', expect.any(Function));
    expect(committed()).toEqual(['stable base updated']);
  });

  it('sends the stored rules and the rules this action used with their own entries, and stores the encoded patch with them', async () => {
    const stored = [{ kind: 'CODE', id: 'a1b2c3d4e5', value: '482193' }];
    const used = [{ kind: 'CODE', id: 'c3d4e5f6g7', value: '901234' }];
    const added = [{ kind: 'CODE', id: 'b2c3d4e5f6', value: '771234' }];
    idb.get.mockImplementation(async (key) => {
      if (key.startsWith('summary:')) return { [key]: { blurb: 'b', subject: 's', fromSender: 'f', todos: '' } };
      if (key.startsWith('action:orig:')) return { [key]: 'archive' };
      if (key.startsWith('action:userprompt:')) return { [key]: { text: 'Rules with [CODE_c3d4e5f6g7]', values: used } };
      return {};
    });
    actionText.mockResolvedValue('Rule [CODE_a1b2c3d4e5]');
    host.values = async (field) => (field === 'action' ? stored : undefined);
    // The answer restored (what the caller reads) and its stored form, ids in place.
    llm.sendChat.mockResolvedValueOnce({ assistant: '{"patch":"ADD 771234"}', assistant_encoded: { text: '{"patch":"ADD [CODE_b2c3d4e5f6]"}', values: added } });
    llm.processJSONResponse.mockImplementationOnce((text) => JSON.parse(text));
    patchApplier.applyActionPatch.mockReturnValueOnce('Rule [CODE_a1b2c3d4e5]\nRule [CODE_b2c3d4e5f6]');
    const writes = [];
    host.saved = async (message) => { writes.push(message); };

    await autoUpdateUserPromptOnTag(123, 'reply', { source: 'test' });

    const [request] = llm.sendChat.mock.calls[0][0];
    expect(request.current_user_action_md).toMatchObject({ text: 'Rule [CODE_a1b2c3d4e5]', values: stored });
    expect(request.original_user_action_prompt).toMatchObject({ text: 'Rules with [CODE_c3d4e5f6g7]', values: used });
    expect(patchApplier.applyActionPatch).toHaveBeenCalledWith('Rule [CODE_a1b2c3d4e5]', 'ADD [CODE_b2c3d4e5f6]', expect.any(Function));
    expect(writes).toHaveLength(1);
    expect(writes[0].content).toBe('Rule [CODE_a1b2c3d4e5]\nRule [CODE_b2c3d4e5f6]');
    expect(writes[0].values).toEqual([...stored, ...added]);
  });

  it('sends the rules this action used when they were stored as a plain string before entries were kept', async () => {
    idb.get.mockImplementation(async (key) => {
      if (key.startsWith('summary:')) return { [key]: { blurb: 'b', subject: 's', fromSender: 'f', todos: '' } };
      if (key.startsWith('action:orig:')) return { [key]: 'archive' };
      if (key.startsWith('action:userprompt:')) return { [key]: 'Rules this action used' };
      return {};
    });
    actionText.mockResolvedValue('Rule now');
    host.values = async () => [];
    llm.sendChat.mockResolvedValueOnce({ assistant: '{"patch":""}', assistant_encoded: { text: '{"patch":""}', values: [] } });
    llm.processJSONResponse.mockImplementationOnce((text) => JSON.parse(text));

    await autoUpdateUserPromptOnTag(123, 'reply', { source: 'test' });

    const [request] = llm.sendChat.mock.calls[0][0];
    expect(request.original_user_action_prompt).toMatchObject({ text: 'Rules this action used', values: [] });
  });

  // -------------------------------------------------------------------------
  // (a) systemMsg includes action_compact_threshold
  // -------------------------------------------------------------------------

  it('(a) systemMsg includes default action_compact_threshold=200 when no config in storage', async () => {
    idb.get.mockImplementation(async (key) => {
      if (key.startsWith('summary:')) {
        return { [key]: { blurb: 'b', subject: 's', fromSender: 'user@example.com', todos: '' } };
      }
      if (key.startsWith('action:orig:')) return { [key]: 'archive' };
      if (key.startsWith('action:userprompt:')) return { [key]: '' };
      return {};
    });
    // Storage returns empty (no action_config key) → default threshold 200
    globalThis.browser.storage.local.get.mockResolvedValue({});
    actionText.mockResolvedValue('# My action rules');
    llm.sendChat.mockResolvedValueOnce(textAnswer('{"patch":"ADD\nreply\nSome rule"}'));
    llm.processJSONResponse.mockReturnValueOnce({ patch: 'ADD\nreply\nSome rule' });
    patchApplier.applyActionPatch.mockReturnValueOnce('# My action rules updated');

    await autoUpdateUserPromptOnTag(200, 'reply', { source: 'test' });

    expect(llm.sendChat).toHaveBeenCalledTimes(1);
    // The patch is read with the fenced JSON reader (the restore after its parse is pinned in privacyRoundTrip.test.js).
    expect(llm.sendChat.mock.calls[0][1]).toEqual({ privacyReader: llm.FENCED_JSON_READER });
    const callArgs = llm.sendChat.mock.calls[0][0];
    expect(Array.isArray(callArgs)).toBe(true);
    const sysMsg = callArgs[0];
    expect(sysMsg.action_compact_threshold).toBe(200);
  });

  it('(a) systemMsg includes custom action_compact_threshold when storage has action_config', async () => {
    idb.get.mockImplementation(async (key) => {
      if (key.startsWith('summary:')) {
        return { [key]: { blurb: 'b', subject: 's', fromSender: 'user@example.com', todos: '' } };
      }
      if (key.startsWith('action:orig:')) return { [key]: 'archive' };
      if (key.startsWith('action:userprompt:')) return { [key]: '' };
      return {};
    });
    // Storage returns custom threshold 250
    globalThis.browser.storage.local.get.mockImplementation(async (key) => {
      if ([].concat(key).includes('user_prompts:action_config')) {
        return { 'user_prompts:action_config': { compact_threshold: 250 } };
      }
      return {};
    });
    actionText.mockResolvedValue('# My action rules');
    llm.sendChat.mockResolvedValueOnce(textAnswer('{"patch":"ADD\nreply\nSome rule"}'));
    llm.processJSONResponse.mockReturnValueOnce({ patch: 'ADD\nreply\nSome rule' });
    patchApplier.applyActionPatch.mockReturnValueOnce('# My action rules updated');

    await autoUpdateUserPromptOnTag(201, 'reply', { source: 'test' });

    expect(llm.sendChat).toHaveBeenCalledTimes(1);
    const callArgs = llm.sendChat.mock.calls[0][0];
    const sysMsg = callArgs[0];
    expect(sysMsg.action_compact_threshold).toBe(250);
  });

  // -------------------------------------------------------------------------
  // (b) Multi-op combined patch applies fully (2 DELs + 2 ADDs)
  // -------------------------------------------------------------------------

  it('(b) multi-op patch with 2 DELs + 2 ADDs applied in full order', async () => {
    idb.get.mockImplementation(async (key) => {
      if (key.startsWith('summary:')) {
        return { [key]: { blurb: 'b', subject: 's', fromSender: 'user@example.com', todos: '' } };
      }
      if (key.startsWith('action:orig:')) return { [key]: 'archive' };
      if (key.startsWith('action:userprompt:')) return { [key]: '' };
      return {};
    });
    globalThis.browser.storage.local.get.mockResolvedValue({});
    actionText.mockResolvedValue('# base content');

    // Simulate server compaction+refine: 2 DELs of old rules, 2 ADDs of new rules
    const multiOpPatch = 'DEL\ndelete\nOld spam rule\nDEL\narchive\nOld newsletter rule\nADD\ndelete\nNew spam rule v2\nADD\narchive\nNew newsletter rule v2';
    llm.sendChat.mockResolvedValueOnce(textAnswer(`{"patch":${JSON.stringify(multiOpPatch)}}`));
    llm.processJSONResponse.mockReturnValueOnce({ patch: multiOpPatch });

    // Real patchApplier is mocked — simulate each op being applied in sequence,
    // returning different content at each step. We verify it's called once (the
    // autoUpdateUserPrompt module delegates the entire patch to applyActionPatch).
    patchApplier.applyActionPatch.mockReturnValueOnce('# fully updated content after all 4 ops');

    await autoUpdateUserPromptOnTag(300, 'reply', { source: 'test' });

    // applyActionPatch called once with the full multi-op patch text
    expect(patchApplier.applyActionPatch).toHaveBeenCalledTimes(1);
    expect(patchApplier.applyActionPatch).toHaveBeenCalledWith('# base content', multiOpPatch, expect.any(Function));
    // Result persisted
    expect(committed()).toEqual(['# fully updated content after all 4 ops']);
  });

  // -------------------------------------------------------------------------
  // (c) Malformed assistant response (prose, not JSON) → no write, no throw
  // -------------------------------------------------------------------------

  it('(c) malformed assistant response (prose) → no write to storage, no throw', async () => {
    idb.get.mockImplementation(async (key) => {
      if (key.startsWith('summary:')) {
        return { [key]: { blurb: 'b', subject: 's', fromSender: 'user@example.com', todos: '' } };
      }
      if (key.startsWith('action:orig:')) return { [key]: 'archive' };
      if (key.startsWith('action:userprompt:')) return { [key]: '' };
      return {};
    });
    globalThis.browser.storage.local.get.mockResolvedValue({});
    actionText.mockResolvedValue('# base content');

    // Backend returns prose instead of JSON
    llm.sendChat.mockResolvedValueOnce(textAnswer('I think you should archive emails from newsletters.'));
    // processJSONResponse returns null for non-JSON input
    llm.processJSONResponse.mockReturnValueOnce(null);

    await expect(autoUpdateUserPromptOnTag(400, 'reply', { source: 'test' })).resolves.not.toThrow();

    expect(patchApplier.applyActionPatch).not.toHaveBeenCalled();
    expect(host.writes).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // (d) Empty patch → no write, no throw
  // -------------------------------------------------------------------------

  it('(d) empty patch {"patch":""} → no write to storage, no throw', async () => {
    idb.get.mockImplementation(async (key) => {
      if (key.startsWith('summary:')) {
        return { [key]: { blurb: 'b', subject: 's', fromSender: 'user@example.com', todos: '' } };
      }
      if (key.startsWith('action:orig:')) return { [key]: 'archive' };
      if (key.startsWith('action:userprompt:')) return { [key]: '' };
      return {};
    });
    globalThis.browser.storage.local.get.mockResolvedValue({});
    actionText.mockResolvedValue('# base content');

    // Backend returns a well-formed JSON but with an empty patch string
    llm.sendChat.mockResolvedValueOnce(textAnswer('{"patch":""}'));
    llm.processJSONResponse.mockReturnValueOnce({ patch: '' });

    await expect(autoUpdateUserPromptOnTag(500, 'reply', { source: 'test' })).resolves.not.toThrow();

    // patchText.trim() is "" → early return before applyActionPatch
    expect(patchApplier.applyActionPatch).not.toHaveBeenCalled();
    expect(host.writes).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // (e) Patch with a DEL that matches nothing → no partial write
  //
  // The server dry-runs ops before sending, so in practice a DEL for a
  // non-existent rule should not reach the client. This test pins the
  // client-side failure mode: applyActionPatch returns null → the whole patch
  // is aborted and storage is NOT written (no partial state).
  // -------------------------------------------------------------------------

  it('(e) patch whose DEL matches nothing → applyActionPatch returns null → no partial write', async () => {
    idb.get.mockImplementation(async (key) => {
      if (key.startsWith('summary:')) {
        return { [key]: { blurb: 'b', subject: 's', fromSender: 'user@example.com', todos: '' } };
      }
      if (key.startsWith('action:orig:')) return { [key]: 'archive' };
      if (key.startsWith('action:userprompt:')) return { [key]: '' };
      return {};
    });
    globalThis.browser.storage.local.get.mockResolvedValue({});
    actionText.mockResolvedValue('# base content');

    const badPatch = 'DEL\ndelete\nRule that does not exist locally';
    llm.sendChat.mockResolvedValueOnce(textAnswer(`{"patch":${JSON.stringify(badPatch)}}`));
    llm.processJSONResponse.mockReturnValueOnce({ patch: badPatch });
    // Simulate strict client applier: DEL for non-existent rule → null (whole patch fails)
    patchApplier.applyActionPatch.mockReturnValueOnce(null);

    await expect(autoUpdateUserPromptOnTag(600, 'reply', { source: 'test' })).resolves.not.toThrow();

    // applyActionPatch was called (patch text was valid JSON with non-empty patch)
    expect(patchApplier.applyActionPatch).toHaveBeenCalledTimes(1);
    // But nothing was saved — no partial write
    expect(host.writes).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Integration: multi-op combined patch through the REAL applier
//
// The tests above mock patchApplier. This separate block uses vi.importActual
// to obtain the real applyActionPatch and routes the mock to it, so we can
// assert the exact post-patch document content rather than just that the mock
// was called with the right arguments.
// ---------------------------------------------------------------------------

describe('autoUpdateUserPromptOnTag — integration with real patchApplier', async () => {
  // Load the real module (utils.js will use our mock, which includes normalizeUnicode)
  const { applyActionPatch: realApplyActionPatch } =
    await vi.importActual('../agent/modules/patchApplier.js');

  // Four-section fixture with generic placeholder content only.
  // Section headers use the exact format the real applier requires.
  const FIXTURE_DOC = [
    '# Emails to be marked as `delete` (DO NOT EDIT/DELETE THIS SECTION HEADER)',
    '- Newsletters from domain.com about weekly deals.',
    '- Promotional emails from store.example.com.',
    '',
    '# Emails to be marked as `archive` (DO NOT EDIT/DELETE THIS SECTION HEADER)',
    '- Automated reports from system@company.com.',
    '- Status updates from status.org.com.',
    '',
    '# Emails to be marked as `reply` (DO NOT EDIT/DELETE THIS SECTION HEADER)',
    '- Inquiries from contact@example.com requiring a response.',
    '',
    '# Emails to be marked as `none` (DO NOT EDIT/DELETE THIS SECTION HEADER)',
    '- Internal memos from team@org.com.',
  ].join('\n');

  // Combined server patch: 2 DELs (one from delete section, one from archive) +
  // 2 ADDs (replacements in the same sections). Simulates a server compaction + new rule.
  // DEL texts match the fixture lines exactly (after normalizeContent stripping).
  const COMBINED_PATCH = [
    'DEL',
    'delete',
    'Newsletters from domain.com about weekly deals.',
    'DEL',
    'archive',
    'Automated reports from system@company.com.',
    'ADD',
    'delete',
    'Merged rule for domain.com and example.com weekly content.',
    'ADD',
    'archive',
    'Merged automated notifications from company.com.',
  ].join('\n');

  // Expected doc after all 4 ops applied in order by the real applier.
  // The real applier inserts ADDs at the end of the target section.
  const EXPECTED_DOC = [
    '# Emails to be marked as `delete` (DO NOT EDIT/DELETE THIS SECTION HEADER)',
    '- Promotional emails from store.example.com.',
    '- Merged rule for domain.com and example.com weekly content.',
    '',
    '# Emails to be marked as `archive` (DO NOT EDIT/DELETE THIS SECTION HEADER)',
    '- Status updates from status.org.com.',
    '- Merged automated notifications from company.com.',
    '',
    '# Emails to be marked as `reply` (DO NOT EDIT/DELETE THIS SECTION HEADER)',
    '- Inquiries from contact@example.com requiring a response.',
    '',
    '# Emails to be marked as `none` (DO NOT EDIT/DELETE THIS SECTION HEADER)',
    '- Internal memos from team@org.com.',
  ].join('\n');

  beforeEach(() => {
    vi.clearAllMocks();
    // Route the mock to the real implementation for all tests in this block.
    patchApplier.applyActionPatch.mockImplementation(realApplyActionPatch);
  });

  it('(f) 2 DELs + 2 ADDs across two sections persisted by the real strict applier', async () => {
    idb.get.mockImplementation(async (key) => {
      if (key.startsWith('summary:')) {
        return { [key]: { blurb: 'b', subject: 's', fromSender: 'user@example.com', todos: '' } };
      }
      if (key.startsWith('action:orig:')) return { [key]: 'archive' };
      if (key.startsWith('action:userprompt:')) return { [key]: '' };
      return {};
    });
    globalThis.browser.storage.local.get.mockResolvedValue({});

    actionText.mockResolvedValue(FIXTURE_DOC);

    llm.sendChat.mockResolvedValueOnce(textAnswer(JSON.stringify({ patch: COMBINED_PATCH })));
    llm.processJSONResponse.mockReturnValueOnce({ patch: COMBINED_PATCH });

    await autoUpdateUserPromptOnTag(700, 'reply', { source: 'test' });

    // The real applier must have been called and succeeded (not null).
    expect(patchApplier.applyActionPatch).toHaveBeenCalledTimes(1);
    expect(patchApplier.applyActionPatch).toHaveBeenCalledWith(FIXTURE_DOC, COMBINED_PATCH, expect.any(Function));

    // The persisted doc must equal the exact expected post-patch document.
    expect(committed()).toEqual([EXPECTED_DOC]);
  });
});

// ---------------------------------------------------------------------------
// compactActionRulesNow tests
// ---------------------------------------------------------------------------

describe('compactActionRulesNow', () => {
  // Shared fixture
  const COMPACT_DOC = [
    '# Emails to be marked as `delete` (DO NOT EDIT/DELETE THIS SECTION HEADER)',
    '- Newsletters from domain.com.',
    '- Promos from store.example.com.',
    '',
    '# Emails to be marked as `archive` (DO NOT EDIT/DELETE THIS SECTION HEADER)',
    '- Reports from system@company.com.',
  ].join('\n');

  const COMPACT_PATCH = [
    'DEL',
    'delete',
    'Newsletters from domain.com.',
    'DEL',
    'delete',
    'Promos from store.example.com.',
    'ADD',
    'delete',
    'Merged newsletters and promos from domain.com and store.example.com.',
  ].join('\n');

  beforeEach(() => {
    vi.clearAllMocks();
    // Default: storage returns empty action_config (defaults apply)
    globalThis.browser.storage.local.get.mockResolvedValue({});
  });

  // (a) sends action_compact_only: true + both thresholds + current md
  it('(a) sends action_compact_only:true, both thresholds and current_user_action_md to backend', async () => {
    actionText.mockResolvedValue(COMPACT_DOC);
    llm.sendChat.mockResolvedValueOnce(textAnswer('{"patch":""}'));
    llm.processJSONResponse.mockReturnValueOnce({ patch: '' });

    await compactActionRulesNow();

    expect(llm.sendChat).toHaveBeenCalledTimes(1);
    expect(llm.sendChat.mock.calls[0][1]).toEqual({ privacyReader: llm.FENCED_JSON_READER });
    const msgs = llm.sendChat.mock.calls[0][0];
    expect(Array.isArray(msgs)).toBe(true);
    const sysMsg = msgs[0];
    expect(sysMsg.content).toBe('system_prompt_action_refine');
    expect(sysMsg.action_compact_only).toBe(true);
    expect(sysMsg.action_compact_threshold).toBe(200);
    expect(sysMsg.action_compact_threshold_chars).toBe(32000);
    expect(plain(sysMsg.current_user_action_md)).toBe(COMPACT_DOC);
  });

  // (a) sends custom thresholds when stored in config
  it('(a) sends custom thresholds from stored action_config', async () => {
    globalThis.browser.storage.local.get.mockImplementation(async (key) => {
      if ([].concat(key).includes('user_prompts:action_config')) {
        return { 'user_prompts:action_config': { compact_threshold: 300, compact_threshold_chars: 40000 } };
      }
      return {};
    });
    actionText.mockResolvedValue(COMPACT_DOC);
    llm.sendChat.mockResolvedValueOnce(textAnswer('{"patch":""}'));
    llm.processJSONResponse.mockReturnValueOnce({ patch: '' });

    await compactActionRulesNow();

    const sysMsg = llm.sendChat.mock.calls[0][0][0];
    expect(sysMsg.action_compact_threshold).toBe(300);
    expect(sysMsg.action_compact_threshold_chars).toBe(40000);
  });

  // (a) a failed action_config read sends the current defaults, not the legacy 100 / 16,000
  it('(a) sends the current default thresholds when reading action_config fails', async () => {
    globalThis.browser.storage.local.get.mockImplementation(async (key) => {
      if ([].concat(key).includes('user_prompts:action_config')) throw new Error('synthetic storage failure');
      return {};
    });
    actionText.mockResolvedValue(COMPACT_DOC);
    llm.sendChat.mockResolvedValueOnce(textAnswer('{"patch":""}'));
    llm.processJSONResponse.mockReturnValueOnce({ patch: '' });

    await compactActionRulesNow();

    expect(llm.sendChat).toHaveBeenCalledTimes(1);
    const sysMsg = llm.sendChat.mock.calls[0][0][0];
    expect(sysMsg.action_compact_threshold).toBe(200);
    expect(sysMsg.action_compact_threshold_chars).toBe(32000);
  });

  // (b) applies returned multi-op patch and persists
  it('(b) applies returned multi-op patch and persists; applied count = number of DEL+ADD ops', async () => {
    actionText.mockResolvedValue(COMPACT_DOC);
    llm.sendChat.mockResolvedValueOnce(textAnswer(JSON.stringify({ patch: COMPACT_PATCH })));
    llm.processJSONResponse.mockReturnValueOnce({ patch: COMPACT_PATCH });
    patchApplier.applyActionPatch.mockReturnValueOnce('# updated compact doc');

    const result = await compactActionRulesNow();

    expect(patchApplier.applyActionPatch).toHaveBeenCalledWith(COMPACT_DOC, COMPACT_PATCH, expect.any(Function));
    expect(committed()).toEqual(['# updated compact doc']);
    expect(result).toEqual({ ok: true, applied: 3 }); // 2 DEL + 1 ADD = 3 ops

    // Pin: success path fires user-action-prompt-updated notification
    // The source module sends: { command: evt, key: "user_prompts:user_action.md", source: "compact-now" }
    // where evt = SETTINGS.events.userActionPromptUpdated || "user-action-prompt-updated".
    // The SETTINGS mock in this file has no .events property, so the fallback literal is used.
    expect(globalThis.browser.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'user-action-prompt-updated' })
    );
  });

  // (c) empty patch → no write, applied:0
  it('(c) empty patch {"patch":""} → no write to storage, applied:0', async () => {
    actionText.mockResolvedValue(COMPACT_DOC);
    llm.sendChat.mockResolvedValueOnce(textAnswer('{"patch":""}'));
    llm.processJSONResponse.mockReturnValueOnce({ patch: '' });

    const result = await compactActionRulesNow();

    expect(patchApplier.applyActionPatch).not.toHaveBeenCalled();
    expect(host.writes).toEqual([]);
    // reason is additive: empty string when the backend attaches no code
    expect(result).toEqual({ ok: true, applied: 0, reason: "" });
  });

  // (d) the rules change during the backend call → dropped, the user told
  it('(d) rules changed during backend call → nothing saved, ok:false reason:"drift"', async () => {
    actionText.mockResolvedValue(COMPACT_DOC);
    llm.sendChat.mockImplementationOnce(async () => {
      host.move();
      return textAnswer(JSON.stringify({ patch: COMPACT_PATCH }));
    });
    llm.processJSONResponse.mockReturnValueOnce({ patch: COMPACT_PATCH });

    const result = await compactActionRulesNow();

    expect(committed()).toEqual([]);
    expect(result).toEqual({ ok: false, reason: 'drift' });
  });

  // skips when user_action.md is empty
  it('returns {ok:true,applied:0} without calling backend when user_action.md is empty', async () => {
    actionText.mockResolvedValue('');

    const result = await compactActionRulesNow();

    expect(llm.sendChat).not.toHaveBeenCalled();
    expect(result).toEqual({ ok: true, applied: 0 });
  });
});

// R32: a tag update or a Compact reads the action rules in one hold of the prompt semaphore and writes in
// another, holding nothing across its backend call; a write whose rules changed since its read is dropped.
describe('the action rules writers (DS-AI)', () => {
  const RULES = '# My action rules';
  const writers = {
    'a tag update': () => autoUpdateUserPromptOnTag(123, 'reply', { source: 'test' }),
    'a Compact': () => compactActionRulesNow(),
  };

  beforeEach(() => {
    idb.get.mockImplementation(async (key) => {
      if (key.startsWith('summary:')) return { [key]: { blurb: 'b', subject: 's', fromSender: 'f', todos: '' } };
      if (key.startsWith('action:orig:')) return { [key]: 'archive' };
      if (key.startsWith('action:userprompt:')) return { [key]: '' };
      return {};
    });
    actionText.mockResolvedValue(RULES);
    llm.processJSONResponse.mockImplementation((text) => JSON.parse(text));
    patchApplier.applyActionPatch.mockImplementation((base) => `${base}\n- Patched`);
  });

  it.each(Object.keys(writers))('%s saves its patch with the change its read returned, holding nothing during the backend call', async (name) => {
    llm.sendChat.mockImplementation(async () => {
      expect(host.holder).toBeNull();
      return textAnswer('{"patch":"ADD\\nsomething"}');
    });

    await writers[name]();

    expect(committed()).toEqual([`${RULES}\n- Patched`]);
    expect(host.writes[0].change).toBe('change 0');
    expect(host.acquires).toHaveLength(2);
    expect(host.holder).toBeNull();
  });

  it.each(Object.keys(writers))('%s saves nothing when the action rules change during its backend call', async (name) => {
    llm.sendChat.mockImplementation(async () => {
      host.move();
      return textAnswer('{"patch":"ADD\\nsomething"}');
    });

    await writers[name]();

    expect(committed()).toEqual([]);
  });

  it('every tag update of a bulk tagging runs and is saved, each reading what the one before saved', async () => {
    let stored = RULES;
    actionText.mockImplementation(async () => stored);
    host.saved = async (message) => {
      savedTexts.push(message.content);
      stored = message.content;
    };
    llm.sendChat.mockResolvedValue(textAnswer('{"patch":"ADD\\nsomething"}'));

    await Promise.all([1, 2, 3].map((id) => autoUpdateUserPromptOnTag(id, 'reply', { source: 'context-menu' })));

    expect(committed()).toEqual([`${RULES}\n- Patched`, `${RULES}\n- Patched\n- Patched`, `${RULES}\n- Patched\n- Patched\n- Patched`]);
  });
});

// Stored action rules and the model's encoded patch. The rules are sent with their own entries, so a value in a rule
// stored with the value written out (before values were kept as ids, or typed by hand) reaches the model as an id, and
// the patch names it so. A patch line matches a rule as a person reads it: a DEL, or a duplicate ADD, naming a value by
// its id finds the rule holding the value written out, and the other way round.
describe('an action patch matches each rule as a person reads it', async () => {
  const { applyActionPatch: realApplyActionPatch } = await vi.importActual('../agent/modules/patchApplier.js');
  const CODE = { kind: 'CODE', id: 'a1b2c3d4e5', value: '482193' };
  const HEADER = (type) => `# Emails to be marked as \`${type}\` (DO NOT EDIT/DELETE THIS SECTION HEADER)`;
  const rules = (...lines) => [HEADER('delete'), ...lines, '', HEADER('archive'), '- Reports from system@example.com.'].join('\n');
  const writers = {
    'a tag update': () => autoUpdateUserPromptOnTag(123, 'reply', { source: 'test' }),
    'a Compact': () => compactActionRulesNow(),
  };

  /** The model's answer: `patch` in its stored form (ids in place) with the entries of its ids. */
  function answers(patch, values = [CODE]) {
    const text = JSON.stringify({ patch });
    llm.sendChat.mockResolvedValueOnce({ assistant: text, assistant_encoded: { text, values } });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    patchApplier.applyActionPatch.mockImplementation(realApplyActionPatch);
    llm.processJSONResponse.mockImplementation((text) => JSON.parse(text));
    idb.get.mockImplementation(async (key) => {
      if (key.startsWith('summary:')) return { [key]: { blurb: 'b', subject: 's', fromSender: 'f', todos: '' } };
      if (key.startsWith('action:orig:')) return { [key]: 'archive' };
      if (key.startsWith('action:userprompt:')) return { [key]: '' };
      return {};
    });
    globalThis.browser.storage.local.get.mockResolvedValue({});
  });

  it.each(Object.keys(writers))('%s removes a rule stored with its value written out when the patch names the value by its id', async (name) => {
    actionText.mockResolvedValue(rules('- Mail quoting door code 482193.', '- Promos from store.example.com.'));
    host.values = async () => [];
    answers('DEL\ndelete\nMail quoting door code [CODE_a1b2c3d4e5].');

    await writers[name]();

    expect(committed()).toEqual([rules('- Promos from store.example.com.')]);
  });

  it.each(Object.keys(writers))('%s removes a rule stored with its id when the patch writes the value out', async (name) => {
    actionText.mockResolvedValue(rules('- Mail quoting door code [CODE_a1b2c3d4e5].', '- Promos from store.example.com.'));
    host.values = async (field) => (field === 'action' ? [CODE] : undefined);
    answers('DEL\ndelete\nMail quoting door code 482193.', []);

    await writers[name]();

    expect(committed()).toEqual([rules('- Promos from store.example.com.')]);
  });

  it.each(Object.keys(writers))('%s adds no second copy of a rule stored with its value written out when the patch adds it by its id', async (name) => {
    actionText.mockResolvedValue(rules('- Mail quoting door code 482193.'));
    host.values = async () => [];
    answers('ADD\ndelete\nMail quoting door code [CODE_a1b2c3d4e5].\nADD\narchive\nInvoices from billing.example.com.');

    await writers[name]();

    expect(committed()).toEqual([[HEADER('delete'), '- Mail quoting door code 482193.', '', HEADER('archive'), '- Reports from system@example.com.', '- Invoices from billing.example.com.'].join('\n')]);
  });

  it.each(Object.keys(writers))('%s adds a new rule as the model wrote it: its id kept in the text, its entry saved beside it', async (name) => {
    actionText.mockResolvedValue(rules('- Promos from store.example.com.'));
    host.values = async () => [];
    answers('ADD\ndelete\nMail quoting door code [CODE_a1b2c3d4e5].');
    const writes = [];
    host.saved = async (message) => { writes.push(message); };

    await writers[name]();

    expect(writes.map((write) => write.content)).toEqual([rules('- Promos from store.example.com.', '- Mail quoting door code [CODE_a1b2c3d4e5].')]);
    expect(writes[0].values).toEqual([CODE]);
  });

  it.each(Object.keys(writers))('%s adds no second copy of a rule stored with its id when the patch adds the value written out', async (name) => {
    actionText.mockResolvedValue(rules('- Mail quoting door code [CODE_a1b2c3d4e5].'));
    host.values = async (field) => (field === 'action' ? [CODE] : undefined);
    answers('ADD\ndelete\nMail quoting door code 482193.\nADD\narchive\nInvoices from billing.example.com.', []);

    await writers[name]();

    expect(committed()).toEqual([[HEADER('delete'), '- Mail quoting door code [CODE_a1b2c3d4e5].', '', HEADER('archive'), '- Reports from system@example.com.', '- Invoices from billing.example.com.'].join('\n')]);
  });

  it.each(Object.keys(writers))('%s still finds no rule for a DEL whose value no rule holds, and saves nothing (control)', async (name) => {
    actionText.mockResolvedValue(rules('- Mail quoting door code 771234.'));
    host.values = async () => [];
    answers('DEL\ndelete\nMail quoting door code [CODE_a1b2c3d4e5].');

    await writers[name]();

    expect(committed()).toEqual([]);
  });
});
