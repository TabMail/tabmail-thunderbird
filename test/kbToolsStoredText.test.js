/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The knowledge-base chat tools and stored AI text. The knowledge base is kept encoded: each hidden value as its keyed
// id, with the entries of those ids beside it. A tool that writes a line stores the model's own form of its argument
// (its ids in place) with the round's entries for them; a tool that finds a line matches the restored words against
// the lines decoded, and acts on the stored line; content keys are over the decoded text; a stored line a tool gives
// back goes through the round's recorder. The tools run against the real client side of promptStore.js and a stand-in
// background (test/support/promptStoreHost.js) that keeps the field as markdown.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ctx } from '../chat/modules/context.js';
import { askedBy, confirmedTool } from './helpers/confirmedTool.js';
import { promptStoreHost } from './support/promptStoreHost.js';

const storage = {};
const host = promptStoreHost();
const writes = [];

vi.mock('../agent/modules/utils.js', async (importOriginal) => ({ ...(await importOriginal()), log: vi.fn() }));
vi.mock('../agent/modules/config.js', () => ({ SETTINGS: { events: {}, promptSemaphore: { leaseMs: 15000, acquireWaitMs: 20 } } }));
vi.mock('../agent/modules/kbReminderGenerator.js', () => ({ generateKBReminders: vi.fn(async () => {}) }));
vi.mock('../agent/modules/taskScheduler.js', () => ({ clearExecutionState: vi.fn(async () => {}) }));
vi.mock('../agent/modules/reminderStateStore.js', () => ({ hashReminder: vi.fn((r) => `key:${r.content}`) }));

globalThis.browser = {
  storage: { local: {
    get: vi.fn(async (keys) => (typeof keys === 'string' ? { [keys]: storage[keys] } : Object.fromEntries(Object.entries(keys).map(([k, d]) => [k, storage[k] ?? d])))),
    set: vi.fn(async (fields) => { Object.assign(storage, fields); }),
  } },
  runtime: { sendMessage: vi.fn(async (message) => host.answer(message)) },
};

const kbAdd = confirmedTool(await import('../chat/tools/kb_add.js'), ctx);
const kbDel = confirmedTool(await import('../chat/tools/kb_del.js'), ctx);
const reminderAdd = await import('../chat/tools/reminder_add.js');
const reminderDel = await import('../chat/tools/reminder_del.js');
const taskAdd = confirmedTool(await import('../chat/tools/task_add.js'), ctx);
const taskEdit = confirmedTool(await import('../chat/tools/task_edit.js'), ctx);
const taskDel = confirmedTool(await import('../chat/tools/task_del.js'), ctx);
const { clearExecutionState } = await import('../agent/modules/taskScheduler.js');
const { hashReminder } = await import('../agent/modules/reminderStateStore.js');
const { getTaskHash } = await import('../agent/modules/kbTaskParser.js');
const { decodeStored } = await import('../agent/modules/privacyLoop.js');
const { createIsolatedContext, processLLMResponseLLMtoTB } = await import('../chat/modules/idTranslator.js');

const entry = (id, value) => ({ kind: 'CODE', id, value });
const STORED = entry('a1b2c3d4e5', '482193');
const FRESH = entry('b2c3d4e5f6', '771234');

/** The knowledge base as stored: `text` with the entries `values`. */
function storeKB(text, values = []) {
  host.text = async (field) => (field === 'kb' ? text : '');
  host.values = async (field) => (field === 'kb' ? values : undefined);
}

/** A flagged call's options: the model's own form of `forwarded`, and a round whose context holds `context`. */
function flagged(forwarded, context = [FRESH, STORED]) {
  const handles = [];
  return {
    forwardedArguments: forwarded,
    privacyRound: {
      values: (texts) => context.filter((e) => texts.some((t) => t.includes(`[CODE_${e.id}]`))),
      recorder: { encoded: (text, values) => { handles.push({ text, values }); return `<handle ${handles.length}>`; } },
    },
    handles,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  host.clear();
  writes.length = 0;
  for (const key of Object.keys(storage)) delete storage[key];
  host.saved = async (message) => { writes.push(message); };
  storeKB('');
});

