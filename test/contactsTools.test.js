/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// contactsTools.test.js — Tests for chat/tools/contacts_add.js, contacts_edit.js, contacts_delete.js
//
// Tests contacts tool normalizeArgs, vCard building/updating, run() with mocked browser APIs.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { tmContact } from './helpers/contactText.js';

// ---------------------------------------------------------------------------
// globalThis.browser mock
// ---------------------------------------------------------------------------
const storageData = {};
const createdContacts = [];
const updatedContacts = [];

globalThis.browser = {
  tmContact: tmContact(),
  storage: {
    local: {
      get: vi.fn(async (keysOrDefault) => {
        if (typeof keysOrDefault === 'string') {
          return { [keysOrDefault]: storageData[keysOrDefault] ?? undefined };
        }
        const result = {};
        for (const [k, def] of Object.entries(keysOrDefault)) {
          result[k] = storageData[k] !== undefined ? storageData[k] : def;
        }
        return result;
      }),
      set: vi.fn(async (obj) => {
        for (const [k, v] of Object.entries(obj)) storageData[k] = v;
      }),
    },
    session: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) },
  },
  addressBooks: {
    list: vi.fn(async () => [{ id: 'book1', name: 'Personal' }]),
    contacts: {
      create: vi.fn(async (parentId, vCard) => {
        const id = `contact-${createdContacts.length + 1}`;
        createdContacts.push({ parentId, vCard, id });
        return id;
      }),
      list: vi.fn(async function storedContacts(parentId) {
        if (parentId !== 'book1') return [];
        return [{
          id: 'existing-contact',
          parentId: 'book1',
          vCard: 'BEGIN:VCARD\nVERSION:3.0\nFN:Old Name\nN:Name;Old;;;\nEMAIL;TYPE=PREF:old@example.com\nEND:VCARD',
        }];
      }),
      get: vi.fn(async (id) => {
        const found = (await storedContacts('book1')).find((contact) => contact.id === id);
        if (!found) throw new Error(`contact with id=${id} could not be found.`);
        return found;
      }),
      update: vi.fn(async (id, vCard) => {
        updatedContacts.push({ id, vCard });
      }),
      query: vi.fn(async () => []),
    },
  },
  runtime: {
    sendMessage: vi.fn(async () => undefined),
  },
};

globalThis.requestAnimationFrame = vi.fn((fn) => setTimeout(fn, 0));

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------
vi.mock('../agent/modules/utils.js', () => ({
  log: vi.fn(),
}));

vi.mock('../agent/modules/config.js', () => ({
  SETTINGS: { debugLogging: false },
}));

vi.mock('../chat/chat.js', () => ({
  createNewAgentBubble: vi.fn(async () => ({ textContent: '', classList: { add: vi.fn(), remove: vi.fn() } })),
}));

vi.mock('../chat/fsm/core.js', () => ({
  executeAgentAction: vi.fn(async () => {}),
}));

// ---------------------------------------------------------------------------
// Import after mocks
// ---------------------------------------------------------------------------
import * as contactsAdd from '../chat/tools/contacts_add.js';
import * as contactsEdit from '../chat/tools/contacts_edit.js';
import { ctx } from '../chat/modules/context.js';
import { askedBy, confirmedTool } from './helpers/confirmedTool.js';

const storedContacts = browser.addressBooks.contacts.list.getMockImplementation();
const contactsAddRun = confirmedTool(contactsAdd, ctx).run;
const contactsEditRun = confirmedTool(contactsEdit, ctx).run;

