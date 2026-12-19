/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A chat tool runs with its arguments restored on the device (hidden values written out), and the memory modules read
// stored AI text decoded. Their log lines can reach a debug log a user exports for support (error lines always), so a
// log line names tools, fields, ids, operations, counts and lengths only: never a statement, an argument, a query, a
// title, a subject, a recipient, a request, a reminder's or a task's text, a contact, what the user typed, or a tool's
// error text. Pinned on the source: every log call in these files is read whole (all its arguments, across lines), its
// string text is set aside, and the code left (interpolations, concatenated values, dumped objects) is checked for a
// value that holds such text.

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
  'query', 'queryText', 'rawQuery', 'searchString', 'q', 'phrase', 'termsPreview', 'raw', 'title', 'titleFilter',
  'subject', 'emailSubject', 'author', 'instruction', 'request', 'userText', 'lastMessage', 'resolvedName',
  'selectedEmail', 'organizer_email', 'email', 'ccFormatted', 'bccFormatted', 'recipientsFormatted', 'fmt', 'url',
  'value', 'innerHTML', 'textContent', 'blurbPreview', 'todosPreview', 'start_iso', 'startIso', 'timeInput',
  'rawDays', 'rawDate', 'rawTime', 'dueDate', 'dueTime', 'timestamp',
  // A tool's error message for the model quotes what it was asked for.
  'errorMsg', 'errMsg', 'reason', 'failReason', 'recurrenceError', 'idRefError'];
