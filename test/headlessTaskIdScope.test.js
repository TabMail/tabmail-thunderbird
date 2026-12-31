import { readFileSync } from 'node:fs';
import { resolve, posix } from 'node:path';
import vm from 'node:vm';
import { parse } from 'acorn';
import { it, expect } from 'vitest';
import { formatGregorianDate } from '../agent/modules/gregorianDate.js';

const root = resolve(import.meta.dirname, '..');
function declaration(file, name) {
  const source = readFileSync(resolve(root, file), 'utf8');
  const node = parse(source, { ecmaVersion: 'latest', sourceType: 'module' }).body
    .map(n => n.declaration || n).find(n => n.type === 'FunctionDeclaration' && n.id.name === name);
  return source.slice(node.start, node.end);
}

it('keeps a fresh background task separate from saved chat IDs and resolves its reminders, tools and result links', async () => {
  const original = { entries: [[7, 'synthetic-existing-message']], nextNumericId: 8, freeIds: [], refCounts: [[7, 1]] };
  const stored = { chat_id_map: structuredClone(original) }, writes = [], timers = [], executed = [];
  // An email reminder's number is sent with the request: the task's tools, its answer and the saved chat IDs all depend on it.
  const reminders = [{ source: 'message', uniqueId: 'synthetic-reminder-message', content: 'Synthetic reminder' }];
  const context = vm.createContext({
    console, reminders, Date, Map, Set, JSON, formatGregorianDate,
    setTimeout(fn) { timers.push(fn); return timers.length; }, clearTimeout() {},
    log(message) { if (message.includes('failed')) console.log(message); }, TASK_EVAL_SYSTEM_PROMPT: 'synthetic-task-prompt', PRIVACY_REFUSED: 'privacy_refused',
    browser: { messages: { get: async () => ({ subject: 'Synthetic task result', author: 'Synthetic sender', recipients: [] }) }, storage: { local: {
      get: async key => ({ [key]: stored[key] }),
      set: async fields => { Object.assign(stored, structuredClone(fields)); writes.push(structuredClone(fields)); },
    } } },
  });
  const modules = new Map();
  const stubs = {
    'agent/modules/utils.js': 'export function log() {}; export const normalizeUnicode = s => s; export async function resolveUniqueMessageKey(id){return id === "synthetic-task-message" ? {weID:42} : null}',
    'chat/modules/entityResolver.js': 'export async function resolveContactDetails(){}; export async function resolveEventDetails(){}',
    'chat/modules/helpers.js': 'export function getGenericTimezoneAbbr(){return "UTC"}; export function allDayLastDay(){}',
    'agent/modules/idbStorage.js': 'export async function get(){}; export async function set(){}; export async function remove(){}; export async function getAllKeys(){return []}',
    'agent/modules/taskScheduler.js': 'export async function getExecutionState(){return {}}; export async function consumeMissed(){}',
    'agent/modules/promptGenerator.js': 'export async function getUserKBPrompt(){return {text:"",values:[]}}',
    'agent/modules/reminderBuilder.js': 'export async function buildReminderList(){return {reminders: globalThis.reminders}}; export function remindersForRequest(r, translated){return translated}',
    // The run's privacy chain stands in as no filter (test/helpers/taskChainStandIn.js); test/scheduledTaskPrivacy.test.js
    // runs the real one.
    'agent/modules/llm.js': 'export const sendChat = globalThis.sendChat; export async function requestSettings() { return { webSearchEnabled: false, byok: null }; } export function sendChatLoop() { return { handBack: (m) => m }; }; export async function executedToolRound(calls, usage, run) { return run(calls, usage, null); }',
    'agent/modules/privacyLoop.js': 'export const PRIVACY_REFUSED = "privacy_refused"; export async function decodeStored(text) { return text; }; export async function storedDecoder() { return (text) => text; }; export async function storedIdPattern() { return /(?!)/g; }; export async function bundledEngine() { return {}; }; export const PrivacyLoopScope = { job: () => ({}) }; export function privacyRefusal(e) { return { err: String(e), [PRIVACY_REFUSED]: true }; }',
    'agent/modules/privacyFilter/config.js': 'export class PrivacyFilterError extends Error {}',
    'agent/modules/privacyFilter/exchange.js': 'export const TEXT_READER = {}',
    // storedText.js issues keyed ids for a Chat History search (`searchIds`), which no task run reaches.
    'agent/modules/privacyFilter/keyedId.js': 'export function keyedId() { return ""; }',
  };
  function load(file) {
    if (modules.has(file) && (file !== 'agent/modules/utils.js' || modules.get(file).status === 'evaluated')) return modules.get(file);
    let code = stubs[file];
    if (file === 'chat/tools/core.js') code = 'export ' + declaration(file, 'executeToolsHeadless');
    code ??= readFileSync(resolve(root, file), 'utf8');
    const mod = new vm.SourceTextModule(code, { context, identifier: file, importModuleDynamically: dynamic });
    modules.set(file, mod);
    return mod;
  }
  const linked = new Map();
  async function ready(file) {
    const mod = load(file);
    if (!linked.has(file)) linked.set(file, (async () => {
      if (mod.status === 'unlinked') await mod.link((s, ref) => load(posix.normalize(posix.join(posix.dirname(ref.identifier), s))));
      if (mod.status === 'linked') await mod.evaluate();
    })());
    await linked.get(file);
    return mod;
  }
  async function dynamic(specifier, ref) {
    return ready(posix.normalize(posix.join(posix.dirname(ref.identifier || "agent/modules/proactiveCheckin.js"), specifier)));
  }
  context.isFsmTool = () => false;
  context.executeToolByName = async (name, args) => {
    executed.push([name, args]);
    return name === 'email_search' ? { unique_id: 'synthetic-task-message' } : { ok: true };
  };
  let turn = 0;
  const read = (id, number) => ({ tool_calls: [{ id, function: { name: 'email_read', arguments: JSON.stringify({ unique_id: number }) } }] });
  context.sendChat = async messages => {
    turn++;
    if (turn === 1) {
      expect(messages[0].user_reminders_json[0].uniqueId).toBe(1);
      return read('reminder-first', 1);
    }
    if (turn === 2) return { tool_calls: [{ id: 'search', function: { name: 'email_search', arguments: '{}' } }] };
    if (turn === 3) {
      expect.soft(JSON.parse(messages.at(-1).content).unique_id).toBe(2);
      return read('found', 2);
    }
    if (turn === 4) return read('reminder-again', 1);
    return { assistant: 'See [Email](2) and [Email](1).', assistant_encoded: { text: 'See [Email](2) and [Email](1).', values: [] } };
  };
  await ready('chat/modules/idTranslator.js');
  // The names the task run takes from its imports (an instruction is sent as an encoded text).
  await ready('agent/modules/storedText.js');
  context.EncodedText = load('agent/modules/privacyFilter/encoded.js').namespace.EncodedText;
  context.encodedText = load('agent/modules/storedText.js').namespace.encodedText;
  const code = declaration('agent/modules/proactiveCheckin.js', '_executeTask');
  new vm.Script(code + '\nthis.executeTask = _executeTask;', {
    filename: 'agent/modules/proactiveCheckin.js', importModuleDynamically: dynamic,
  }).runInContext(context);
  const result = await context.executeTask({ instruction: 'Synthetic task' }, 'synthetic-task');
  for (const timer of timers) await timer();
  expect.soft(executed.map(([name, args]) => [name, args.unique_id])).toEqual([
    ['email_read', 'synthetic-reminder-message'], ['email_search', undefined],
    ['email_read', 'synthetic-task-message'], ['email_read', 'synthetic-reminder-message'],
  ]);
  expect.soft(result.content).toBe('See [Email](synthetic-task-message) and [Email](synthetic-reminder-message).');
  expect.soft(stored.chat_id_map).toEqual(original);
  expect.soft(writes.filter(w => 'chat_id_map' in w)).toEqual([]);
  // Rendering after task context loss must use durable real IDs, not its numeric map.
  modules.get('chat/modules/context.js').namespace.ctx.idTranslation.idMap.clear();
  const renderer = await ready('chat/modules/markdown.js');
  const html = await renderer.namespace.renderMarkdown(result.content);
  expect(html).toContain('data-tm-id="synthetic-task-message"');
  expect(html).toContain('Synthetic task result');
});