describe('contacts_add', () => {
  beforeEach(() => {
    for (const key of Object.keys(storageData)) delete storageData[key];
    createdContacts.length = 0;
    updatedContacts.length = 0;
    vi.clearAllMocks();
  });

  describe('run', () => {
    it('should return error when no default address book and no addressbook_id', async () => {
      const result = await contactsAddRun({ name: 'Alice', email: 'alice@example.com' });
      expect(result).toEqual(expect.objectContaining({ error: expect.stringContaining('address book') }));
    });

    it('should create contact when default address book is set', async () => {
      storageData['defaultAddressBookId'] = 'book1';
      const result = await contactsAddRun({ name: 'Alice', email: 'alice@example.com' });
      expect(result).toBe('Contact created in address book.');
      expect(createdContacts.length).toBe(1);
      expect(createdContacts[0].parentId).toBe('book1');
      expect(browser.storage.session.set).toHaveBeenLastCalledWith({ contactsSavedByAssistant: [createdContacts[0].id] });
    });

    it('should create contact with provided addressbook_id', async () => {
      const result = await contactsAddRun({ name: 'Alice', email: 'alice@example.com', addressbook_id: 'book1' });
      expect(result).toBe('Contact created in address book.');
    });

    it('should return error when no identifiable fields provided', async () => {
      storageData['defaultAddressBookId'] = 'book1';
      const result = await contactsAddRun({});
      expect(result).toEqual(expect.objectContaining({ error: expect.stringContaining('name or an email') }));
    });

    it('should build vCard with all provided fields', async () => {
      storageData['defaultAddressBookId'] = 'book1';
      await contactsAddRun({
        name: 'Alice Smith',
        email: 'alice@example.com',
        second_email: 'alice2@example.com',
        first_name: 'Alice',
        last_name: 'Smith',
        nickname: 'Ally',
      });
      expect(createdContacts.length).toBe(1);
      const vCard = createdContacts[0].vCard;
      expect(vCard).toContain('FN:Alice Smith');
      expect(vCard).toContain('N:Smith;Alice;;;');
      expect(vCard).toContain('NICKNAME:Ally');
      expect(vCard).toMatch(/^EMAIL;TYPE=PREF:alice@example\.com\r?$/im);
      expect(vCard).toContain('EMAIL:alice2@example.com');
      expect(vCard).toContain('BEGIN:VCARD');
      expect(vCard).toContain('END:VCARD');
    });

    it('should trim whitespace from fields', async () => {
      storageData['defaultAddressBookId'] = 'book1';
      await contactsAddRun({ name: '  Alice  ', email: '  alice@example.com  ' });
      const vCard = createdContacts[0].vCard;
      expect(vCard).toContain('FN:Alice');
      expect(vCard).toMatch(/^EMAIL;TYPE=PREF:alice@example\.com\r?$/im);
    });

    it('should handle API failure gracefully', async () => {
      storageData['defaultAddressBookId'] = 'book1';
      browser.addressBooks.contacts.create.mockRejectedValueOnce(new Error('API error'));
      const result = await contactsAddRun({ name: 'Alice', email: 'alice@example.com' });
      expect(result).toEqual(expect.objectContaining({ error: expect.any(String) }));
    });
  });
});