const TEXT_NAME = new RegExp(`(?<![\\w$])(?:${TEXT.join('|')})(?![\\w$])`);
// A tool's error text quotes what it was asked for.
const ERROR_FIELD = /\.error\b/;
// A preview of any value (a slice, a substring, a JSON dump) is text, whatever the value is called.
const PREVIEW = /\.(?:slice|substring|substr)\(|JSON\.stringify\(/;
// What may be logged of a text-holding value: its length, its keys, its type, its id, a URL's host.
const SAFE_USE = /[\w$.?]*\((?:[^()]|\([^()]*\))*\)\.length\b|[\w$.?]+\.length\b|Object\.keys\((?:[^()]|\([^()]*\))*\)|typeof\s+[\w$.?]+|[\w$.?]+\.(?:uniqueId|messageId|id)\b|hostOf\([\w$.]*\)|Boolean\([\w$.?]*\)/g;
const holdsText = (code) => {
  const rest = code.replace(SAFE_USE, '');
  return TEXT_NAME.test(rest) || ERROR_FIELD.test(rest) || PREVIEW.test(rest);
};

// Calls that hold one of those shapes but print no text, each found by a piece of its own text, with its reason.
const ALLOWED = [
  // Only id fields (unique_id, event_id, contact_id and the like) reach this line: the value is an id.
  ['chat/modules/idTranslator.js', 'Processing object field: ${key} = ${value}'],
  // Message ids.
  ['chat/modules/idTranslator.js', 'unique_ids array: ${JSON.stringify(processedArgs.unique_ids)}'],
  ['chat/modules/idTranslator.js', 'JSON.stringify(translatedIds)'],
  // An id the model gave that is not a valid one.
  ['chat/tools/email_archive.js', 'JSON.stringify(uniqueId)'],
  ['chat/tools/email_move_to_inbox.js', 'JSON.stringify(uniqueId)'],
  ['chat/tools/email_delete.js', 'Invalid unique_id'],
  // A count of the knowledge base's lines.
  ['agent/modules/knowledgebase.js', "updatedKb.text.split('\\n').filter(l => l.trim()).length"],
  // A day's key and its date heading.
  ['chat/tools/calendar_search.js', 'JSON.stringify(dayHeader)'],
  ['chat/tools/calendar_search.js', 'JSON.stringify(Object.keys(days))'],
  ['chat/tools/calendar_search.js', 'JSON.stringify(order)'],
];

// The code of a call's arguments: everything but string text (a template's interpolations are code). `start` is the
// index just past the call's `(`; returns the code and the index of its `)`.
function argumentCode(source, start) {
  let code = '';
  let depth = 0;
  const templates = []; // brace depth at which each open template's interpolation resumes the template
  let i = start;
  let mode = 'code';
  for (; i < source.length; i += 1) {
    const c = source[i];
    if (mode === "'" || mode === '"') {
      if (c === '\\') i += 1;
      else if (c === mode) { mode = 'code'; code += ' '; }
      continue;
    }
    if (mode === '`') {
      if (c === '\\') i += 1;
      else if (c === '`') { mode = 'code'; code += ' '; }
      else if (c === '$' && source[i + 1] === '{') { templates.push(depth); depth += 1; i += 1; mode = 'code'; code += ' '; }
      continue;
    }
    if (c === "'" || c === '"' || c === '`') { mode = c; continue; }
    if (c === '/' && source[i + 1] === '/') { i = source.indexOf('\n', i); continue; }
    if (c === '{' || c === '(' || c === '[') depth += 1;
    if (c === '}' || c === ')' || c === ']') {
      if (c === '}' && templates.length > 0 && templates[templates.length - 1] === depth - 1) {
        templates.pop(); depth -= 1; mode = '`'; code += ' '; continue;
      }
      if (depth === 0) return { code, end: i };
      depth -= 1;
    }
    code += c;
  }
  return { code, end: i };
}

// Every log call in a file: its line, its whole text and the code of its arguments.
function logCalls(source) {
  const calls = [];
  for (const start of source.matchAll(/(?:(?<![\w$.])log|console\.(?:log|warn|error|info|debug))\(/g)) {
    const open = start.index + start[0].length;
    const { code, end } = argumentCode(source, open);
    calls.push({ line: source.slice(0, start.index).split('\n').length, text: source.slice(start.index, end + 1), code });
  }
  return calls;
}

describe('tool and memory logs carry no user text', () => {
  const calls = FILES.flatMap((file) => logCalls(fs.readFileSync(path.join(root, file), 'utf8')).map((call) => ({ file, ...call })));
  const flagged = calls.filter(({ code }) => holdsText(code));
  const allowedBy = (call) => ALLOWED.filter(([file, anchor]) => call.file === file && call.text.includes(anchor));

  it('reads every log call of every file it checks', () => {
    for (const file of FILES) expect(fs.existsSync(path.join(root, file)), file).toBe(true);
    expect(FILES.length).toBeGreaterThan(40);
    // Non-vacuous: the scan sees the files' log calls, multi-line ones and ones it must let through among them.
    expect(calls.length).toBeGreaterThan(1000);
    expect(calls.some(({ text }) => text.includes('\n'))).toBe(true);
    expect(calls.some(({ code }) => /\.length\b/.test(code))).toBe(true);
  });

  it('logs no value that holds a statement, an argument, a query, a title, a subject, a recipient or other text', () => {
    const offending = flagged.filter((call) => allowedBy(call).length === 0).map(({ file, line, code }) => `${file}:${line}: ${code.replace(/\s+/g, ' ').trim()}`);
    expect(offending).toEqual([]);
  });

  it('allows each listed call exactly once, so an allowance covers no other line', () => {
    for (const [file, anchor] of ALLOWED) {
      expect(flagged.filter((call) => call.file === file && call.text.includes(anchor)).length, `${file}: ${anchor}`).toBe(1);
    }
  });

  it('would catch each shape of a text log, and let through each shape of a safe one (control)', () => {
    const codeOf = (call) => argumentCode(call, call.indexOf('(') + 1).code;
    for (const call of [
      'log(`kb_add: statement=\'${statement.slice(0, 140)}\'`)',
      'log(`called with args: ${JSON.stringify(\n  args\n)}`)',
      'log(`Subject: "${emailSubject}"`)',
      'log(`Stored request: ${ctx.composeDraft.request}`)',
      'log(`Tool ${name} returned error: ${resultObj.error}`, "error")',
      'log("matched " + subject)',
      'log(JSON.stringify({ event: "x", subject, blurbPreview }), "info")',
      'console.log(`[x] item`, item.title)',
      'log(`outer ${`inner ${phrase}`} after ${userText}`)',
      'log(`fetching ${url}`)',
    ]) expect(holdsText(codeOf(call)), call).toBe(true);
    for (const call of [
      'log(`kb_add: statement len=${statement.length}`)',
      'log(`called with keys: ${Object.keys(args || {}).join(",")}`)',
      'log(`returned an error (len=${resultObj.error.length})`, "error")',
      'log(`type ${typeof value}`)',
      'log(`message ${email.uniqueId || "unknown"}`)',
      'log(`pre-list (error len=${String((details && details.error) || "").length})`)',
      'log(`fetching from host ${hostOf(url)}`)',
      'log("subject: none", "warn")',
      'log(`request "text" and \'title\' in prose`)',
    ]) expect(holdsText(codeOf(call)), call).toBe(false);
  });
});
