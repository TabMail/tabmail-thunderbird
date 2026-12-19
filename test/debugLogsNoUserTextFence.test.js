/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A chat tool runs with its arguments restored on the device (hidden values written out); the chat window shows the
// model's answers, server tool labels and errors restored; the memory modules and the search helper's client read
// stored AI text decoded and the user's queries; the background's model-text modules hold the answers, summaries and
// reminders the model writes. Their log lines can reach a debug log a user exports for support (error lines always), so
// a log line names tools, fields, ids, operations, counts and lengths only: never a statement, an argument, a query, a
// title, a subject, a recipient, a request, a reminder's or a task's text, a contact, what the user typed, an answer,
// or a tool's or the server's error text. Pinned on the source: every log call in these files is read whole (all its arguments, across lines), its
// string text is set aside, and the code left (interpolations, concatenated values, dumped objects) is checked for a
// value that holds such text.

import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
// Every source file of the background, the chat window and the search helper's client, their experiments included: a
// new log site anywhere in them meets the same rule.
const walk = (rel) => fs.readdirSync(path.join(root, rel), { withFileTypes: true }).flatMap((entry) => {
  const child = `${rel}/${entry.name}`;
  if (entry.isDirectory()) return walk(child);
  // Modules are .js; the experiments' privileged modules are .mjs (the bundled third-party pdf.js is not read).
  return entry.name.endsWith('.js') || (child.includes('/experiments/') && entry.name.endsWith('.mjs')) ? [child] : [];
});
const FILES = ['agent', 'chat', 'fts'].flatMap(walk);

// Names that hold user or restored text in these files. A length, a key list or a type of one of them is fine.
const TEXT = ['statement', 'oldStatement', 'newEntry', 'entry', 'text', 'content', 'args', 'argsJson', 'processedArgs',
  'query', 'queryText', 'rawQuery', 'searchString', 'q', 'phrase', 'termsPreview', 'raw', 'title', 'titleFilter',
  'subject', 'emailSubject', 'author', 'instruction', 'request', 'userText', 'lastMessage', 'resolvedName',
  'selectedEmail', 'organizer_email', 'email', 'ccFormatted', 'bccFormatted', 'recipientsFormatted', 'fmt', 'url',
  'value', 'innerHTML', 'textContent', 'blurbPreview', 'todosPreview', 'start_iso', 'startIso', 'timeInput',
  'rawDays', 'rawDate', 'rawTime', 'dueDate', 'dueTime', 'dueDateStr', 'timestamp', 'from_date', 'to_date',
  // A server tool's label quotes its query ("Searching the web: <query>"), restored on the device.
  'display_label', 'input', 'naive', 'systemPrompt', 'suggestion', 'txt', 'val', 'buffer', 'line', 'selection', 'label', 'contactDetails', 'tooltipData',
  'trimmed', 'daysStr',
  // An event's description, a response or message body, and a time input as given (it can carry a note).
  'iso', 'description', 'desc', 'textDesc', 'verifyDesc', 'savedDesc', 'savedDescProp', 'body',
  // A tool's error message for the model quotes what it was asked for.
  'errorMsg', 'errMsg', 'reason', 'failReason', 'recurrenceError', 'idRefError'];
// A listed name with a suffix that marks a form of the same text (dueDateClean, subjectPart, selectionData) is that
// text too.
const TEXT_SUFFIX = ['Clean', 'Raw', 'Trimmed', 'Str', 'String', 'Text', 'Value', 'Part', 'Data', 'Formatted', 'Preview',
  'Label', 'Attr'];
