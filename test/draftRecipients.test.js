/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// draftRecipients.test.js: the lines a draft's window shows for the recipients the assistant added, from the change
// to the draft to the bubble below its text, through the shipped experiment and Thunderbird's own address parser.

import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkAgainst } from './helpers/calendarSchemaCheck.js';
import { tmContact } from './helpers/contactText.js';
import { tbHeaderParser } from './helpers/tbComposeRecipients.js';

vi.mock('../agent/modules/idbStorage.js', () => ({}));
vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn() }));
vi.mock('../chat/modules/helpers.js', () => ({}));
vi.mock('../compose/modules/autocompleteGenerator.js', () => ({}));
vi.mock('../compose/modules/edit.js', () => ({}));

const TAB = 7;
const NOBODY = { to: [], cc: [], bcc: [] };
const EXPERIMENT = JSON.parse(readFileSync('manifest.json', 'utf8')).experiment_apis.tmComposeRecipients;
const [schema] = JSON.parse(readFileSync(EXPERIMENT.schema, 'utf8'));
const windows = [];
let experiment;
let session;
let books;
let drafts;
let contactsRead;
let closeTab;

/** A draft window: its recipients as header text by field, each also a pill in its field's row. A changed recipient keeps
 * its pill, whose text Thunderbird holds in the attribute `fullAddress`. */
function draftWindow(recipients) {
  const { window: win } = new JSDOM('<div id="recipientsContainer"><div class="to"></div><div class="cc"></div><div class="bcc"></div></div><div id="messageArea"><editor id="messageEditor"></editor><findbar id="FindToolbar"></findbar></div>');
  windows.push(win);
  const fields = {};
  win.set = (changes) => {
    Object.assign(fields, changes);
    for (const [field, text] of Object.entries(changes)) {
      const row = win.document.querySelector(`#recipientsContainer .${field}`);
      if (!text) row.replaceChildren();
      else {
        const pill = row.firstChild ?? win.document.createElement('mail-address-pill');
        pill.setAttributeNS(null, 'fullAddress', text);
        if (!row.firstChild) row.append(pill);
      }
    }
  };
  win.GetComposeDetails = () => ({ ...fields });
  win.gCurrentIdentity = { doCc: false, doCcList: '', doBcc: false, doBccList: '' };
  win.set(recipients);
  return win;
}

const bubble = (win = drafts.get(TAB)) => win.document.getElementById('messageEditor').nextElementSibling.shadowRoot;
const lines = (win) => (bubble(win) ? [...bubble(win).querySelectorAll('.text > div')].map((row) => row.textContent) : []);
const button = (label) => [...bubble().querySelectorAll('button')].find((element) => element.textContent === label);
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

/** The arguments as Thunderbird checks them: a call or an event schema.json does not declare is refused. */
function declared({ name, parameters }, args) {
  expect(args).toHaveLength(parameters.length);
  parameters.forEach((parameter, index) => checkAgainst(parameter, args[index], `${name}.${parameter.name}`));
}

/** The background page as it starts, also after it slept: it registers its own listeners. */
async function startBackground() {
  vi.resetModules();
  await import('../compose/background.js');
  draftRecipients = await import('../compose/modules/draftRecipients.js');
}