describe('contacts_edit', () => {
  beforeEach(() => {
    for (const key of Object.keys(storageData)) delete storageData[key];
    updatedContacts.length = 0;
    vi.clearAllMocks();
  });

  describe('run', () => {
    it('should return error when no contact_id provided', async () => {
      storageData['defaultAddressBookId'] = 'book1';
      const result = await contactsEditRun({ name: 'New Name' });
      expect(result).toEqual(expect.objectContaining({ error: expect.stringContaining('contact_id') }));
    });

    it('should return error when no default address book', async () => {
      const result = await contactsEditRun({ contact_id: 'existing-contact', name: 'New' });
      expect(result).toEqual(expect.objectContaining({ error: expect.stringContaining('address book') }));
    });

    it('should return error when contact is not in default book', async () => {
      storageData['defaultAddressBookId'] = 'book1';
      const result = await contactsEditRun({ contact_id: 'wrong-book-contact', name: 'New' });
      expect(result).toEqual(expect.objectContaining({ error: expect.stringContaining('not in the') }));
    });

    it('should update contact with new name', async () => {
      storageData['defaultAddressBookId'] = 'book1';
      const result = await contactsEditRun({
        contact_id: 'existing-contact',
        name: 'New Name',
      });
      expect(result).toBe('Contact updated.');
      expect(updatedContacts.length).toBe(1);
      expect(updatedContacts[0].vCard).toContain('FN:New Name');
    });

    it('should update contact email', async () => {
      storageData['defaultAddressBookId'] = 'book1';
      const result = await contactsEditRun({
        contact_id: 'existing-contact',
        email: 'new@example.com',
      });
      expect(result).toBe('Contact updated.');
      expect(updatedContacts[0].vCard).toMatch(/^EMAIL;TYPE=PREF:new@example\.com\r?$/im);
      expect(browser.storage.session.set).toHaveBeenLastCalledWith({ contactsSavedByAssistant: ['existing-contact'] });
    });

    it('should preserve existing fields when not provided', async () => {
      storageData['defaultAddressBookId'] = 'book1';
      await contactsEditRun({
        contact_id: 'existing-contact',
        nickname: 'NewNick',
      });
      const vCard = updatedContacts[0].vCard;
      // Should still have original name from the stored contact
      expect(vCard).toContain('FN:Old Name');
      expect(vCard).toContain('NICKNAME:NewNick');
    });

    it('should handle other_emails array', async () => {
      storageData['defaultAddressBookId'] = 'book1';
      await contactsEditRun({
        contact_id: 'existing-contact',
        other_emails: ['extra@example.com'],
      });
      const vCard = updatedContacts[0].vCard;
      expect(vCard).toContain('EMAIL:extra@example.com');
    });

    it('should deduplicate other_emails against primary', async () => {
      storageData['defaultAddressBookId'] = 'book1';
      await contactsEditRun({
        contact_id: 'existing-contact',
        email: 'primary@example.com',
        other_emails: ['primary@example.com', 'other@example.com'],
      });
      const vCard = updatedContacts[0].vCard;
      // Primary should appear once with PREF
      const emailLines = vCard.split('\n').filter(l => l.startsWith('EMAIL'));
      const prefLines = emailLines.filter(l => /PREF/i.test(l));
      expect(prefLines.length).toBe(1);
      // "other@example.com" should appear as a non-PREF email
      expect(emailLines.some(l => l.includes('other@example.com'))).toBe(true);
    });

    it('should use provided addressbook_id over default', async () => {
      storageData['defaultAddressBookId'] = 'book2';
      const result = await contactsEditRun({
        contact_id: 'existing-contact',
        addressbook_id: 'book1',
        name: 'Updated',
      });
      expect(result).toBe('Contact updated.');
    });
  });
});