const TEXT_NAME = new RegExp(`(?<![\\w$])(?:${TEXT.join('|')})(?:${TEXT_SUFFIX.join('|')})?(?![\\w$])`);
// A tool's or the server's error text quotes what it was asked for (restored on the device as the answer is).
const ERROR_FIELD = /\.(?:error|err)\b/;
// A preview of any value (a slice, a substring, a JSON dump) is text, whatever the value is called.
const PREVIEW = /\.(?:slice|substring|substr)\(|JSON\.stringify\(/;
// What may be logged of a text-holding value: its length, its keys, its type, its id, a URL's host.
const SAFE_USE = /[\w$.?]*\((?:[^()]|\([^()]*\))*\)\.length\b|[\w$.?]+\.length\b|Object\.keys\((?:[^()]|\([^()]*\))*\)|typeof\s+[\w$.?]+|[\w$.?]+\.(?:uniqueId|messageId|id)\b|hostOf\([\w$.]*\)|Boolean\([\w$.?]*\)/g;
const holdsText = (code) => {
  const rest = code.replace(SAFE_USE, '');
  return TEXT_NAME.test(rest) || ERROR_FIELD.test(rest) || PREVIEW.test(rest);
};
// A console call prints every argument it is given, so an object passed on its own (an event, a header, a list of
// lines) is printed whole, whatever it is called. An error is read as the error lines above are. (The add-on's log
// helpers print only their first argument; the second is the level.)
const BARE_NAME = /^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*$/;
const ERROR_NAME = /^(?:e|err|error|ex|e[A-Z][\w$]*|[\w$]*Err(?:or)?)(?:\??\.(?:message|stack))?$/;
const ID_NAME = /(?:^|\.)(?:id|[\w$]*Id)$/;
// A count.
const COUNT_NAME = /\.(?:length|count)$/;
// The experiments' helpers hand every argument to a console call, so the same holds for them.
const passesAnObject = (text) => /^(?:console\.|\w*[Dd]ebugLog\(|tlog(?:Warn)?\()/.test(text)
  && topLevelArguments(text).some((arg) => BARE_NAME.test(arg) && !ERROR_NAME.test(arg) && !ID_NAME.test(arg) && !COUNT_NAME.test(arg));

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
  // Thunderbird's tab, window and conversation-open results, and the font settings applied: no message text.
  ['chat/background.js', 'JSON.stringify(mt)'],
  ['chat/background.js', 'JSON.stringify(newMailTab)'],
  ['chat/background.js', 'JSON.stringify(convoRes)'],
  ['chat/chat.js', 'applyUiFontVarsToDocument result: ${JSON.stringify(res)}'],
  // The search helper's counts, host details and scan state.
  ['chat/background.js', 'JSON.stringify(stats || {})'],
  ['chat/background.js', 'JSON.stringify(hostInfo || {})'],
  ['chat/background.js', 'JSON.stringify(scanStatus || {})'],
  ['fts/engine.js', 'JSON.stringify(result?.attachmentRepair || null)'],
  // Thunderbird's install reason (install, update).
  ['chat/background.js', 'details.reason'],
  // A table's column count and header lengths.
  ['chat/modules/helpers.js', 'JSON.stringify(headerLens)'],
  // The start of a reminder's hash.
  ['chat/modules/markdown.js', 'Reminder dismiss clicked: index=${index}, hash=${hash.substring(0, 8)}'],
  ['chat/modules/markdown.js', 'Reminder disabled successfully: ${hash.substring(0, 8)}'],
  ['chat/modules/markdown.js', 'Reminder not disabled, the reminders are busy: ${hash.substring(0, 8)}'],
  // Message ids and the keys made of them.
  ['fts/engine.js', 'getMessageByMsgId miss: ${String(msgId).slice(0, 120)}'],
  ['fts/incrementalIndexer.js', "Key mismatch: msgId='${computedKey}' vs queuedKey='${entry.update.uniqueKey}'"],
  ['fts/incrementalIndexer.js', 'Dropping stuck entry: ${entry.uniqueKey}'],
  ['fts/incrementalIndexer.js', 'headerMessageId=${headerMessageId?.substring(0, 30)}'],
  ['fts/maintenanceScheduler.js', 'during manual cleanup: ${entry.msgId}'],
  ['fts/maintenanceScheduler.js', 'Error checking entry ${entry.msgId}: ${error.message}'],
  // Queue times (a timestamp is a number).
  ['fts/incrementalIndexer.js', 'Queue update: ${uniqueKey} already queued'],
  ['fts/incrementalIndexer.js', 'processed ts=${snapshotTs}'],
  ['fts/incrementalIndexer.js', 'Experiment enqueue: ${uniqueKey} already queued'],
  ['fts/incrementalIndexer.js', 'Experiment msgRemoved: ${uniqueKey} already queued'],
  // The indexer's own scheduling reason.
  ['fts/incrementalIndexer.js', 'Scheduler tick failed (${reason})'],
  ['fts/incrementalIndexer.js', 'Reconcile starting — ${reason}'],
  // The search helper's own error: a status, never the text it indexes.
  ['fts/diagnostics.js', 'ftsResp?.error || "No response"'],
  ['fts/engine.js', 'Embedding rebuild failed: ${result?.error'],
  ['fts/memoryIndexer.js', 'Failed to index session ${sessionId}: ${result.error}'],
  ['fts/memoryIndexer.js', 'Failed to index turn ${turnId}: ${result.error}'],
  ['fts/memoryIndexer.js', 'Migration: session ${session.id} failed: ${result.error}'],
  // The AI opt-out setting, a boolean.
  ['chat/modules/privacySettings.js', 'Saved optOutAllAi=${val}'],
  // A field's name (recipients, cc, bcc), not its value.
  ['chat/fsm/emailCompose.js', 'Normalized ${label} from'],
  ['chat/fsm/emailCompose.js', 'normalizeRecipients failed for ${label}'],
  // The summary display setting, a boolean.
  ['agent/modules/summaryDisplaySettings.js', 'Saved showAiSummariesEnabled=${val}'],
  // Message ids, their prefixes, and sync keys, field names and the user id's prefix.
  ['agent/background.js', 'message.entry?.id?.substring(0, 8)'],
  ['agent/background.js', 'messageId.substring(0, 40)'],
  ['agent/background.js', 'messageId?.substring(0, 40)'],
  ['agent/modules/deviceSync.js', 'entry.id?.substring(0, 8)'],
  ['agent/modules/deviceSync.js', 'Sent ai_cache_probe for'],
  ['agent/modules/deviceSync.js', 'parsed.probeId?.substring(0, 8)'],
  ['agent/modules/deviceSync.js', 'parsed.probeId.substring(0, 8)'],
  ['agent/modules/deviceSync.js', 'matchedKeys.join('],
  ['agent/modules/deviceSync.js', 'parsed.userId?.substring(0, 8)'],
  // Thunderbird's own results and status objects, the search helper's state, the menu ids clicked.
  ['agent/background.js', 'setUnthreadedView result: ${JSON.stringify(result)}'],
  ['agent/modules/contextMenus.js', 'JSON.stringify(info.menuIds)'],
  ['agent/modules/utils.js', '${category} ${JSON.stringify(details)}'],
  ['agent/modules/utils.js', 'JSON.stringify(stats || {})'],
  ['agent/modules/utils.js', 'JSON.stringify(stored || {})'],
  ['agent/modules/utils.js', 'JSON.stringify({ connected: !!hostInfoRaw, hostInfo: hostInfoRaw })'],
  ['agent/modules/messageProcessorQueue.js', 'res=${JSON.stringify(res || {})}'],
  // The add-on's own reasons (tag cleanup, cache trims, moves) and the tags it set or removed.
  ['agent/modules/messageProcessorQueue.js', 'reason=${res?.reason || "unknown"}'],
  ['agent/modules/onMoved.js', 'tag-strip id=${id}'],
  ['agent/modules/onMoved.js', 'tag-strip failed id=${messageId}'],
  ['agent/modules/onMoved.js', 'folderIds.length'],
  ['agent/modules/tagCleanup.js', 'TagCleanup messages.update id=${id}'],
  ['agent/modules/tagCleanup.js', 'removed=[${removed.join(",")}] reason=${reason || ""}`'],
  ['agent/modules/tagCleanup.js', 'Failed clearing TabMail tags for id=${weId}'],
  ['agent/modules/utils.js', 'cache maxEntries enforced (${reason})'],
  // An action-rules patch's operation (ADD, DEL) and action type, which the backend validates before it returns them.
  ['agent/modules/patchApplier.js', 'operation: ${JSON.stringify(operation)}'],
  ['agent/modules/patchApplier.js', 'actionType: ${JSON.stringify(actionType)}'],
  // The action names chosen.
  ['agent/modules/summary.js', 'JSON.stringify(actions)'],
  // The account's own address and calendar: identity, not message text.
  ['agent/background.js', 'matchingCal.organizer_email'],
  ['agent/modules/accessAuth.js', 'isLoggedIn: email=${data?.email'],
  ['agent/modules/folderResolver.js', 'email'],
  ['agent/modules/supabaseAuth.js', 'session.user?.email'],
  ['agent/modules/utils.js', 'defaultIdentity.email'],
  // The debug-mode event log (an explicit opt-in that signs in at the dev project, as saveChatLog does): it records
  // the event as it came, for race debugging.
  ['agent/modules/eventLogger.js', 'JSON.stringify(details)'],
  ['agent/modules/eventLogger.js', 'folder=${entry.folderPath} | headerMsgId=${entry.headerMessageId} | subject='],
  ['agent/modules/eventLogger.js', 'to=${entry.destinationFolderPath}'],
  ['agent/modules/eventLogger.js', 'fts:${operation}'],
  // An operation's name ("onMoved", "template add", a semaphore holder's label), not text.
  ['agent/modules/onMoved.js', 'index warmed count='],
  ['agent/modules/promptStore.js', 'leaseMs'],
  ['agent/modules/promptStore.js', 'releasing the prompt semaphore failed'],
  ['agent/modules/promptStore.js', 'updated.length'],
  ['agent/modules/promptStore.js', 'outcome === "saved"'],
  ['agent/modules/promptStore.js', 'e?.busy ?'],
  ['agent/modules/templateManager.js', 'save.length'],
  // The log helper prints the message each call passes, and this check reads every call.
  ['agent/modules/utils.js', 'console.error(prefix)'],
  ['agent/modules/utils.js', 'console.log(prefix)', 2],
  ['agent/modules/utils.js', 'console.warn(prefix)'],
  // A folder URI's parts (account and folder, identity), Thunderbird's own preferences, a folder's special use, the
  // signature delimiter's hits (each is "--"), and the search helper's own diagnostics (its configuration, its stats
  // and its self-test results).
  ['agent/modules/folderResolver.js', 'Parsed URI='],
  ['agent/modules/startupPrefs.js', 'branch dump:'],
  ['agent/modules/onMoved.js', 'onDeleted unclassified'],
  ['agent/modules/quoteAndSignature.js', 'Signature delimiter hits'],
  ['fts/diagnostics.js', 'results.config'],
  ['fts/diagnostics.js', 'results.workerTest'],
  ['fts/diagnostics.js', 'configResponse'],
  ['fts/diagnostics.js', 'ftsResponse'],
  ['fts/diagnostics.js', 'results.engineTest'],
  ['fts/diagnostics.js', 'Complete diagnostic results:'],
  // The debug-mode message dump: the user picks a message and the "Debug Dump" menu item, which exists only with
  // debug mode on.
  ['agent/modules/messageDebugDump.js', 'message dump'],
  // The backend's own address.
  ['agent/modules/llm.js', 'Sending request to ${url}'],
  ['agent/modules/config.js', 'getDeviceSyncUrl: url=${url}'],
  // How many of the parallel calls chose each action, and the action chosen.
  ['agent/modules/actionGenerator.js', 'JSON.stringify(actionCounts)'],
  // The experiments' log helpers pass their own arguments on; the calls to them are read here.
  ['agent/experiments/tmGmailLabels/tmGmailLabels.sys.mjs', 'console.log(...args)'],
  ['agent/experiments/tmHdr/tmHdr.sys.mjs', 'console.log(...args)'],
  ['agent/experiments/tmMsgNotify/tmMsgNotify.sys.mjs', 'console.log("[tmMsgNotify]", ...args)'],
  ['chat/experiments/glodaSearch/glodaSearch.sys.mjs', 'console.log(...args)'],
  ['chat/experiments/messageSelection/messageSelection.sys.mjs', 'console.log(...args)'],
  ['chat/experiments/messageSelection/messageSelection.sys.mjs', 'messageSelectionDebugLog("[MessageSelection]", ...args)'],
  ['chat/experiments/messageSelection/messageSelection.sys.mjs', 'console.warn("[MessageSelection]", ...args)'],
  ['chat/experiments/tmCalendar/tmCalendar.sys.mjs', 'console.log(...args)'],
  // Errors the experiments caught.
  ['chat/experiments/glodaSearch/glodaSearch.sys.mjs', 'GlodaPublic.sys.mjs:", e1'],
  ['chat/experiments/glodaSearch/glodaSearch.sys.mjs', 'GlodaConstants.sys.mjs:", e2'],
  ['chat/experiments/tmCalendar/tmCalendar.sys.mjs', 'capping the earlier part failed:", re', 2],
  ['chat/experiments/tmCalendar/tmCalendar.sys.mjs', 'recurrence failed:", re'],
  ['chat/experiments/tmCalendar/tmCalendar.sys.mjs', 'verify fetch failed:", ve', 2],
  ['chat/experiments/tmCalendar/tmCalendar.sys.mjs', 'duration preservation failed:", durationResult.error'],
  // An event's free/busy status, and its recurrence rule (frequency, interval, days, end): values, not text.
  ['chat/experiments/tmCalendar/tmCalendar.sys.mjs', 'getCalendarEventDetails: TRANSP=", raw'],
  ['chat/experiments/tmCalendar/tmCalendar.sys.mjs', 'item TRANSP=", raw'],
  ['chat/experiments/tmCalendar/tmCalendar.sys.mjs', 'applied RRULE=", value'],
  ['chat/experiments/tmCalendar/tmCalendar.sys.mjs', 'RRULE=", recRes.value', 2],
  ['chat/experiments/tmCalendar/tmCalendar.sys.mjs', 'item recurrence=", JSON.stringify(recurrence)'],
  // A description's lengths, whether two copies match, and the HTML flag ("true").
  ['chat/experiments/tmCalendar/tmCalendar.sys.mjs', 'matches: ${verifyDesc === textDesc}'],
  ['chat/experiments/tmCalendar/tmCalendar.sys.mjs', '"AFTER save (fresh):"'],
  // The experiments' own states: a folder event's name, listener flags, a window's load state and mode, row
  // indices and counts, and how many tries a wiring took.
  ['agent/experiments/tmMsgNotify/tmMsgNotify.sys.mjs', 'debugLog(eventType, ": srcCount="'],
  ['agent/experiments/tmMsgNotify/tmMsgNotify.sys.mjs', 'Listener registered with flags:", notifyFlags'],
  ['chat/experiments/messageSelection/messageSelection.sys.mjs', 'readyState:", win.document?.readyState'],
  ['chat/experiments/messageSelection/messageSelection.sys.mjs', 'Window mode:", modeName'],
  ['chat/experiments/messageSelection/messageSelection.sys.mjs', 'Selected indices:", selectedIndices'],
  ['chat/experiments/messageSelection/messageSelection.sys.mjs', 'Processing index:", index'],
  ['chat/experiments/messageSelection/messageSelection.sys.mjs', 'Got header for index", index'],
  ['chat/experiments/messageSelection/messageSelection.sys.mjs', 'No header found for index:", index'],
  ['chat/experiments/messageSelection/messageSelection.sys.mjs', 'finished - count:", selectionCount'],
  ['chat/experiments/messageSelection/messageSelection.sys.mjs', 'called - selectionCount:", selectionCount'],
  ['chat/experiments/tmCalendar/tmCalendar.sys.mjs', 'after", attempts, "attempts'],
  // Calendar ids, and the start and end times' lengths.
  ['chat/experiments/tmCalendar/tmCalendar.sys.mjs', 'calIds=${JSON.stringify(ids)}'],
  // An event's free/busy status (TRANSP) before and after a write.
  ['chat/experiments/tmCalendar/tmCalendar.sys.mjs', 'TRANSP set from", before', 2],
  // A recurrence rule and its exception dates as stored: frequency, interval, days, end and dates, not text.
  ['chat/experiments/tmCalendar/tmCalendar.sys.mjs', 'recurrence applied?", rApplied', 2],
  ['chat/experiments/tmCalendar/tmCalendar.sys.mjs', 'persisted RRULE=", persisted', 2],
  ['chat/experiments/tmCalendar/tmCalendar.sys.mjs', 'persisted EXDATE=", exd'],
  // The conversation lookup's options: the message count asked for.
  ['chat/experiments/glodaSearch/glodaSearch.sys.mjs', 'opts=${JSON.stringify(options || {})}'],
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

// The arguments of a call, split at its top-level commas (strings, templates and brackets kept whole).
function topLevelArguments(text) {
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

// Every log call in a file: its line, its whole text and the code of its arguments.
function logCalls(source) {
  const calls = [];
  // The experiments log through their own switched-off helpers (tmCalendarDebugLog, tlog and the like).
  for (const start of source.matchAll(/(?:(?<![\w$.])(?:log|safeLog|\w*[Dd]ebugLog|tlog|tlogWarn)|console\.(?:log|warn|error|info|debug))\(/g)) {
    // A call commented out on its line is not run, and a function named log is not a call.
    const lineStart = source.lastIndexOf('\n', start.index) + 1;
    if (/^\s*\/\/|\bfunction\s*$/.test(source.slice(lineStart, start.index))) continue;
    const open = start.index + start[0].length;
    const { code, end } = argumentCode(source, open);
    calls.push({ line: source.slice(0, start.index).split('\n').length, text: source.slice(start.index, end + 1), code });
  }
  return calls;
}

describe('tool and memory logs carry no user text', () => {
  const calls = FILES.flatMap((file) => logCalls(fs.readFileSync(path.join(root, file), 'utf8')).map((call) => ({ file, ...call })));
  const flagged = calls.filter(({ code, text }) => holdsText(code) || passesAnObject(text));
  const allowedBy = (call) => ALLOWED.filter(([file, anchor]) => call.file === file && call.text.includes(anchor));

  it('reads every log call of every file it checks', () => {
    for (const file of FILES) expect(fs.existsSync(path.join(root, file)), file).toBe(true);
    expect(FILES.length).toBeGreaterThan(190);
    for (const file of ['agent/background.js', 'agent/modules/deviceSync.js', 'chat/chat.js', 'chat/modules/markdown.js', 'agent/modules/llm.js', 'fts/engine.js', 'chat/tools/web_read.js', 'chat/experiments/tmCalendar/tmCalendar.sys.mjs', 'agent/experiments/tmGmailLabels/tmGmailLabels.sys.mjs']) expect(FILES).toContain(file);
    // Non-vacuous: the scan sees the files' log calls, multi-line ones and ones it must let through among them.
    expect(calls.length).toBeGreaterThan(1000);
    expect(calls.some(({ text }) => text.includes('\n'))).toBe(true);
    expect(calls.some(({ code }) => /\.length\b/.test(code))).toBe(true);
  });

  it('logs no value that holds a statement, an argument, a query, a title, a subject, a recipient or other text', () => {
    const offending = flagged.filter((call) => allowedBy(call).length === 0).map(({ file, line, code }) => `${file}:${line}: ${code.replace(/\s+/g, ' ').trim()}`);
    expect(offending).toEqual([]);
  });

  it('allows each listed call exactly once (or the times it names), so an allowance covers no other line', () => {
    for (const [file, anchor, times = 1] of ALLOWED) {
      expect(flagged.filter((call) => call.file === file && call.text.includes(anchor)).length, `${file}: ${anchor}`).toBe(times);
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
      'log(`[SSE] Tool started: ${eventData.display_label}`)',
      'log(`sendChat error: ${json.err}`, "error")',
      'log(`toNaiveIso: ${input} -> ${naive}`)',
      'log(`Enter pressed, sending message: "${txt}"`, "info")',
      "safeLog(`parseProperty failed for line='${line?.slice(0,120)}'`)",
      'log(`Unexpected date format: "${dueDateClean}"`, "warn")',
      'console.log(`selection changed:`, selectionData)',
      'log(`Contact resolved: name="${contactDetails.name}"`)',
      'log(`Match found: label="${match.label}"`)',
      'log(`Tooltip data attr: ${tooltipDataAttr}`)',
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
      'log(`Tool started: ${eventData.tool_name} (${eventData.execution_id})`)',
      'log(`sendChat error (len=${String(json.err).length})`, "error")',
      'log(`Unexpected date format (len=${dueDateClean.length})`, "warn")',
      'log(`content type ${contentType}, line ${lineIndex}`)',
    ]) expect(holdsText(codeOf(call)), call).toBe(false);
    // An object passed on its own to a console call is printed whole; an error, an id, a template and the log
    // helper's level are not objects of that kind.
    for (const call of ['console.log("onDeleted details:", details)', 'console.log("lines:", interesting)',
      'console.warn("no key for header", header)', 'console.log(`dump:`, msg.headers)']) expect(passesAnObject(call), call).toBe(true);
    for (const call of ['console.log("failed:", e)', 'console.warn("failed:", eTag)', 'console.log("failed:", e.message)',
      'console.warn("no header for", msgId)', 'console.log(`count ${n}`)', 'log(`parsed`, level)', 'console.log("x", fetchError)'])
      expect(passesAnObject(call), call).toBe(false);
    // A call commented out on its line is not read; the same call live is.
    expect(logCalls('  // log(`x ${subject}`);\n  log(`y ${subject}`);\nfunction log(...args) {}').map(({ line }) => line)).toEqual([2]);
    // The ICS parser's own wrapper is read as a log call.
    expect(logCalls('safeLog(`x ${line}`, "warn")')).toHaveLength(1);
    // The experiments' own helpers are log calls too; their definitions are not.
    for (const call of ['tmCalendarDebugLog(`x ${title}`)', 'glodaDebugLog(`q=${query}`)', 'tlog("s", hdr.subject)', 'tlogWarn("s", subject)', 'debugLog(`added ${subject}`)',
      'tmCalendarDebugLog(`parsed \'${iso}\'`)', 'console.warn(`HTTP ${result.status} ${result.body}`)', 'console.warn(`expected ${patch.description}`)']) {
      expect(logCalls(call), call).toHaveLength(1);
      expect(holdsText(logCalls(call)[0].code), call).toBe(true);
    }
    expect(logCalls('function tmCalendarDebugLog(...args) {}\nmyDebugLogger(`x ${title}`)\nthis.tlog(`x ${title}`)')).toEqual([]);
    // They print every argument whole, as a console call does: an object passed on its own is caught; an error, an id
    // and a count are not.
    for (const call of ['tlog("Created messageInfo:", messageInfo)', 'tlogWarn("x", hdr)', 'debugLog("msgAdded:", hdr)', 'tmCalendarDebugLog("item", item)']) {
      expect(passesAnObject(logCalls(call)[0].text), call).toBe(true);
    }
    for (const call of ['tlogWarn("Error stack:", e.stack)', 'tlog("count:", items.length)', 'debugLog("msgAdded:", hdr?.messageId)', 'tlog("count:", sel?.count)']) {
      expect(passesAnObject(logCalls(call)[0].text), call).toBe(false);
    }
    // The add-on's own log helper takes the level as its second argument, which it never prints.
    expect(passesAnObject(logCalls('log("x", hdr)')[0].text)).toBe(false);
  });
});