let draftRecipients;
beforeEach(async () => {
  vi.resetModules();
  session = {};
  drafts = new Map();
  contactsRead = 0;
  books = [];
  const Experiment = runInNewContext(`${readFileSync(EXPERIMENT.parent.script, 'utf8')};tmComposeRecipients;`, {
    ChromeUtils: { importESModule: (url) => ({
      ExtensionCommon: {
        ExtensionAPIPersistent: class {},
        // As Thunderbird registers a listener of a persistent event.
        EventManager: class {
          constructor({ module, event, extensionApi }) {
            // The name Thunderbird finds the experiment by to wake a sleeping background.
            expect(module).toBe('tmComposeRecipients');
            Object.assign(this, { event, extensionApi });
          }
          api() { return { addListener: (listener) => this.extensionApi.PERSISTENT_EVENTS[this.event]({ fire: { async: (...args) => {
            declared(schema.events.find(({ name }) => name === this.event), args);
            return listener(...args);
          } } }) }; }
        },
      },
      MailServices: { headerParser: tbHeaderParser('145') },
      parseEncodedAddrHeader: undefined,
      url,
    }) },
    Services: {},
  });
  experiment = new Experiment();
  const { tmComposeRecipients } = experiment.getAPI({ extension: { tabManager: { get: (id) => ({ type: 'messageCompose', nativeTab: drafts.get(id) ?? { closed: true } }) } } });
  for (const method of schema.functions) {
    const run = tmComposeRecipients[method.name];
    tmComposeRecipients[method.name] = async (...args) => { declared(method, args); return run(...args); };
  }
  globalThis.messenger = globalThis.browser = {
    tmComposeRecipients,
    runtime: { getURL: (url) => url, onMessage: { addListener() {}, removeListener() {} } },
    scripting: { compose: { unregisterScripts: async () => {}, registerScripts: async () => {} } },
    compose: { onBeforeSend: { addListener() {} } },
    tabs: { onRemoved: { addListener: (listener) => { closeTab = listener; } } },
    storage: {
      onChanged: { addListener() {} },
      session: {
        get: async (key) => structuredClone(key in session ? { [key]: session[key] } : {}),
        set: async (values) => { Object.assign(session, structuredClone(values)); },
        remove: async (key) => { delete session[key]; },
      },
    },
    tmPrefs: { getStringSafe: async (name, fallback) => (name === 'ldap_2.servers.history.uid' ? 'collected' : fallback) },
    tmContact: tmContact(),
    addressBooks: {
      list: async () => { contactsRead += 1; return books; },
      contacts: { list: async (id) => books.find((book) => book.id === id).contacts },
    },
  };
  await startBackground();
});
afterEach(() => {
  for (const win of windows.splice(0)) win.close();
  delete globalThis.browser;
  delete globalThis.messenger;
});

const open = (recipients, tabId = TAB) => { drafts.set(tabId, draftWindow(recipients)); return drafts.get(tabId); };
const card = (id, name, email, more = '') => ({ id, vCard: `BEGIN:VCARD\r\nVERSION:4.0\r\nFN:${name}\r\nN:${name.split(' ')[1]};${name.split(' ')[0]};;;\r\nEMAIL:${email}\r\n${more}END:VCARD\r\n` });

/** An edit of an open draft: the user's words, then the assistant's change to the recipients. */
async function edit(words, changes, tabId = TAB) {
  await draftRecipients.addWords(tabId, [words]);
  const before = await browser.tmComposeRecipients.read(tabId);
  drafts.get(tabId).set(changes);
  await draftRecipients.nameAdded(tabId, before);
}

describe('an edit of an open draft', () => {
  it('names a recipient the words did not ask for, below the text and outside the email', async () => {
    const win = open({ to: 'Ann <ann@example.com>' });
    await edit('make it shorter', { cc: 'Records <records@example.net>' });
    expect(lines()).toEqual(['Added to Cc: records@example.net']);
    expect(win.document.getElementById('messageEditor').childNodes).toHaveLength(0);
  });

  it('names nobody the words ask for, and nobody who was there before', async () => {
    open({ to: 'Ann <ann@example.com>', cc: 'Dana@Example.org' });
    await edit('copy records@example.net', { cc: 'dana@example.org, records@example.net' });
    expect(bubble()).toBeNull();
  });

  it('keeps the first line when a second edit adds someone else, and shows one line a field', async () => {
    open({ to: 'Ann <ann@example.com>' });
    await edit('make it shorter', { cc: 'records@example.net' });
    await edit('friendlier', { bcc: 'dana@example.org' });
    expect(lines()).toEqual(['Added to Cc: records@example.net', 'Added to Bcc: dana@example.org']);
    await edit('one more line of thanks', {});
    expect(lines()).toEqual(['Added to Cc: records@example.net', 'Added to Bcc: dana@example.org']);
  });

  it('counts the words of the draft\'s earlier edits', async () => {
    open({ to: 'Ann <ann@example.com>' });
    await edit('later we copy records@example.net', {});
    await edit('do it now', { cc: 'records@example.net' });
    expect(bubble()).toBeNull();
  });

  it('keeps each draft\'s words and lines apart', async () => {
    open({ to: 'Ann <ann@example.com>' });
    const other = open({ to: 'Kim <kim@example.com>' }, 8);
    await edit('copy records@example.net', { cc: 'records@example.net' });
    await edit('make it shorter', { cc: 'records@example.net' }, 8);
    expect(bubble()).toBeNull();
    expect(lines(other)).toEqual(['Added to Cc: records@example.net']);
  });
});

