// Each delete and archive request keeps its own list of emails, and its card acts on that list. A stopped one ends without a card.
//
// Real: both tools, both cards with their lists and boxes, the dispatcher, the planner's step, the moves, and Stop.
// Stood in: Thunderbird's messages, the emails marked in the inbox, the planner's answer. The test is the person.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { experimentFunctions } from './helpers/experimentFunctions.js';

const h = vi.hoisted(() => ({ said: [], inbox: null, resolving: null, planner: null }));
vi.hoisted(() => {
  const listener = { addListener() {}, removeListener() {} };
  globalThis.window = globalThis;
  globalThis.document = { getElementById: () => null };
  globalThis.browser = { storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: listener }, runtime: { onMessage: listener, getURL: String } };
});

vi.mock('../agent/modules/utils.js', async (original) => ({
  ...await original(), log: vi.fn(), saveChatLog: vi.fn(),
  resolveUniqueMessageKey: async (id) => { await h.resolving; return { weID: Number(id.slice(1)) }; },
  getUniqueMessageKey: async (header) => `u${header.id}`,
  getTrashFolderForHeader: async () => ({ id: 'trash', path: '/Trash' }), getArchiveFolderForHeader: async () => ({ id: 'archive', path: '/Archive' }),
}));
vi.mock('../agent/modules/summaryGenerator.js', () => ({ getSummary: async () => null }));
vi.mock('../agent/modules/inboxContext.js', () => ({ buildInboxContext: () => h.inbox }));
vi.mock('../agent/modules/llm.js', () => ({ FENCED_JSON_READER: {}, sendChat: () => h.planner, processJSONResponse: (text) => JSON.parse(text) }));
vi.mock('../chatlink/modules/fsm.js', () => ({ relayFsmConfirmation: async () => {}, buildEmailListSummary: () => '' }));
vi.mock('../chat/fsm/emailCompose.js', () => ({ runStateSendEmail: vi.fn(), runStateSendEmailPreview: vi.fn(), runStateSendEmailHeadless: vi.fn() }));
vi.mock('../chat/modules/chatConfig.js', () => ({ CHAT_SETTINGS: {} }));
vi.mock('../chat/modules/markdown.js', () => ({ attachSpecialLinkListeners: vi.fn(), renderMarkdown: async (text) => text }));
vi.mock('../chat/modules/toolCollapse.js', () => ({ isToolCollapseEnabled: () => false, addToolBubbleToGroup: vi.fn() }));
vi.mock('../chat/modules/helpers.js', async (original) => ({ ...await original(), streamText: (_, text) => h.said.push(text) }));
vi.mock('../chat/chat.js', () => ({ createNewAgentBubble: async () => document.createElement('div') }));
vi.mock('../chat/modules/converse.js', () => ({ awaitUserInput: vi.fn(), processUserInput: vi.fn() }));

const { ctx } = await import('../chat/modules/context.js');
const { executeAgentAction } = await import('../chat/fsm/core.js');
const tools = { delete: await import('../chat/tools/email_delete.js'), archive: await import('../chat/tools/email_archive.js') };

const { stopExecution } = experimentFunctions(new URL('../chat/chat.js', import.meta.url), ['stopExecution'], {
  ctx, window: globalThis, document: { getElementById: () => null }, log: vi.fn(), appendSystemBubble: () => ({}), setChatMode: vi.fn(), awaitUserInput: vi.fn(),
});

const OLD = [1, 2, 3, 4, 5, 6];
const QUESTION = { delete: 'Should I go ahead and delete these emails?', archive: 'Should I go ahead and archive these emails?' };
const FOLDER = { delete: 'trash', archive: 'archive' };
const ids = (numbers) => ({ unique_ids: numbers.map((n) => `u${n}`) });
const marked = (action, numbers) => JSON.stringify(numbers.map((n) => ({ uniqueId: `u${n}`, internalId: n, subject: `Made-up ${n}`, from: 'sender@example.com', action })));
const lists = () => [...document.querySelectorAll('.email-selection-list')];
const rows = (list) => [...list.querySelectorAll('.email-item-row')];
const until = (check) => vi.waitFor(() => { if (!check()) throw new Error('not yet'); }, { timeout: 3000, interval: 5 });
const settled = async () => { await new Promise((resolve) => setTimeout(resolve, 20)); await vi.dynamicImportSettled(); };
const held = () => Promise.withResolvers();

let moved, answers;
/** The tool called as the chat calls it. */
async function ask(action, args, pid) {
  ctx.fsmWaiters[pid] = { resolve: (answer) => { answers[pid] = answer; } };
  await tools[action].run(args, { callId: pid, agentBubble: {}, stopped: globalThis.currentChatAbortController.signal });
}
const asks = (action) => until(() => h.said.at(-1) === QUESTION[action]);
/** Stop, and the next question's turn. */
async function stop() {
  await stopExecution();
  globalThis.currentChatAbortController = new AbortController();
}
/** The person's yes to the card that waits; the planner reads it once `planner` settles. */
function yes(action, planner = Promise.resolve()) {
  h.planner = planner.then(() => ({ assistant: JSON.stringify({ action: `email_${action}_execute` }) }));
  Object.assign(ctx, { activePid: ctx.awaitingPid, state: 'plan_next_action' });
  return executeAgentAction();
}

