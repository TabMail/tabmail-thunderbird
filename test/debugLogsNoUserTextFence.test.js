/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A chat tool runs with its arguments restored on the device (hidden values written out), and the memory modules read
// stored AI text decoded. Their log lines can reach a debug log a user exports for support, so a log line names tools,
// fields, ids, operations, counts and lengths only: never a statement, an argument, a query, a title, a subject, a
// reminder's or a task's text, a contact, or what the user typed. Pinned on the source: every interpolation in a log
// call of these files is checked for a value that holds such text.

import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const dir = (rel) => fs.readdirSync(path.join(root, rel)).filter((f) => f.endsWith('.js')).map((f) => `${rel}/${f}`);
const FILES = [
  ...dir('chat/tools'),
  ...dir('chat/fsm'),
  'chat/modules/converse.js',
  'chat/modules/contacts.js',
  'chat/modules/idTranslator.js',
  'agent/modules/knowledgebase.js',
  'agent/modules/reminderBuilder.js',
  'agent/modules/proactiveCheckin.js',
  'agent/modules/taskExecutionCache.js',
  'agent/modules/chatHistoryQueue.js',
];

// Names that hold user or restored text in these files. A length, a key list or a type of one of them is fine.
const TEXT = ['statement', 'oldStatement', 'newEntry', 'entry', 'text', 'content', 'args', 'argsJson', 'processedArgs',
  'query', 'queryText', 'q', 'phrase', 'termsPreview', 'raw', 'title', 'titleFilter', 'subject', 'author', 'instruction',
  'userText', 'lastMessage', 'resolvedName', 'selectedEmail', 'organizer_email', 'email', 'value', 'innerHTML', 'textContent'];
// Interpolations that hold one of those names but print no text, each with its reason.
const ALLOWED = new Set([
  // Only id fields (unique_id, event_id, contact_id and the like) reach this line: the value is an id.
  'chat/modules/idTranslator.js: value',
  // A list of message ids.
  'chat/modules/idTranslator.js: JSON.stringify(processedArgs.unique_ids)',
  // A count of the knowledge base's lines.
  "agent/modules/knowledgebase.js: updatedKb.text.split('\\n').filter(l => l.trim()).length",
  // An id the model gave that is not a valid one.
  'chat/tools/email_archive.js: JSON.stringify(uniqueId)',
  'chat/tools/email_move_to_inbox.js: JSON.stringify(uniqueId)',
  'chat/tools/email_delete.js: JSON.stringify(\n              uniqueId\n            )',
  // Ids after translation.
  'chat/modules/idTranslator.js: JSON.stringify(translatedIds)',
  // A day's key and its date heading.
  'chat/tools/calendar_search.js: JSON.stringify(dayHeader)',
  'chat/tools/calendar_search.js: JSON.stringify(Object.keys(days))',
  'chat/tools/calendar_search.js: JSON.stringify(order)',
]);
const TEXT_NAME = new RegExp(`(?<![\\w$])(?:${TEXT.join('|')})(?![\\w$])`);
const SAFE_USE = /(?:[\w$.?]+(?:\([^()]*\))?|\([^()]*\))\.length\b|Object\.keys\((?:[^()]|\([^()]*\))*\)|typeof\s+[\w$.?]+|[\w$.?]+\.(?:uniqueId|messageId|id)\b/g;

// Every log call's interpolations, as `file:line: expression`. A call's template is read whole, across lines.
function interpolations() {
  const found = [];
  for (const file of FILES) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    for (const call of source.matchAll(/(?:(?<![\w$.])log|console\.(?:log|warn|error|info|debug))\(\s*`((?:[^`\\]|\\.)*)`/g)) {
      const line = source.slice(0, call.index).split('\n').length;
      for (const [, expr] of call[1].matchAll(/\$\{((?:[^{}]|\{[^{}]*\})*)\}/g)) found.push({ where: `${file}:${line}`, expr });
    }
  }
  return found;
}

// A preview of any value (a slice, a substring, a JSON dump) is text, whatever the value is called.
const PREVIEW = /\.(?:slice|substring|substr)\(|JSON\.stringify\(/;
const holdsText = (expr) => {
  const rest = expr.replace(SAFE_USE, '');
  return TEXT_NAME.test(rest) || PREVIEW.test(rest);
};

describe('tool and memory logs carry no user text', () => {
  const all = interpolations();

  it('reads the log calls of every file it checks', () => {
    for (const file of FILES) expect(fs.existsSync(path.join(root, file)), file).toBe(true);
    expect(FILES.length).toBeGreaterThan(40);
    // Non-vacuous: the scan sees the log lines of the files, including ones it must let through.
    expect(all.length).toBeGreaterThan(300);
    expect(all.some(({ expr }) => /\.length$/.test(expr.trim()))).toBe(true);
  });

  it('interpolates no value that holds a statement, an argument, a query, a title, a subject or other text', () => {
    const offending = all
      .filter(({ where, expr }) => !ALLOWED.has(`${where.replace(/:\d+$/, '')}: ${expr.trim()}`))
      .filter(({ expr }) => holdsText(expr))
      .map(({ where, expr }) => `${where}: ${expr.trim()}`);
    expect(offending).toEqual([]);
  });

  it('would catch each shape of a text log (control)', () => {
    for (const expr of ['statement.slice(0, 140)', 'JSON.stringify(args)', 'args.from_date', 'item.title', 'reminder.content.slice(0, 80)',
      'task.instruction.slice(0, 80)', 'userText.substring(0, 50)', '(phrase||\'\').slice(0,80)',
      'String(rawQuery||"").slice(0,80)', 'JSON.stringify(result).substring(0, 200)', 'result.substring(0, 200)']) {
      expect(holdsText(expr), expr).toBe(true);
    }
    for (const expr of ['statement.length', 'Object.keys(args)', 'Object.keys(args || {}).join(",")', '(it.title || "").length', 'typeof value', 'args?.event_id?.length', 'callId', 'effectiveValue', 'email.uniqueId || "unknown"']) {
      expect(holdsText(expr), expr).toBe(false);
    }
  });
});