describe('an address the account always copies', () => {
  it('has no line, and leaves the one recipient of a new email the only one', async () => {
    const win = open({ to: 'Kim <kim@example.net>', bcc: 'Archive <archive@example.com>, records@example.net' });
    win.gCurrentIdentity = { doCc: false, doCcList: 'records@example.net', doBcc: true, doBccList: 'ARCHIVE@example.com' };
    await draftRecipients.nameAdded(TAB, null);
    expect(lines()).toEqual(['Added to To: kim@example.net', 'Added to Bcc: records@example.net']);
    win.set({ bcc: 'Archive <archive@example.com>' });
    open({ to: 'Kim <kim@example.net>', cc: 'copy@example.com' }, 8).gCurrentIdentity = { doCc: true, doCcList: 'copy@example.com' };
    await draftRecipients.nameAdded(8, null);
    expect(lines(drafts.get(8))).toEqual([]);
  });

  it('has one in another field, or from an account whose setting is off', async () => {
    const copies = { doCc: false, doCcList: '', doBcc: true, doBccList: 'archive@example.com' };
    const win = open({ to: 'Ann <ann@example.com>' });
    win.gCurrentIdentity = copies;
    await edit('make it shorter', { cc: 'archive@example.com', bcc: 'archive@example.com' });
    expect(lines()).toEqual(['Added to Cc: archive@example.com']);
    win.gCurrentIdentity = { ...copies, doBcc: false };
    win.set({ cc: '', bcc: '' });
    await edit('make it shorter', { bcc: 'archive@example.com' });
    expect(lines()).toEqual(['Added to Bcc: archive@example.com']);
  });
});