beforeEach(() => {
  globalThis.document = new JSDOM('<body><div id="chat-container"></div></body>').window.document;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  globalThis.requestAnimationFrame = (step) => setTimeout(step, 0);
  globalThis.currentChatAbortController = new AbortController();
  moved = []; answers = {};
  Object.assign(h, { said: [], inbox: '[]', resolving: null, planner: null });
  globalThis.browser.messages = {
    get: vi.fn(async (id) => ({ id, subject: `Made-up ${id}`, author: 'sender@example.com', date: new Date(), folder: { accountId: 'acct' } })),
    move: async ([id], folder) => { moved.push([id, folder]); },
  };
  for (const pid of Object.keys(ctx.fsmSessions)) delete ctx.fsmSessions[pid];
  Object.assign(ctx, { fsmWaiters: {}, activePid: 0, awaitingPid: 0, activeToolCallId: null, state: null, pendingSuggestion: '' });
});
afterEach(() => vi.restoreAllMocks());

const KINDS = [['delete', 'archive'], ['archive', 'delete'], ['delete', 'delete'], ['archive', 'archive']];

describe.each(KINDS)('a stopped %s request, then one to %s', (old, next) => {
  const own = [[7, FOLDER[next]], [8, FOLDER[next]]];

  /** The first request, its emails still being looked up. The function it gives ends that. */
  async function lookingUp(by, found = OLD) {
    const { promise, resolve } = held();
    if (by === 'mark') h.inbox = promise;
    else globalThis.browser.messages.get.mockImplementationOnce(() => promise);
    await ask(old, by === 'mark' ? {} : ids(OLD), 'old');
    await until(() => ctx.activePid === 'old');
    await settled();
    return async () => { resolve(by === 'mark' ? marked(old, found) : { id: 1, subject: 'Made-up 1', author: 'sender@example.com' }); await new Promise((r) => setTimeout(r, 400)); };
  }
  async function opened() {
    await ask(next, ids([7, 8]), 'next');
    await until(() => lists().length && rows(lists().at(-1)).length === 2);
    await asks(next);
  }
  const questions = () => h.said.filter((text) => Object.values(QUESTION).includes(text));
  function oneCard() {
    expect(lists()).toHaveLength(1);
    expect(questions()).toEqual([QUESTION[next]]);
  }

  it.each(['mark', 'id'])('the card acts on its own list: lookup by %s, ending after the yes', async (by) => {
    const found = await lookingUp(by);
    await stop();
    await opened();
    const reading = held();
    const done = yes(next, reading.promise);
    await found();
    reading.resolve();
    await done;
    await until(() => answers.next);
    expect(moved).toEqual(own);
    oneCard();
  });

  it.each(['mark', 'id'])('the card acts on its own list: lookup by %s, ending while the card is open', async (by) => {
    const found = await lookingUp(by);
    await stop();
    await opened();
    await found();
    oneCard();
    await yes(next);
    await until(() => answers.next);
    expect(moved).toEqual(own);
  });

  it('the card stays open and acts on its own list: lookup by mark, ending with no emails while the card is open', async () => {
    const found = await lookingUp('mark', []);
    await stop();
    await opened();
    await found();
    expect(answers.next).toBeUndefined();
    oneCard();
    await yes(next);
    await until(() => answers.next);
    expect(moved).toEqual(own);
  });

  it.each(['mark', 'id'])('the card acts on its own list: list by %s, stopped while it is drawn', async (by) => {
    h.inbox = marked(old, OLD);
    await ask(old, by === 'mark' ? {} : ids(OLD), 'old');
    await until(() => lists().length && rows(lists()[0]).length);
    await stop();
    await opened();
    await until(() => rows(lists()[0]).length === OLD.length);
    await new Promise((r) => setTimeout(r, 400)); // well past the list's pause after its last row
    expect(questions()).toEqual([QUESTION[next]]);
    await yes(next);
    await until(() => answers.next);
    expect(moved).toEqual(own);
    expect(answers.next.output).toMatch(/^All 2 selected emails/);
  });

  it('a stopped request ends without a card', async () => {
    const { promise, resolve } = held();
    h.resolving = promise;
    await ask(old, ids(OLD), 'old');
    await settled();
    await stop();
    resolve();
    await settled();
    expect(lists()).toEqual([]);
    expect(h.said).toEqual([]);
    expect(ctx.awaitingPid).toBe(0);
  });

  it('two cards one after the other each act on their own list', async () => {
    await ask(old, ids([1, 2, 3]), 'first');
    await asks(old);
    rows(lists()[0]).find((row) => row.textContent.includes('Made-up 2')).click();
    await yes(old);
    await until(() => answers.first);
    expect(moved.map(([id]) => id).sort()).toEqual([1, 3]);
    moved.length = 0;
    await ask(next, ids([7, 8]), 'next');
    await until(() => lists().length === 2 && h.said.filter((text) => Object.values(QUESTION).includes(text)).length === 2);
    rows(lists()[0]).find((row) => row.textContent.includes('Made-up 2')).click();
    await yes(next);
    await until(() => answers.next);
    expect(moved).toEqual(own);
  });
});

describe.each(['delete', 'archive'])('a %s card', (action) => {
  it.each(['mark', 'id'])('acts on the emails left ticked (by %s)', async (by) => {
    h.inbox = marked(action, [1, 2, 3]);
    await ask(action, by === 'mark' ? {} : ids([1, 2, 3]), 'call');
    await asks(action);
    const row = (n) => rows(lists()[0]).find((r) => r.textContent.includes(`Made-up ${n}`));
    row(1).click(); row(2).click(); row(2).click();
    await yes(action);
    await until(() => answers.call);
    expect(moved.map(([id]) => id).sort()).toEqual([2, 3]);
    expect(moved.every(([, folder]) => folder === FOLDER[action])).toBe(true);
  });
});