describe('a tool that writes a knowledge-base line', () => {
  it('kb_add stores the model\'s form with the round\'s entries, a value made in this turn included', async () => {
    storeKB('- [Pinned] Old code [CODE_a1b2c3d4e5].', [STORED]);
    // The id was made in this turn (a fresh value the model passed on): it need never reach the final answer.
    const result = await kbAdd.run({ statement: 'My code is 771234' }, flagged({ statement: 'My code is [CODE_b2c3d4e5f6]' }));
    expect(result).toBe('Added to knowledge base.');
    expect(writes).toHaveLength(1);
    expect(writes[0].content).toContain('[Pinned] My code is [CODE_b2c3d4e5f6].');
    expect(writes[0].content).not.toContain('771234');
    expect(writes[0].values).toEqual([STORED, FRESH]);
  });

  it('reminder_add and task_add store the model\'s form with its entries and give it back through the recorder', async () => {
    const reminderOptions = flagged({ text: 'Call about [CODE_b2c3d4e5f6]' });
    const reminder = await reminderAdd.run({ text: 'Call about 771234' }, reminderOptions);
    expect(writes.at(-1).content).toContain('[Reminder] Call about [CODE_b2c3d4e5f6]');
    expect(writes.at(-1).values).toEqual([FRESH]);
    expect(reminder.reminder).toBe('<handle 1>');
    expect(reminderOptions.handles).toEqual([{ text: '[Reminder] Call about [CODE_b2c3d4e5f6]', values: [FRESH] }]);

    storeKB('');
    const taskOptions = flagged({ text: 'Send [CODE_b2c3d4e5f6]' });
    const task = await taskAdd.run({ text: 'Send 771234', schedule_days: 'daily', schedule_time: '09:00' }, taskOptions);
    expect(writes.at(-1).content).toMatch(/\[Task\] Schedule daily 09:00 \[[^\]]+\], Send \[CODE_b2c3d4e5f6\]/);
    expect(writes.at(-1).values).toEqual([FRESH]);
    expect(task.task).toBe('<handle 1>');
    // The content key is over the decoded line, as the reminders list keys it.
    const shown = taskOptions.handles[0].text.replace('[CODE_b2c3d4e5f6]', '771234');
    expect(clearExecutionState).toHaveBeenCalledWith(getTaskHash({ instruction: 'Send 771234', rawLine: shown }));
  });

  it('a flagged call without the model\'s form, or without its round, saves nothing', async () => {
    expect((await kbAdd.run({ statement: 'My code is 771234' }, { forwardedArguments: {} })).error).toMatch(/noModelForm/);
    expect((await kbAdd.run({ statement: 'My code is 771234' }, { forwardedArguments: { statement: 'My code is [CODE_b2c3d4e5f6]' } })).error).toMatch(/noRecorder/);
    expect(writes).toEqual([]);
  });

  it('an unflagged call stores its argument as written, with no entries', async () => {
    await kbAdd.run({ statement: 'I like tea' }, {});
    expect(writes[0].content).toContain('[Pinned] I like tea.');
    expect(writes[0].values).toEqual([]);
  });
});

describe('a tool that finds a knowledge-base line', () => {
  it('kb_del matches the restored words against the decoded line and deletes the stored one', async () => {
    storeKB('- [Pinned] I like tea.\n- [Pinned] My code is [CODE_a1b2c3d4e5].', [STORED]);
    expect(await kbDel.run({ statement: '[Pinned] My code is 482193' })).toBe('Removed from knowledge base.');
    expect(writes[0].content).toBe('- [Pinned] I like tea.');
  });

  it('reminder_del finds by decoded text, keys the reminder on its decoded content, and gives the line back through the recorder', async () => {
    storeKB('- [Reminder] Call about [CODE_a1b2c3d4e5]\n- [Reminder] Buy milk', [STORED]);
    const options = flagged({});
    const result = await reminderDel.run({ text: 'about 482193' }, options);
    expect(result).toEqual({ ok: true, removed: '<handle 1>' });
    expect(options.handles).toEqual([{ text: '[Reminder] Call about [CODE_a1b2c3d4e5]', values: [STORED] }]);
    expect(writes[0].content).toBe('- [Reminder] Buy milk');
    expect(hashReminder).toHaveBeenCalledWith({ source: 'kb', content: 'Call about 482193' });
  });

  it('task_del and task_edit find by decoded text and clear the decoded content keys', async () => {
    const line = '[Task] Schedule daily 09:00 [UTC], Send [CODE_a1b2c3d4e5]';
    storeKB(`- ${line}`, [STORED]);
    const removed = await taskDel.run({ text: 'send 482193' }, flagged({}));
    expect(removed.ok).toBe(true);
    expect(writes[0].content).toBe('');
    const shownLine = '[Task] Schedule daily 09:00 [UTC], Send 482193';
    expect(clearExecutionState).toHaveBeenCalledWith(getTaskHash({ instruction: 'Send 482193', rawLine: shownLine }));

    storeKB(`- ${line}`, [STORED]);
    vi.clearAllMocks();
    const edited = await taskEdit.run({ find_text: 'send 482193', schedule_time: '10:00' }, flagged({}));
    expect(edited.ok).toBe(true);
    // The kept instruction is stored as it was (encoded), with its entries.
    expect(writes.at(-1).content.trim()).toBe('- [Task] Schedule daily 10:00 [UTC], Send [CODE_a1b2c3d4e5].');
    expect(writes.at(-1).values).toEqual([STORED]);
    expect(clearExecutionState).toHaveBeenCalledWith(getTaskHash({ instruction: 'Send 482193', rawLine: shownLine }));
    expect(clearExecutionState).toHaveBeenCalledWith(getTaskHash({ instruction: 'Send 482193', rawLine: '[Task] Schedule daily 10:00 [UTC], Send 482193' }));
  });

  it('saves nothing when a line cannot be decoded (the config read fails)', async () => {
    storeKB('- [Pinned] My code is [CODE_a1b2c3d4e5].', [STORED]);
    decodeStored.mockRejectedValueOnce(new Error('synthetic config failure'));
    const result = await kbDel.run({ statement: '[Pinned] My code is 482193' });
    expect(result.error).toBeDefined();
    expect(writes).toEqual([]);
    expect(host.holder).toBeNull();
  });
});