describe('the lines', () => {
  const many = ['a', 'b', 'c', 'd', 'e'].map((name) => `${name}@example.net`);

  it('show three addresses of a field, and all of them on Show all', async () => {
    open({ to: 'Ann <ann@example.com>' });
    await edit('make it shorter', { cc: many.join(', ') });
    expect(lines()).toEqual(['Added to Cc: a@example.net, b@example.net, c@example.net and 2 more']);
    button('Show all').click();
    expect(lines()).toEqual([`Added to Cc: ${many.join(', ')}`]);
    expect(button('Show all')).toBeUndefined();
  });

  it('have no Show all when they show everyone', async () => {
    open({ to: 'Ann <ann@example.com>' });
    await edit('make it shorter', { cc: many.slice(0, 3).join(', ') });
    expect(button('Show all')).toBeUndefined();
  });

  it('go when the user closes them, and a later edit names only whom it adds', async () => {
    open({ to: 'Ann <ann@example.com>' });
    await edit('make it shorter', { cc: 'records@example.net' });
    button('Close').click();
    await settle();
    expect(bubble()).toBeNull();
    await edit('friendlier', { bcc: 'dana@example.org' });
    expect(lines()).toEqual(['Added to Bcc: dana@example.org']);
  });

  it('drop an address the user takes out of the draft, and go with the last one', async () => {
    const win = open({ to: 'Ann <ann@example.com>' });
    await edit('make it shorter', { cc: 'records@example.net, dana@example.org' });
    win.set({ cc: 'dana@example.org' });
    await settle();
    expect(lines()).toEqual(['Added to Cc: dana@example.org']);
    win.set({ cc: '' });
    await settle();
    expect(bubble()).toBeNull();
  });

  it('stay as they are when the user adds someone', async () => {
    const win = open({ to: 'Ann <ann@example.com>' });
    await edit('make it shorter', { cc: 'records@example.net, a@example.net, b@example.net, c@example.net' });
    button('Show all').click();
    win.set({ bcc: 'dana@example.org' });
    await settle();
    expect(lines()).toEqual(['Added to Cc: records@example.net, a@example.net, b@example.net, c@example.net']);
  });

  it('are shown again after the background slept', async () => {
    open({ to: 'Ann <ann@example.com>' });
    await edit('copy dana@example.org later', { cc: 'records@example.net' });
    experiment.listeners.onChanged.clear();
    experiment.listeners.onLinesClosed.clear();
    await startBackground();
    await edit('now', { bcc: 'dana@example.org, kim@example.com' });
    expect(lines()).toEqual(['Added to Cc: records@example.net', 'Added to Bcc: kim@example.com']);
  });

  it('and the words are forgotten with the window; the add-on takes its lines along when it stops', async () => {
    const win = open({ to: 'Ann <ann@example.com>' });
    await edit('make it shorter', { cc: 'records@example.net' });
    experiment.onShutdown();
    expect(bubble()).toBeNull();
    win.set({ cc: '' });
    await settle();
    expect(session[`draftRecipients:${TAB}`].named).toHaveLength(1);
    await closeTab(TAB, { windowId: 1, isWindowClosing: true });
    expect(session).toEqual({});
  });

  it.each([['onChanged', (win) => win.set({ cc: '' })], ['onLinesClosed', () => button('Close').click()]])('wake a sleeping background once with %s, and tell it the tab only', async (event, act) => {
    const win = open({ to: 'Ann <ann@example.com>' });
    await edit('make it shorter', { cc: 'records@example.net' });
    experiment.listeners[event].clear();
    const sleeping = vi.fn();
    const awake = vi.fn();
    const registration = experiment.PERSISTENT_EVENTS[event]({ fire: { async: sleeping } });
    registration.convert({ async: awake });
    act(win);
    await settle();
    expect(sleeping).not.toHaveBeenCalled();
    expect(awake.mock.calls).toEqual([[TAB]]);
    registration.unregister();
    expect(experiment.listeners[event].size).toBe(0);
  });

  it('ask once for a change after several edits, and let a closed window go', async () => {
    const win = open({ to: 'Ann <ann@example.com>' });
    await edit('make it shorter', { cc: 'records@example.net' });
    await edit('friendlier', { bcc: 'dana@example.org' });
    await settle();
    const emit = vi.spyOn(experiment, 'emit');
    win.set({ cc: '' });
    await settle();
    expect(emit.mock.calls).toEqual([['onChanged', TAB]]);
    win.dispatchEvent(new win.Event('unload'));
    expect([experiment.observers.size, experiment.bubbles.size]).toEqual([0, 0]);
  });

  it('leave the cursor in the text when a button is pressed', async () => {
    const win = open({ to: 'Ann <ann@example.com>' });
    await edit('make it shorter', { cc: 'records@example.net' });
    const press = new win.MouseEvent('mousedown', { bubbles: true, cancelable: true });
    button('Close').dispatchEvent(press);
    expect(press.defaultPrevented).toBe(true);
  });

  it('name a recipient without an address by the text it has', async () => {
    open({ to: 'Ann <ann@example.com>' });
    await edit('make it shorter', { cc: 'records' });
    expect(lines()).toEqual(['Added to Cc: records']);
  });

  it('do not break a later change when the window closed meanwhile', async () => {
    await draftRecipients.nameAdded(99, null);
    open({ cc: 'records@example.net' });
    await draftRecipients.nameAdded(TAB, null);
    expect(lines()).toEqual(['Added to Cc: records@example.net']);
  });
});

describe('the one recipient of a new email', () => {
  const start = async (to) => { await closeTab(TAB); open({ to }); await draftRecipients.nameAdded(TAB, null); return lines(); };

  it('has no line while To shows the address', async () => {
    expect(await start('Kim <kim@example.net>')).toEqual([]);
    expect(await start('kim@example.net')).toEqual([]);
  });

  it('has one when a long name leaves no room for the address', async () => {
    expect(await start('Kim of the Accounts Department <stranger@example.net>')).toEqual(['Added to To: stranger@example.net']);
  });

  it('counts name and address together, up to 40 characters', async () => {
    const name = (length) => 'K'.repeat(length - ' <kim@example.net>'.length);
    expect(await start(`${name(40)} <kim@example.net>`)).toEqual([]);
    expect(await start(`${name(41)} <kim@example.net>`)).toEqual(['Added to To: kim@example.net']);
  });

  it('always has one when the name looks like an address or holds a character that shows nothing', async () => {
    expect(await start('"dana@example.com" <stranger@example.net>')).toEqual(['Added to To: stranger@example.net']);
    expect(await start('"a@b" <s@example.net>')).toEqual(['Added to To: s@example.net']);
    expect(await start('"Kim\u3164" <s@example.net>')).toEqual(['Added to To: s@example.net']);
    // Thunderbird itself takes this one, which turns the text around, out of a name: To shows the address.
    expect(await start('"Kim\u202E" <s@example.net>')).toEqual([]);
  });
});

