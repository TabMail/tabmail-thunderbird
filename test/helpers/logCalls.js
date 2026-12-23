/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Reads the log calls of a source file, for the tests that check what they print.

// The code of a call's arguments: everything but string text (a template's interpolations are code). `start` is the
// index just past the call's `(`; returns the code and the index of its `)`.
export function argumentCode(source, start) {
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

// The arguments of a call, split at its top-level commas (strings, templates and brackets kept whole).
export function topLevelArguments(text) {
  const inner = text.slice(text.indexOf('(') + 1, -1);
  const args = [];
  let depth = 0;
  let quote = null;
  let from = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const c = inner[i];
    if (quote) {
      if (c === '\\') i += 1;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') quote = c;
    else if ('([{'.includes(c)) depth += 1;
    else if (')]}'.includes(c)) depth -= 1;
    else if (c === ',' && depth === 0) { args.push(inner.slice(from, i).trim()); from = i + 1; }
  }
  args.push(inner.slice(from).trim());
  return args;
}

const LOG_CALL = /(?:(?<![\w$.])(?:log|safeLog|\w*[Dd]ebugLog|tlog|tlogWarn)|console\.(?:log|warn|error|info|debug))\(/g;

// Every log call in a file: its line, its whole text and the code of its arguments.
export function logCalls(source, pattern = LOG_CALL) {
  const calls = [];
  // The experiments log through their own switched-off helpers (tmCalendarDebugLog, tlog and the like).
  for (const start of source.matchAll(pattern)) {
    // A call commented out on its line is not run, and a function named log is not a call.
    const lineStart = source.lastIndexOf('\n', start.index) + 1;
    if (/^\s*\/\/|\bfunction\s*$/.test(source.slice(lineStart, start.index))) continue;
    const open = start.index + start[0].length;
    const { code, end } = argumentCode(source, open);
    calls.push({ line: source.slice(0, start.index).split('\n').length, text: source.slice(start.index, end + 1), code });
  }
  return calls;
}