// What is stored is one line, whatever the tool's text holds, so an entry reads as one entry everywhere.
describe('an entry is one line', () => {
  const lines = () => writes.at(-1).content.split('\n').filter((line) => line.trim() !== '');
  const at = { schedule_days: 'daily', schedule_time: '09:00' };
  const tools = {
    kb_add: { run: (text, options) => kbAdd.run({ statement: text }, options), name: 'statement', start: '- [Pinned] ' },
    reminder_add: { run: (text, options) => reminderAdd.run({ text }, options), name: 'text', start: '- [Reminder] ' },
    task_add: { run: (text, options) => taskAdd.run({ text, ...at }, options), name: 'text', start: '- [Task] ' },
    task_edit: { run: (text, options) => taskEdit.run({ find_text: 'old words', text }, options), name: 'text', start: '- [Task] ', held: '- [Task] Schedule daily 08:00 [UTC], old words.' },
  };
  const KEPT = '- [Pinned] Kept.';
  const hold = (tool, values) => storeKB([KEPT, tools[tool].held].filter(Boolean).join('\n'), values);
  const each = Object.keys(tools);

  it.each(each.flatMap((tool) => ['Second line', 'DEL\n[Pinned] Kept', 'ADD\nSecond line', '- [Pinned] Second line', '[Task] Schedule daily 09:00 [UTC], second line'].map((more) => [tool, more])))(
    '%s stores a text of several lines as one: %j', async (tool, more) => {
      hold(tool);
      await tools[tool].run(`First line\n${more}`, {});
      expect(lines()).toHaveLength(2);
      expect(lines()[0]).toBe(KEPT);
      expect(lines()[1].startsWith(tools[tool].start)).toBe(true);
      expect(lines()[1].endsWith(`First line ${more.replaceAll('\n', ' ')}.`)).toBe(true);
    });

  it.each(each.flatMap((tool) => ['\n', '\r', '\r\n', '\v', '\f', '\u0085', '\u2028', '\u2029'].map((lineBreak) => [tool, lineBreak])))(
    '%s stores the line break %j as one space', async (tool, lineBreak) => {
      hold(tool);
      await tools[tool].run(`one${lineBreak}two`, {});
      expect(lines()).toHaveLength(2);
      expect(lines()[1]).toMatch(/one two\.$/);
    });

  it.each(each.flatMap((tool) => ['\r\n', '\n', '\u2028', '\u2029'].map((lineBreak) => [tool, lineBreak])))('%s writes a hidden value with the line break %j out on the line, and keeps the other ids', async (tool, lineBreak) => {
    hold(tool);
    const long = entry('c3d4e5f6a7', `part one${lineBreak}part two`);
    const given = { [tools[tool].name]: 'Keep [CODE_c3d4e5f6a7] with [CODE_b2c3d4e5f6]' };
    await tools[tool].run(`Keep part one${lineBreak}part two with 771234`, flagged(given, [FRESH, long]));
    expect(lines()).toHaveLength(2);
    expect(lines()[1]).toMatch(/Keep part one part two with \[CODE_b2c3d4e5f6\]\.$/);
    expect(writes.at(-1).values).toEqual([FRESH]);
    expect((await decodeStored(writes.at(-1).content, writes.at(-1).values)).split('\n').filter(Boolean)).toHaveLength(2);
  });

  it.each(each)('%s drops the marks that turn the text around and the tag characters', async (tool) => {
    hold(tool);
    await tools[tool].run('a\u202Ab\u202Ec\u2066d\u2069e\u{E0041}f\u{E007F}', {});
    expect(lines()[1]).toMatch(/abcdef\.$/);
  });

  it.each(each.flatMap((tool) => ['\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645 \u200F(\u06F3)', 'family \u{1F468}\u200D\u{1F469}\u200D\u{1F467} trip', 'two  spaces'].map((text) => [tool, text])))(
    '%s stores %j as written', async (tool, text) => {
      hold(tool);
      await tools[tool].run(text, {});
      expect(lines()[1].endsWith(`${text}.`)).toBe(true);
    });

  it.each(each.flatMap((tool) => [' ', '\n\t', '\u00A0'].map((blank) => [tool, blank])))('%s refuses the blank text %j and saves nothing', async (tool, blank) => {
    hold(tool);
    expect(await tools[tool].run(blank, {})).toEqual({ error: `missing ${tools[tool].name}` });
    expect(writes).toEqual([]);
  });

  it('task_edit given no text, or an empty one, keeps the instruction', async () => {
    for (const text of [undefined, '']) {
      hold('task_edit');
      await taskEdit.run({ find_text: 'old words', text, schedule_time: '10:00' }, {});
      expect(lines()[1]).toMatch(/^- \[Task\] Schedule daily 10:00 .*old words\.$/);
    }
  });

  it('a time or a date with more behind it stays on the task\'s line', async () => {
    hold('task_edit');
    await taskEdit.run({ find_text: 'old words', schedule_time: '10:00\nADD\nSecond line' }, {});
    expect(lines()).toHaveLength(2);
  });

  it('the content key is over the line as stored', async () => {
    await taskAdd.run({ text: 'one\ntwo', ...at }, {});
    const stored = lines()[0].replace(/^- /, '').replace(/\.$/, '');
    expect(clearExecutionState).toHaveBeenCalledWith(getTaskHash({ instruction: 'one two', rawLine: stored }));
  });

  it('kb_del removes only an entry that is the whole statement', async () => {
    storeKB(`${KEPT}\n- [Pinned] Other.`);
    expect((await kbDel.run({ statement: '[Pinned] Other\nDEL\n[Pinned] Kept' }, {})).error).toMatch(/not found/);
    expect(writes).toEqual([]);
  });

  it.each([['a tab', '[Pinned] Name\tKim'], ['a direction mark', '[Pinned] Phone \u202D555 0100\u202C'], ['no such character', '[Pinned] Plain']])(
    'kb_del deletes an entry stored with %s by its own text', async (_, text) => {
      storeKB(`${KEPT}\n- ${text}.`);
      expect(await kbDel.run({ statement: text }, {})).toBe('Removed from knowledge base.');
      expect(lines()).toEqual([KEPT]);
    });

  it('kb_del deletes the entry it was given, also below one whose hidden value spans lines', async () => {
    const key = '- [Pinned] Key [CODE_c3d4e5f6a7].';
    storeKB(`${key}\n${KEPT}\n- [Pinned] Other.`, [entry('c3d4e5f6a7', 'part one\npart two\npart three')]);
    expect(await kbDel.run({ statement: '[Pinned] Other' }, {})).toBe('Removed from knowledge base.');
    expect(lines()).toEqual([key, KEPT]);
    // And that entry itself, by its decoded words.
    storeKB(`${KEPT}\n${key}`, [entry('c3d4e5f6a7', 'part one\npart two\npart three')]);
    expect(await kbDel.run({ statement: '[Pinned] Key part one\npart two\npart three' }, {})).toBe('Removed from knowledge base.');
    expect(lines()).toEqual([KEPT]);
  });

  it.each(['kb_add', 'reminder_add', 'task_add', 'task_edit'])('%s takes a text of unseen characters only as no text', async (tool) => {
    hold(tool);
    expect((await tools[tool].run('\u{E0041}\n\u202E', {})).error).toBe(`missing ${tools[tool].name}`);
    expect(writes).toEqual([]);
  });
});

