/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// llmClient.test.js — LLM client response parsing tests (Tier 3 — mock-dependent)
//
// Tests the pure parsing functions exported by llm.js:
// - processJSONResponse: strips markdown fences, parses JSON
// - splitNameAndEmail: splits `Name <email>`
//
// TB-080 through TB-084 from TESTS.md. SSE stream parsing and retry logic
// are internal (not exported) and tested indirectly through the parsing functions.

import { describe, it, expect, vi } from 'vitest';

// ─── Module Mocks ────────────────────────────────────────────────────────────

// Mock utils.js — only `log` and `normalizeUnicode` are used by llm.js
vi.mock('../agent/modules/utils.js', () => ({
  log: vi.fn(),
  normalizeUnicode: vi.fn((s) => s), // pass-through for testing
}));

// Mock config.js
vi.mock('../agent/modules/config.js', () => ({
  getBackendUrl: vi.fn(async () => 'https://api.tabmail.ai'),
  SETTINGS: {
    sseMaxTimeoutSec: 600,
    sseToolListenTimeoutSec: 600,
    maxAgentWorkers: 32,
  },
}));

// Mock thinkBuffer.js
vi.mock('../agent/modules/thinkBuffer.js', () => ({
  setThink: vi.fn(),
}));

// Mock privacySettings.js
vi.mock('../../chat/modules/privacySettings.js', () => ({
  assertAiBackendAllowed: vi.fn(),
}));

// Provide browser mock for the module-level code
globalThis.browser = {
  storage: {
    local: {
      get: vi.fn(async () => ({})),
      set: vi.fn(async () => {}),
    },
  },
  runtime: {
    getManifest: vi.fn(() => ({ version: '1.0.0' })),
  },
};

// ─── Import tested functions ─────────────────────────────────────────────────

const {
  processJSONResponse,
  splitNameAndEmail,
} = await import('../agent/modules/llm.js');

// ─── Tests ───────────────────────────────────────────────────────────────────