describe('the card before a contact is saved or changed', () => {
  const EXISTING = { addressbook_id: 'book1', contact_id: 'existing-contact' };
  const shownContact = (vCard) => ({ id: 'existing-contact', parentId: 'book1', properties: {}, vCard });
  beforeEach(() => {
    for (const key of Object.keys(storageData)) delete storageData[key];
    storageData.defaultAddressBookId = 'book1';
    createdContacts.length = 0;
    updatedContacts.length = 0;
    vi.clearAllMocks();
    browser.addressBooks.contacts.list.mockImplementation(storedContacts);
  });

  it('contacts_add shows every field, one line each, and the address book by name; the same is saved, once confirmed', async () => {
    const { card, yes } = await askedBy(contactsAdd, ctx, {
      first_name: 'Kim\u202E', last_name: 'Lee\nOffice', nickname: 'K\u2066im', email: 'kim\u{E0041}@example.com', second_email: 'lee@example.com',
    });
    expect(card.lines).toEqual([
      { label: 'Name', value: 'Kim Lee Office' }, { label: 'First name', value: 'Kim' }, { label: 'Last name', value: 'Lee Office' },
      { label: 'Nickname', value: 'Kim' }, { label: 'Email', value: 'kim@example.com' }, { label: 'Other emails', value: 'lee@example.com' },
      { label: 'Address book', value: 'Personal' },
    ]);
    expect(createdContacts).toEqual([]);
    expect((await yes()).error).toBeUndefined();
    expect(createdContacts).toHaveLength(1);
    for (const field of ['Kim', 'Lee Office', 'kim@example.com', 'lee@example.com']) expect(createdContacts[0].vCard).toContain(field);
    expect(createdContacts[0].vCard).not.toMatch(/[\u202E\u2066\u{E0041}]/u);
  });

  it('contacts_edit shows each field that changes, before and after, and nothing else', async () => {
    const { card, yes } = await askedBy(contactsEdit, ctx, { ...EXISTING, last_name: 'Name', email: 'new@example.com' });
    expect(card.lines).toEqual([
      { label: 'Contact', value: 'Old Name' },
      { label: 'Email, now', value: 'old@example.com' }, { label: 'Email, new', value: 'new@example.com' },
    ]);
    expect(updatedContacts).toEqual([]);
    await yes();
    expect(updatedContacts).toHaveLength(1);
    expect(updatedContacts[0].vCard).toContain('new@example.com');
  });

  it('contacts_edit says when other addresses are removed', async () => {
    const vCard = 'BEGIN:VCARD\nVERSION:3.0\nFN:Kim Lee\nEMAIL;TYPE=PREF:kim@example.com\nEMAIL:lee@example.com\nEND:VCARD';
    browser.addressBooks.contacts.list.mockImplementationOnce(async () => [shownContact(vCard)]);
    const { card } = await askedBy(contactsEdit, ctx, { ...EXISTING, other_emails: [] });
    expect(card.lines.slice(1)).toEqual([{ label: 'Other emails, now', value: 'lee@example.com' }, { label: 'Other emails, new', value: '(none)' }]);
  });

  // A line break inside a field would add a line to the contact that its card shows as a space.
  const BROKEN = 'a\nTEL:555-0199';
  it.each(['name', 'first_name', 'last_name', 'nickname', 'email', 'second_email'])('contacts_add keeps %s on one line', async (field) => {
    const { yes } = await askedBy(contactsAdd, ctx, { name: 'Kim', email: 'kim@example.com', [field]: BROKEN });
    await yes();
    expect(createdContacts[0].vCard).toContain('a TEL:555-0199');
    expect(createdContacts[0].vCard).not.toMatch(/^TEL:/m);
  });
  it.each(['name', 'first_name', 'last_name', 'nickname', 'email', 'other_emails'])('contacts_edit keeps %s on one line', async (field) => {
    const { yes } = await askedBy(contactsEdit, ctx, { ...EXISTING, [field]: field === 'other_emails' ? [BROKEN] : BROKEN });
    await yes();
    expect(updatedContacts[0].vCard).toContain('a TEL:555-0199');
    expect(updatedContacts[0].vCard).not.toMatch(/^TEL:/m);
  });

  it('contacts_edit that changes nothing asks nothing and saves nothing', async () => {
    const answer = await contactsEdit.run({ ...EXISTING, last_name: 'Name' }, { callId: 'call-1' });
    expect(answer).toMatch(/^No change/);
    expect(updatedContacts).toEqual([]);
  });

  it.each([
    ['edited', async (now) => ({ ...now, vCard: 'BEGIN:VCARD\nVERSION:3.0\nFN:Someone Else\nEND:VCARD' }), /changed while the confirmation was open/],
    ['moved to another address book', async (now) => ({ ...now, parentId: 'book2' }), /changed while the confirmation was open/],
    ['deleted', async () => { throw new Error('contact with id=existing-contact could not be found.'); }, /could not be found/],
  ])('a contact %s while the card was open stays as it is', async (_, meanwhile, refusal) => {
    const { yes } = await askedBy(contactsEdit, ctx, { ...EXISTING, email: 'new@example.com' });
    const now = (await storedContacts('book1'))[0];
    browser.addressBooks.contacts.get.mockImplementationOnce(() => meanwhile(now));
    expect((await yes()).error).toMatch(refusal);
    expect(updatedContacts).toEqual([]);
  });

  it.each([
    ['contacts_add', contactsAdd, { name: 'Kim', email: 'kim@example.com' }],
    ['contacts_edit', contactsEdit, { ...EXISTING, email: 'new@example.com' }],
  ])('%s with nobody to ask saves nothing', async (_, tool, args) => {
    expect(tool.fsm).toBe(true);
    for (const options of [undefined, {}, { callId: 'call-1', headlessRun: {} }]) {
      expect((await tool.run(args, options)).error).toContain('requires user interaction');
    }
    expect(createdContacts).toEqual([]);
    expect(updatedContacts).toEqual([]);
  });
});