// The chat's numbers are its own. A saved text is read later, in a chat or a task with numbers of its own (#685, #687).
describe('a text to save that names an item by its number or ID', () => {
  const OLD = '- [Task] Schedule daily 09:00 [UTC], Send the old words';
  const at = { schedule_days: 'daily', schedule_time: '09:00' };
  const run = { task_add: (text, options = {}) => taskAdd.run({ text, ...at }, options), task_edit: (text, options = {}) => taskEdit.run({ find_text: 'old words', text }, options),
    reminder_add: (text, options = {}) => reminderAdd.run({ text, due_date: '2099/01/02' }, options), kb_add: (statement, options = {}) => kbAdd.run({ statement }, options) };
  const saved = (answer) => answer.ok === true || answer === 'Added to knowledge base.';
  const EMAIL = "the email's subject", EVENT = "the event's title", CONTACT = "the person's name instead", TEMPLATE = "the template's name", IN_WORDS = 'with the number in words', IDS = 'include item IDs';
  const texts = [
    ['Tell me whether [Email](2) still needs an answer', EMAIL], ['Tell me whether [Email](account1:/Inbox:letter@example.com) still needs an answer', EMAIL],
    ['Remind me of [Contact](3)', CONTACT], ['Remind me of [Contact](book-1:card-7)', CONTACT], ['Remind me of [Contact](3:1)', CONTACT],
    ['Prepare me for [Event](4)', EVENT], ['Prepare me for [Event](5:6)', EVENT], ['Prepare me for [Event](calendar-1:event-7)', EVENT],
    ['Answer new questions with [Template](7)', TEMPLATE], ['Answer new questions with [Template](template-made-up-1)', TEMPLATE],
    // The chat makes a link of these too, wherever it shows a text.
    ['Answer [Email 2] tomorrow', IN_WORDS], ['Answer Bob (Email 12)', IN_WORDS], ['Answer Email 2 tomorrow', IN_WORDS], ['Answer email 2 tomorrow', IN_WORDS],
    ['Email 2 people about it', IN_WORDS], ['Read the email 3 days before the trip', IN_WORDS], ['Send the Email 2024 report', IN_WORDS],
    // Checked as it would be saved: full-width brackets become plain ones, unseen characters go.
    ['Look at \u3010Email\u3011(2)', EMAIL], ['Look at [Email\u202E](2)', EMAIL],
    ['Read the email with unique_id: 2', IDS], ['Read the email with unique_id 2', IDS], ['Compare the emails (unique_id 2 and 3)', IDS], ['Read unique_ids: [2, 3]', IDS],
    ['Prepare me for Event_id: 4', IDS], ['Prepare me for event_id 5, 6', IDS], ['Remind me of contact_id = 3', IDS], ['Read message_id=2', IDS],
    ['Use template_id=7', IDS], ['Look at calendar_id: 3', IDS], ['Look in addressbook_id 1', IDS],
  ];

  it.each(Object.keys(run).flatMap((tool) => texts.map(([text, advice]) => [tool, text, advice])))('%s reads, asks and saves nothing for "%s"', async (tool, text, advice) => {
    storeKB(OLD);
    ctx.fsmSessions = {};
    host.acquires.length = 0;
    const { error } = await run[tool](text);
    expect(error).toMatch(/^A saved text must not /);
    expect(error).toContain(advice);
    expect(ctx.fsmSessions).toEqual({});
    expect(host.acquires).toEqual([]);
    expect(writes).toEqual([]);
  });

  // What people write: things by their name, brackets, counts, addresses. A web link is one, whatever its label.
  const ordinary = [
    'Tell me about new emails from bob@example.com', 'Tell me when I have more than 2 emails (3 on Monday)',
    'Answer new questions with my template Weekly report', 'Answer with the template "Invoice (2nd reminder)"', 'Use my [Weekly report] template',
    'Prepare me for the event Team meeting (Room 4)', 'Remind me of the meeting [Budget] (part 2)', 'Email Bob (my contact) at 9',
    'Read [the news](https://example.com/today) to me', 'See (https://example.com/a?id=2) and [1] for this', 'Look at [Event](https://example.com/meetup/4)',
    'Check [Contact](http://example.com/contact) for a new number', 'Remind me to [write to Bob](mailto:bob@example.com)',
    'Read https://example.com/show?event_id=42 to me', 'Read https://example.com/show?day=1&contact_id=42 to me', 'List each event_id and its title', 'Email two people about it', 'Read the emails of the last 2 days', 'Read email from 2 January', 'Write an email to the 2nd person', 'My email #42 is old', 'Check my email 9am every day', 'Check my voicemail 2 times a day',
    'Read https://example.com/show?my_event_id=42 to me', 'My order at the shop is #42', 'My order number is 42 (unique 7)',
  ];
  it.each(Object.keys(run).flatMap((tool) => ordinary.map((text) => [tool, text])))('%s saves the ordinary text "%s"', async (tool, text) => {
    storeKB(OLD);
    expect(saved(await run[tool](text))).toBe(true);
    expect(writes.at(-1).content).toContain(text);
  });

  it('the chat puts no email in an ordinary text, also when it gave every number in it to one', () => {
    const chat = createIsolatedContext();
    for (let n = 1; n <= 3000; n++) chat.idMap.set(n, `account1:/Inbox:letter-${n}@example.com`);
    for (const text of ordinary) expect(processLLMResponseLLMtoTB(text, chat)).toBe(text);
    // The refused ones it would show as a link to that email.
    for (const [text] of texts.filter(([, advice]) => advice === IN_WORDS)) expect(processLLMResponseLLMtoTB(text, chat)).toMatch(/\[email\]\(account1:\/Inbox:letter-\d+@example\.com\)/i);
  });

  it.each(Object.keys(run))('%s gives a refused text the same answer whatever it holds', async (tool) => {
    storeKB(OLD);
    const { error } = await run[tool]('Email 2 people about it');
    const grouped = entry('d4e5f6a7b8', '4821 9302');
    const options = flagged({ [tool === 'kb_add' ? 'statement' : 'text']: `My code for work email [CODE_${grouped.id}]` }, [grouped]);
    expect(await run[tool](`My code for work email ${grouped.value}`, options)).toEqual({ error });
    expect(options.handles).toEqual([]);
    expect(writes).toEqual([]);
  });

  it.each(Object.keys(run))('%s saves the same wish once it names the email by its subject', async (tool) => {
    storeKB(OLD);
    const { error } = await run[tool]('Answer [Email](2) tomorrow');
    expect(error).toContain('Call the tool again');
    expect(writes).toEqual([]);
    expect(saved(await run[tool]('Answer the email "Made-up trip plan" tomorrow'))).toBe(true);
    expect(writes).toHaveLength(1);
    expect(writes[0].content).toContain('Answer the email "Made-up trip plan" tomorrow');
  });

  it('a reminder and a note that already hold a number stay when another is added', async () => {
    const held = '- [Reminder] Answer [Email](1)\n- [Pinned] The trip plan is in [Email](2).';
    storeKB(held);
    expect(saved(await run.reminder_add('Call the club'))).toBe(true);
    expect(saved(await run.kb_add('I like tea'))).toBe(true);
    for (const { content } of writes) expect(content.startsWith(held)).toBe(true);
    expect(writes).toHaveLength(2);
  });

  it('task_edit changes the time of a task that already holds a number, and its text stays', async () => {
    storeKB('- [Task] Schedule daily 09:00 [UTC], Look at [Email](2)');
    expect((await taskEdit.run({ find_text: 'look at', schedule_time: '10:00' }, {})).ok).toBe(true);
    expect(writes.at(-1).content.trim()).toBe('- [Task] Schedule daily 10:00 [UTC], Look at [Email](2).');
  });
});