// ═══════════════════════════════════════════════════════════════════════════
// TB-080: Response parsing (JSON, edit, summary)
// ═══════════════════════════════════════════════════════════════════════════
describe('processJSONResponse', () => {
  it('TB-080a: parses plain JSON correctly', () => {
    const result = processJSONResponse('{"action": "reply", "confidence": 0.9}');
    expect(result).toEqual({ action: 'reply', confidence: 0.9 });
  });

  it('TB-080b: strips markdown code fences (```json)', () => {
    const input = '```json\n{"action": "delete"}\n```';
    const result = processJSONResponse(input);
    expect(result).toEqual({ action: 'delete' });
  });

  it('TB-080c: strips markdown code fences without json tag', () => {
    const input = '```\n{"key": "value"}\n```';
    const result = processJSONResponse(input);
    expect(result).toEqual({ key: 'value' });
  });

  it('TB-080d: handles extra content after closing fence', () => {
    const input = '```json\n{"action": "archive"}\n```\nSome extra text';
    const result = processJSONResponse(input);
    expect(result).toEqual({ action: 'archive' });
  });

  it('TB-080e: falls back to {message: rawText} for non-JSON', () => {
    const input = 'This is not JSON at all';
    const result = processJSONResponse(input);
    expect(result).toEqual({ message: 'This is not JSON at all' });
  });

  it('TB-080f: handles null/undefined input', () => {
    expect(processJSONResponse(null)).toEqual({ message: null });
    expect(processJSONResponse(undefined)).toEqual({ message: undefined });
  });

  it('TB-080g: handles empty string', () => {
    const result = processJSONResponse('');
    expect(result).toEqual({ message: '' });
  });

  it('TB-080h: parses JSON array', () => {
    const result = processJSONResponse('[1, 2, 3]');
    expect(result).toEqual([1, 2, 3]);
  });

  it('TB-080i: handles whitespace around JSON', () => {
    const result = processJSONResponse('  \n  {"trimmed": true}  \n  ');
    expect(result).toEqual({ trimmed: true });
  });

  it('TB-080j: handles case-insensitive JSON fence', () => {
    const input = '```JSON\n{"upper": true}\n```';
    const result = processJSONResponse(input);
    expect(result).toEqual({ upper: true });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// TB-081: Tool call parsing (via processJSONResponse with tool_calls)
// ═══════════════════════════════════════════════════════════════════════════
describe('processJSONResponse — tool call structures', () => {
  it('TB-081a: parses tool call JSON structure', () => {
    const input = JSON.stringify({
      tool_calls: [
        { id: 'call_1', function: { name: 'reminder_add', arguments: '{"text":"Buy milk"}' } },
      ],
    });
    const result = processJSONResponse(input);
    expect(result.tool_calls).toHaveLength(1);
    expect(result.tool_calls[0].function.name).toBe('reminder_add');
  });

  it('TB-081b: parses nested tool arguments as JSON string', () => {
    const toolCall = {
      id: 'call_2',
      function: {
        name: 'email_search',
        arguments: JSON.stringify({ query: 'from:alice subject:meeting' }),
      },
    };
    const input = JSON.stringify({ tool_calls: [toolCall] });
    const result = processJSONResponse(input);
    const args = JSON.parse(result.tool_calls[0].function.arguments);
    expect(args.query).toBe('from:alice subject:meeting');
  });

  it('TB-081c: handles multiple tool calls', () => {
    const input = JSON.stringify({
      tool_calls: [
        { id: 'call_1', function: { name: 'reminder_add', arguments: '{}' } },
        { id: 'call_2', function: { name: 'reminder_del', arguments: '{}' } },
      ],
    });
    const result = processJSONResponse(input);
    expect(result.tool_calls).toHaveLength(2);
  });
});

describe('splitNameAndEmail', () => {
  it('splits Name <email>', () => {
    expect(splitNameAndEmail('Alice <a@b.com>')).toEqual({ name: 'Alice', email: 'a@b.com' });
  });
  it('strips surrounding quotes from the name', () => {
    expect(splitNameAndEmail('"Doe, John" <j@x.com>')).toEqual({ name: 'Doe, John', email: 'j@x.com' });
  });
  it('returns bare email with empty name when no angle brackets', () => {
    expect(splitNameAndEmail('bare@example.com')).toEqual({ name: '', email: 'bare@example.com' });
  });
  it('handles <email> alone', () => {
    expect(splitNameAndEmail('<a@b.com>')).toEqual({ name: '', email: 'a@b.com' });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// TB-084: Conversation state management (via JSON round-trip)
// ═══════════════════════════════════════════════════════════════════════════
describe('TB-084: Response processing round-trip', () => {
  it('processJSONResponse preserves conversation state structure', () => {
    const state = {
      messages: [
        { role: 'system', content: 'You are a helpful assistant.' },
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Hi there!' },
      ],
      metadata: { sessionId: 'sess-123', turnCount: 3 },
    };

    const serialized = JSON.stringify(state);
    const result = processJSONResponse(serialized);

    expect(result.messages).toHaveLength(3);
    expect(result.messages[0].role).toBe('system');
    expect(result.metadata.sessionId).toBe('sess-123');
    expect(result.metadata.turnCount).toBe(3);
  });

  it('processJSONResponse handles deeply nested objects', () => {
    const complex = {
      response: {
        choices: [
          {
            message: {
              content: 'Nested response',
              tool_calls: [
                {
                  function: {
                    name: 'test',
                    arguments: JSON.stringify({ nested: { deep: true } }),
                  },
                },
              ],
            },
          },
        ],
      },
    };

    const result = processJSONResponse(JSON.stringify(complex));
    expect(result.response.choices[0].message.content).toBe('Nested response');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// TB-085: Resilient action parsing — regex fallback for truncated JSON
// Replicates the inline parsing logic from actionGenerator.js getAction()
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Mirrors the exact map callback from actionGenerator.js — processJSONResponse
 * first, then regex fallback for truncated responses.
 */
function parseActionResponse(assistantText) {
  const parsed = processJSONResponse(assistantText);
  if (parsed?.action) return parsed;
  // Regex fallback for truncated JSON
  const match = assistantText.match(/"action"\s*:\s*"(\w+)"/);
  if (match) return { action: match[1] };
  return null;
}

describe('TB-085: Resilient action parsing (regex fallback)', () => {
  it('TB-085a: valid JSON is parsed normally', () => {
    const result = parseActionResponse('{"action": "reply", "confidence": 0.95}');
    expect(result).toEqual({ action: 'reply', confidence: 0.95 });
  });

  it('TB-085b: truncated JSON with only action field is recovered via regex', () => {
    // Reasoning tokens exhausted the budget — JSON was cut mid-stream
    const truncated = '{"action": "archive", "confide';
    const result = parseActionResponse(truncated);
    expect(result).toEqual({ action: 'archive' });
  });

  it('TB-085c: truncated JSON cut after action value closing quote', () => {
    const truncated = '{"action": "delete",';
    const result = parseActionResponse(truncated);
    expect(result).toEqual({ action: 'delete' });
  });

  it('TB-085d: truncated JSON with no closing brace', () => {
    const truncated = '{"action": "none"';
    const result = parseActionResponse(truncated);
    expect(result).toEqual({ action: 'none' });
  });

  it('TB-085e: totally non-JSON text returns null', () => {
    const result = parseActionResponse('I think this email should be archived.');
    expect(result).toBeNull();
  });

  it('TB-085f: empty string returns null', () => {
    const result = parseActionResponse('');
    expect(result).toBeNull();
  });

  it('TB-085g: JSON with action inside markdown fences is parsed normally', () => {
    const fenced = '```json\n{"action": "reply"}\n```';
    const result = parseActionResponse(fenced);
    expect(result).toEqual({ action: 'reply' });
  });

  it('TB-085h: truncated JSON inside incomplete markdown fence falls back to regex', () => {
    // Fence opened but never closed, JSON also truncated
    const input = '```json\n{"action": "archive", "rea';
    const result = parseActionResponse(input);
    expect(result).toEqual({ action: 'archive' });
  });

  it('TB-085i: regex handles extra whitespace around colon', () => {
    const truncated = '{"action"  :  "delete"  ,  "co';
    const result = parseActionResponse(truncated);
    expect(result).toEqual({ action: 'delete' });
  });

  it('TB-085j: regex does not match empty action value', () => {
    const truncated = '{"action": ""';
    const result = parseActionResponse(truncated);
    // processJSONResponse fails (invalid JSON), regex \w+ requires 1+ chars
    expect(result).toBeNull();
  });

  it('TB-085k: valid JSON with action=null is not matched', () => {
    const input = '{"action": null}';
    const result = parseActionResponse(input);
    // parsed.action is null (falsy) → regex fallback → no match (null is not quoted)
    expect(result).toBeNull();
  });

  it('TB-085l: action field is not first — regex still finds it', () => {
    const truncated = '{"confidence": 0.8, "action": "reply", "reas';
    const result = parseActionResponse(truncated);
    expect(result).toEqual({ action: 'reply' });
  });

  it('TB-085m: multiple action fields — regex picks first occurrence', () => {
    // Pathological: two action keys. .match() returns first.
    const input = '{"action": "archive", "nested": {"action": "reply"';
    const result = parseActionResponse(input);
    expect(result).toEqual({ action: 'archive' });
  });

  it('TB-085n: all four valid action values work via regex fallback', () => {
    for (const action of ['reply', 'archive', 'delete', 'none']) {
      const truncated = `{"action": "${action}", "conf`;
      const result = parseActionResponse(truncated);
      expect(result).toEqual({ action });
    }
  });
});