describe('contacts', () => {
  const copyDana = async () => { open({ to: 'Ann <ann@example.com>' }); await edit('copy Dana', { cc: 'dana@example.org' }); return lines(); };
  const NAMED = ['Added to Cc: dana@example.org'];

  it('of a book the user fills say who a name means', async () => {
    books = [{ id: 'own', remote: false, contacts: [card('1', 'Dana Reed', 'dana@example.org')] }];
    expect(await copyDana()).toEqual([]);
  });

  it.each([
    ['Thunderbird collected', () => { books = [{ id: 'collected', remote: false, contacts: [card('1', 'Dana Reed', 'dana@example.org')] }]; }],
    ['of a book on a server', () => { books = [{ id: 'server', remote: true, contacts: [card('1', 'Dana Reed', 'dana@example.org')] }]; }],
    ['the assistant saved', async () => {
      books = [{ id: 'own', remote: false, contacts: [card('1', 'Dana Reed', 'dana@example.org')] }];
      const { markSavedByAssistant } = await import('../agent/modules/userContacts.js');
      await markSavedByAssistant('0');
      await markSavedByAssistant('1');
    }],
    ['that share the name', () => { books = [{ id: 'own', remote: false, contacts: [card('1', 'Dana Reed', 'dana@example.org'), card('2', 'Dana Hill', 'hill@example.org')] }]; }],
    ['in a book that cannot be read', () => {
      books = [{ id: 'own', remote: false, contacts: [card('1', 'Dana Reed', 'dana@example.org')] }];
      browser.addressBooks.contacts.list = async () => { throw new Error('unreadable'); };
    }],
  ])('%s ask for nobody', async (_, given) => {
    await given();
    expect(await copyDana()).toEqual(NAMED);
  });

  it('are not read when the words hold the address', async () => {
    open({ to: 'Ann <ann@example.com>' });
    await edit('copy dana@example.org', { cc: 'dana@example.org' });
    expect(contactsRead).toBe(0);
  });
});

describe('while an address book is read', () => {
  let read;
  /** An edit whose look at the address books waits for `read()`. */
  function editWaiting(...args) {
    const { list } = browser.addressBooks;
    browser.addressBooks.list = () => new Promise((resolve) => { read = () => { browser.addressBooks.list = list; resolve(list()); }; });
    return edit(...args);
  }

  it('a recipient the user takes out is not named', async () => {
    const win = open({ to: 'Ann <ann@example.com>' });
    const edited = editWaiting('make it shorter', { cc: 'records@example.net' });
    await settle();
    win.set({ cc: '' });
    read();
    await edited;
    await settle();
    expect(bubble()).toBeNull();
  });

  it('Close takes the lines it showed, not the one still to come', async () => {
    open({ to: 'Ann <ann@example.com>' });
    await edit('make it shorter', { cc: 'records@example.net' });
    const edited = editWaiting('friendlier', { bcc: 'dana@example.org' });
    await settle();
    button('Close').click();
    await settle();
    read();
    await edited;
    await settle();
    expect(lines()).toEqual(['Added to Bcc: dana@example.org']);
  });

  it('another draft waits its turn and gets its own line', async () => {
    const first = open({ to: 'Ann <ann@example.com>' });
    const second = open({ to: 'Kim <kim@example.com>' }, 8);
    const edits = [editWaiting('make it shorter', { cc: 'records@example.net' })];
    await settle();
    edits.push(edit('copy records@example.net', { cc: 'records@example.net', bcc: 'dana@example.org' }, 8));
    await settle();
    read();
    await Promise.all(edits);
    expect(lines(first)).toEqual(['Added to Cc: records@example.net']);
    expect(lines(second)).toEqual(['Added to Bcc: dana@example.org']);
  });
});