describe('a tool that asks before it saves', () => {
  const TASK = '[Task] Schedule daily 09:00 [UTC], Send [CODE_a1b2c3d4e5]';
  const KB = `- [Pinned] My code is [CODE_a1b2c3d4e5]\n- ${TASK}`;
  const ask = async (name, args, options) => askedBy(await import(`../chat/tools/${name}.js`), ctx, args, options);
  // Each tool, the lines its card shows, and the text saved once the user confirmed.
  const cases = {
    kb_add: {
      args: { statement: 'New code\n771234' }, options: () => flagged({ statement: 'New code\n[CODE_b2c3d4e5f6]' }),
      lines: [{ text: '[Pinned] New code 771234' }], saved: /^- \[Pinned\] New code \[CODE_b2c3d4e5f6\]\.?$/m,
    },
    // The words match in any letter case; the card shows the entry as it is stored.
    kb_del: { args: { statement: '[pinned] MY code is 482193.' }, lines: [{ text: '[Pinned] My code is 482193' }], saved: new RegExp(`^- \\[Task\\]`) },
    task_add: {
      args: { text: 'Send 771234', schedule_days: 'mon,fri', schedule_time: '08:00', timezone: 'UTC' }, options: () => flagged({ text: 'Send [CODE_b2c3d4e5f6]' }),
      lines: [{ label: 'Runs', value: expect.stringMatching(/^mon,fri 08:00 \(.+\)$/) }, { label: 'What it does', text: 'Send 771234' }],
      saved: /^- \[Task\] Schedule mon,fri 08:00 \[[^\]]+\], Send \[CODE_b2c3d4e5f6\]\.?$/m,
    },
    task_edit: {
      args: { find_text: 'send 482193', schedule_time: '10:00' },
      lines: [
        { label: 'Now:' }, { label: 'Runs', value: 'daily 09:00 (UTC)' }, { label: 'What it does', text: 'Send 482193' },
        { label: 'New:' }, { label: 'Runs', value: 'daily 10:00 (UTC)' }, { label: 'What it does', text: 'Send 482193' },
      ],
      saved: /^- \[Task\] Schedule daily 10:00 \[UTC\], Send \[CODE_a1b2c3d4e5\]\.?$/m,
    },
    task_del: {
      args: { text: 'send 482193' }, lines: [{ label: 'Runs', value: 'daily 09:00 (UTC)' }, { label: 'What it does', text: 'Send 482193' }],
      saved: /^- \[Pinned\] My code is \[CODE_a1b2c3d4e5\]$/,
    },
  };
  const names = Object.keys(cases);

  it.each(names)('%s shows the whole text as it is saved, and saves only once confirmed', async (name) => {
    const { args, options = () => flagged({}), lines, saved } = cases[name];
    storeKB(KB, [STORED]);
    const { card, yes } = await ask(name, args, options());
    expect(card.lines).toEqual(lines);
    expect(writes).toEqual([]);
    expect((await yes()).error).toBeUndefined();
    expect(writes).toHaveLength(1);
    expect(writes[0].content).toMatch(saved);
  });

  it.each(names)('%s with nobody to ask saves nothing', async (name) => {
    storeKB(KB, [STORED]);
    const tool = await import(`../chat/tools/${name}.js`);
    expect(tool.fsm).toBe(true);
    for (const options of [{}, { callId: 'call-1', headlessRun: {} }]) {
      expect((await tool.run(cases[name].args, { ...cases[name].options?.() ?? flagged({}), ...options })).error).toContain('requires user interaction');
    }
    expect(writes).toEqual([]);
  });

  it.each(['kb_del', 'task_edit', 'task_del'])('%s changes nothing when the line it showed was replaced meanwhile', async (name) => {
    const { args } = cases[name];
    storeKB(KB, [STORED]);
    const { yes } = await ask(name, args, flagged({}));
    storeKB(KB.replace('[Pinned] My code is', '[pinned] my code is').replace(', Send [', ', Then send ['), [STORED]);
    expect((await yes()).error).toMatch(/changed while the confirmation was open/);
    expect(writes).toEqual([]);
  });

  it.each(names)('%s keeps what was added elsewhere while its card was open', async (name) => {
    const { args, options = () => flagged({}) } = cases[name];
    storeKB(KB, [STORED]);
    const { yes } = await ask(name, args, options());
    storeKB(`${KB}\n- [Pinned] Added elsewhere`, [STORED]);
    await yes();
    expect(writes[0].content).toContain('[Pinned] Added elsewhere');
  });

  it('a text already in the knowledge base, or not in it, asks nothing', async () => {
    storeKB('- [Pinned] I like tea.');
    const [add, del] = [await import('../chat/tools/kb_add.js'), await import('../chat/tools/kb_del.js')];
    expect((await add.run({ statement: 'I like tea.' }, { callId: 'call-1' })).fsm).toBeUndefined();
    expect((await del.run({ statement: '[Pinned] I like coffee' }, { callId: 'call-1' })).error).toMatch(/not found/);
  });

  // An entry saved again: the tool, what its line starts with, its argument, and its answer when only a missing value was filled in.
  const FILLED = 'No change (duplicate or unchanged).';
  const ADDING = [['kb_add', '[Pinned]', 'statement', (answer) => answer === FILLED], ['reminder_add', '[Reminder]', 'text', (answer) => answer.ok === true]];
  const again = async (name, argument, value = FRESH) => (await import(`../chat/tools/${name}.js`)).run(
    { [argument]: `My code is ${value.value}` }, { callId: 'call-1', ...flagged({ [argument]: `My code is [CODE_${value.id}]` }, [value]) });

  it.each(ADDING)('%s of an entry whose line lacks its hidden value adds the value: no question, no second line', async (name, start, argument, filled) => {
    const text = `- [Pinned] Other [CODE_a1b2c3d4e5].\n- ${start} My code is [CODE_b2c3d4e5f6].`;
    storeKB(text, [STORED]);
    expect(await again(name, argument)).toSatisfy(filled);
    expect(writes).toHaveLength(1);
    expect(writes[0].content).toBe(text);
    expect(writes[0].values).toEqual([STORED, FRESH]);
  });

  it.each(ADDING)('%s of an entry with two hidden values, one of them missing and its id in capitals, adds that one', async (name, start, argument) => {
    const text = `- [Pinned] Other [CODE_a1b2c3d4e5].\n- ${start} My codes are [CODE_a1b2c3d4e5] and [CODE_B2C3D4E5F6].`;
    storeKB(text, [STORED]);
    const tool = await import(`../chat/tools/${name}.js`);
    await tool.run({ [argument]: 'My codes are 482193 and 771234' },
      { callId: 'call-1', ...flagged({ [argument]: 'My codes are [CODE_a1b2c3d4e5] and [CODE_b2c3d4e5f6]' }) });
    expect(writes).toHaveLength(1);
    expect(writes[0].content).toBe(text);
    expect(writes[0].values).toEqual(expect.arrayContaining([STORED, FRESH]));
  });

  it.each(ADDING)('%s of an entry that is there with its value, or reads exactly the same, changes nothing', async (name, start, argument) => {
    const other = entry('c3d4e5f6a7', FRESH.value);
    const forms = {
      'with its value': [`- ${start} My code is [CODE_b2c3d4e5f6].`, [FRESH]],
      'its words in another case': [`- ${start} MY code is [CODE_b2c3d4e5f6].`, [FRESH]],
      'its value written out': [`- ${start} My code is 771234.`, []],
      'its value under another id': [`- ${start} My code is [CODE_c3d4e5f6a7].`, [other]],
    };
    for (const [form, [line, values]] of Object.entries(forms)) {
      storeKB(line, values);
      expect(await again(name, argument), form).toMatch(/^No change/);
    }
    expect(writes).toEqual([]);
  });

  it.each(ADDING)('%s of an entry whose stored value spans lines finds it as the one line it reads as', async (name, start, argument) => {
    const spans = entry('c3d4e5f6a7', '77\n1234');
    storeKB(`- ${start} My code is [CODE_c3d4e5f6a7].`, [spans]);
    expect(await again(name, argument, spans)).toMatch(/^No change/);
    expect(writes).toEqual([]);
  });

  it.each(ADDING)('%s of an entry whose hidden value differs only in letter case, or in a curly quote, is a new entry', async (name, start, argument) => {
    const held = (value) => [`- ${start} My code is [CODE_c3d4e5f6a7].`, [entry('c3d4e5f6a7', value)]];
    const writtenOut = (value) => [`- ${start} My code is ${value}.`, []];
    for (const [[line, values], value] of [held, writtenOut].flatMap((form) => [[form('Sunny123'), 'sunny123'], [form('It\u2019s4U'), "It's4U"]])) {
      storeKB(line, values);
      const answer = await again(name, argument, entry('d4e5f6a7b8', value));
      expect(name === 'kb_add' ? answer.fsm : answer.ok).toBe(true);
    }
    // A knowledge base entry waits for the user's yes; a reminder is saved at once, below the line that stays.
    expect(writes.map(({ content }) => content.split('\n').length)).toEqual(name === 'kb_add' ? [] : [2, 2, 2, 2]);
  });

  it('task_add of a task already there changes nothing; one whose line lacks its value takes it once confirmed', async () => {
    const args = { text: 'Send 771234', schedule_days: 'daily', schedule_time: '09:00' };
    const options = () => flagged({ text: 'Send [CODE_b2c3d4e5f6]' });
    storeKB('');
    await (await ask('task_add', args, options())).yes();
    const [{ content }] = writes.splice(0);
    const tool = await import('../chat/tools/task_add.js');
    for (const [text, values] of [[content, [FRESH]], [content.replace('[CODE_b2c3d4e5f6]', '771234'), []]]) {
      storeKB(text, values);
      expect(await tool.run(args, { callId: 'call-1', ...options() })).toMatch(/^No change/);
    }
    // What a task does when it runs changes with its value, so the user sees it first.
    storeKB(content.trim(), []);
    const { yes } = await ask('task_add', args, options());
    expect(writes).toEqual([]);
    await yes();
    expect(writes).toHaveLength(1);
    expect(writes[0].content).toBe(content.trim());
    expect(writes[0].values).toEqual([FRESH]);
  });

  it('kb_add does not add an entry unasked when its line is removed while the value is filled in', async () => {
    let reads = 0;
    storeKB('- [Pinned] My code is [CODE_b2c3d4e5f6].');
    const text = host.text;
    host.text = async (field) => (++reads === 1 ? text(field) : '');
    const tool = await import('../chat/tools/kb_add.js');
    await tool.run({ statement: 'My code is 771234' }, { callId: 'call-1', ...flagged({ statement: 'My code is [CODE_b2c3d4e5f6]' }) });
    expect(reads).toBe(1);
    expect(writes).toHaveLength(1);
  });

  it('a task deleted from the Tasks tab, where the user pressed Delete, is not asked about again', async () => {
    storeKB(KB, [STORED]);
    const tool = await import('../chat/tools/task_del.js');
    const answer = await tool.run({ text: '[Task] Schedule daily 09:00 [UTC], Send 482193' }, { labels: [['kb', 'read 1']] });
    expect(answer).toMatchObject({ ok: true });
    // Exactly the labels the tab showed for it go, with no text kept.
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ field: 'kb', captured: [['kb', 'read 1']], content: '' });
  });

  it('a task that runs once shows its date; a line in no known format is shown as it stands', async () => {
    const date = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10).replaceAll('-', '/');
    const once = await ask('task_add', { text: 'Send the report', schedule_date: date, schedule_time: '08:00', timezone: 'UTC' });
    expect(once.card.lines).toEqual([
      { label: 'Runs once', value: expect.stringMatching(new RegExp(`^${date} 08:00 \\(.+\\)$`)) }, { label: 'What it does', text: 'Send the report' },
    ]);
    storeKB('- [Task] Water the plants');
    const { card } = await ask('task_del', { text: 'water the plants' });
    expect(card.lines).toEqual([{ text: '[Task] Water the plants' }]);
  });
});
