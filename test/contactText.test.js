/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// contactText.test.js: contacts_add and contacts_edit through the add-on's piece (browser.tmContact) on Thunderbird's own
// contact code, of the oldest supported version and of a current one, for contacts of vCard 3.0 and 4.0.
//
// Invariants: Thunderbird reads back exactly what the card showed. Whatever nobody asked to change is the same before and
// after. A Thunderbird whose contact code is gone or differs saves nothing.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { askedBy } from './helpers/confirmedTool.js';
import { thunderbirdContactCode, tmContact } from './helpers/contactText.js';

vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn(), saveChatLog: vi.fn() }));
vi.mock('../chat/fsm/core.js', () => ({ executeAgentAction: vi.fn() }));
vi.mock('../chat/chat.js', () => ({ createNewAgentBubble: vi.fn(async () => ({ classList: { remove: vi.fn() } })) }));
vi.mock('../chat/modules/helpers.js', () => ({ streamText: vi.fn() }));
vi.mock('../chat/modules/converse.js', () => ({ awaitUserInput: vi.fn() }));

const contacts = {
  list: vi.fn(),
  get: vi.fn(async (wanted) => (await contacts.list('book1')).find(({ id }) => id === wanted)),
  query: vi.fn(async () => contacts.list('book1')),
  create: vi.fn(async () => 'contact-1'),
  update: vi.fn(async () => {}),
};
globalThis.browser = {
  storage: { onChanged: { addListener: () => {} }, local: { get: vi.fn(async (defaults) => defaults) }, session: { get: async () => ({}), set: async () => {} } },
  addressBooks: { list: vi.fn(async () => [{ id: 'book1', name: 'Personal' }]), contacts },
};

const { ctx } = await import('../chat/modules/context.js');
const { changedContact, normalizeRecipients } = await import('../chat/modules/contacts.js');
const { resolveContactDetails } = await import('../chat/modules/entityResolver.js');
const { streamText } = await import('../chat/modules/helpers.js');
const { runStateDeleteContactsList } = await import('../chat/fsm/contactsDelete.js');
const contactsSearch = await import('../chat/tools/contacts_search.js');
const contactsAdd = await import('../chat/tools/contacts_add.js');
const contactsEdit = await import('../chat/tools/contacts_edit.js');

const BOOK = { addressbook_id: 'book1' };
const PHOTO = `data:image/png;base64,${'iVBORw0KGgoAAAANSUhEUgAA'.repeat(12)}`;
/** A contact with everything a card can't show, as Thunderbird hands it out. */
const HELD = {
  '4.0': ['VERSION:4.0', 'UID:4f0c', 'FN;LANGUAGE=en:Kim Q. Lee', 'N;SORT-AS="Lee,Kim":Lee;Kim;Quinlan;Dr.;Esq.', 'NICKNAME;TYPE=work:Kimmy',
    'ITEM1.EMAIL;TYPE=work;PREF=1:kim@example.com', 'ITEM1.X-ABLABEL:Office', 'EMAIL;TYPE=home;X-SOURCE=import:home@example.com',
    'TEL;TYPE=cell;VALUE=TEXT:555-0100', `PHOTO:${PHOTO}`, 'X-CUSTOM1;X-NOTE=a:one\\, two\\; three', 'NOTE:First\\nsecond\\, third', 'CATEGORIES:a,b'],
  '3.0': ['VERSION:3.0', 'UID:4f0c', 'FN;LANGUAGE=en:Kim Q. Lee', 'N;CHARSET=utf-8:Lee;Kim;Quinlan;Dr.;Esq.', 'NICKNAME;TYPE=work:Kimmy',
    'ITEM1.EMAIL;TYPE=work,pref:kim@example.com', 'ITEM1.X-ABLABEL:Office', 'EMAIL;TYPE=home;X-SOURCE=import:home@example.com',
    'TEL;TYPE=cell:555-0100', `PHOTO;ENCODING=b;TYPE=png:${PHOTO.split(',')[1]}`, 'X-CUSTOM1;X-NOTE=a:one\\, two\\; three', 'NOTE:First\\nsecond\\, third', 'CATEGORIES:a,b'],
};
/** An address marked as preferred, or on 4.0 as the second choice after one that is not listed first. */
const MARKED = { '3.0': 'EMAIL;TYPE=pref:kim@example.com', '4.0': 'EMAIL;PREF=2:kim@example.com' };
const asText = (lines) => ['BEGIN:VCARD', ...lines, 'END:VCARD'].join('\r\n');

it('the copies of Thunderbird\'s contact code are the ones the README pins', () => {
  const readme = readFileSync(new URL('./fixtures/mozilla/README.md', import.meta.url), 'utf8');
  for (const file of ['VCardUtils.sys.mjs', 'VCardUtils-esr140.sys.mjs']) {
    const sha = createHash('sha256').update(readFileSync(new URL(`./fixtures/mozilla/${file}`, import.meta.url))).digest('hex');
    expect(readme.split('\n').find((line) => line.startsWith(`| \`${file}\``)), file).toContain(sha);
  }
});

/** A contact's names and addresses, as every place that shows or looks up contacts must say them. */
const SHOWN = [
  ['labels, groups and extra details', { '3.0': HELD['3.0'], '4.0': HELD['4.0'] },
    { name: 'Kim Q. Lee', first: 'Kim', last: 'Lee', nick: 'Kimmy', emails: ['kim@example.com', 'home@example.com'] }],
  ['a comma, a semicolon and a backslash in its names', ['FN:Lee\\, Kim; PhD', 'N:Lee\\, Jr\\;;Kim \\\\ K;;;', 'NICKNAME:K\\, the first', 'EMAIL:home@example.com'],
    { name: 'Lee, Kim; PhD', first: 'Kim \\ K', last: 'Lee, Jr;', nick: 'K, the first', emails: ['home@example.com'] }],
  ['no name of its own', ['N:Lee;Kim;;;', 'NICKNAME:Kimmy', 'EMAIL:home@example.com'],
    { name: 'Kim Lee', first: 'Kim', last: 'Lee', nick: 'Kimmy', emails: ['home@example.com'] }],
  ['a nickname only', ['NICKNAME:Kimmy', 'EMAIL:home@example.com'],
    { name: 'Kimmy', first: '', last: '', nick: 'Kimmy', emails: ['home@example.com'] }],
  ['an address only', ['EMAIL:home@example.com'], { name: '', first: '', last: '', nick: '', emails: ['home@example.com'] }],
  ['line breaks that would read as lines of their own', ['FN:Kim\\nemail: other@example.com', 'N:Lee\\n-----;Kim\\nK;;;', 'NICKNAME:K\\nPrimary: x', 'EMAIL:home@example.com\\n-----'],
    { name: 'Kim email: other@example.com', first: 'Kim K', last: 'Lee -----', nick: 'K Primary: x', emails: ['home@example.com -----'] }],
  ['an empty address, one listed twice, one in another spelling and spaces around', ['FN: Kim ', 'EMAIL:', 'EMAIL: home@example.com ', 'EMAIL:home@example.com', 'EMAIL:Home@example.com', 'EMAIL:kim@example.com'],
    { name: 'Kim', first: '', last: '', nick: '', emails: ['home@example.com', 'Home@example.com', 'kim@example.com'], others: ['kim@example.com'] }],
];

describe.each([140, 162])('on the contact code of Thunderbird %i', (version) => {
  const code = thunderbirdContactCode(version);
  /** Every entry of a contact, by Thunderbird's own reading: the independent judge of what was saved. */
  const entriesOf = (vCard) => code.VCardProperties.fromVCard(vCard).entries
    .map(({ name, params, value }) => structuredClone({ name, params, value }));
  const valuesOf = (vCard, name) => entriesOf(vCard).filter((entry) => entry.name === name).map(({ value }) => value);
  /** The held contact as Thunderbird writes it, which is how the add-on gets it. */
  const held = (vCardVersion, lines = HELD[vCardVersion]) => code.VCardProperties.fromVCard(asText(lines)).toVCard();

  beforeEach(() => {
    vi.clearAllMocks();
    browser.tmContact = tmContact(code);
  });

  /** What each place that shows or looks up contacts says of the one contact in the book. */
  async function shownIn(vCard) {
    contacts.list.mockImplementation(async () => [{ id: 'contact-1', parentId: 'book1', vCard }]);
    const search = await contactsSearch.run({ query: 'kim' });
    const mention = await resolveContactDetails('contact-1');
    const [recipient] = await normalizeRecipients([{ email: 'home@example.com', name: 'Someone' }]);
    ctx.activePid = 'pid-1';
    ctx.fsmSessions = { 'pid-1': { deleteArgs: { contact_id: 'contact-1' } } };
    browser.storage.local.get.mockResolvedValueOnce({ defaultAddressBookId: 'book1' });
    await runStateDeleteContactsList();
    return { search, mention, recipient: recipient.name, question: streamText.mock.calls[0][1] };
  }

  async function edit(vCard, fields) {
    contacts.list.mockImplementation(async () => [{ id: 'contact-1', parentId: 'book1', vCard }]);
    const { card, yes } = await askedBy(contactsEdit, ctx, { ...BOOK, contact_id: 'contact-1', ...fields });
    expect(contacts.update).not.toHaveBeenCalled();
    await yes();
    expect(contacts.update).toHaveBeenCalledTimes(1);
    return { saved: contacts.update.mock.calls[0][1], lines: card.lines.slice(1).map(({ label, value }) => `${label}: ${value}`) };
  }

  describe.each(['3.0', '4.0'])('a contact of vCard %s', (vCardVersion) => {
    it.each(SHOWN)('with %s is shown and looked up whole', async (_, lines, { name, first, last, nick, emails: [email, ...rest], others = rest }) => {
      const vCard = Array.isArray(lines) ? asText([`VERSION:${vCardVersion}`, ...lines]) : held(vCardVersion, lines[vCardVersion]);
      expect(await shownIn(vCard)).toEqual({
        search: [`name: ${name || '(No name)'}`, `email: ${email}`, `primary: ${email}`, `other_emails: ${others.join(', ')}`, `first_name: ${first}`,
          `last_name: ${last}`, `nick_name: ${nick}`, 'contact_id: contact-1', 'addressbook_id: book1'].join('\n'),
        mention: { name: name || '(No name)', email, emails: [email, ...rest] },
        recipient: name || 'Someone',
        question: `I found this contact:\n\n${[['Address Book', 'Personal'], ['Name', name], ['First Name', first], ['Last Name', last], ['Nickname', nick],
          ['Primary', email], ['Secondary', rest[0]]].filter(([, value]) => value).map((line) => line.join(': ')).join('\n')}`,
      });
    });

    // Which entry each change touches, what its value becomes, and what the card says.
    it.each([
      [{ name: 'Lee, Kim; the first' }, 'fn', ['Lee, Kim; the first'], ['Name, now: Kim Q. Lee', 'Name, new: Lee, Kim; the first']],
      [{ name: '' }, 'fn', [], ['Name, now: Kim Q. Lee', 'Name, new: (none)']],
      [{ first_name: 'Kimberly' }, 'n', [['Lee', 'Kimberly', 'Quinlan', 'Dr.', 'Esq.']], ['First name, now: Kim', 'First name, new: Kimberly']],
      [{ last_name: 'King, Jr.; PhD' }, 'n', [['King, Jr.; PhD', 'Kim', 'Quinlan', 'Dr.', 'Esq.']], ['Last name, now: Lee', 'Last name, new: King, Jr.; PhD']],
      [{ last_name: '' }, 'n', [['', 'Kim', 'Quinlan', 'Dr.', 'Esq.']], ['Last name, now: Lee', 'Last name, new: (none)']],
      [{ nickname: 'Bob, Bobby\\n' }, 'nickname', ['Bob, Bobby\\n'], ['Nickname, now: Kimmy', 'Nickname, new: Bob, Bobby\\n']],
      [{ nickname: '' }, 'nickname', [], ['Nickname, now: Kimmy', 'Nickname, new: (none)']],
    ])('%j changes only that entry, to exactly what the card shows', async (fields, name, values, shown) => {
      const before = held(vCardVersion);
      const { saved, lines } = await edit(before, fields);
      expect(lines).toEqual(shown);
      expect(valuesOf(saved, name)).toEqual(values);
      const paramsOf = (vCard) => entriesOf(vCard).filter((entry) => entry.name === name).map(({ params }) => params);
      expect(Object.keys(paramsOf(before)[0])).not.toEqual([]);
      expect(paramsOf(saved)).toEqual(values.length > 0 ? paramsOf(before) : []);
      const others = (vCard) => entriesOf(vCard).filter((entry) => entry.name !== name);
      expect(others(saved)).toEqual(others(before));
      expect(others(saved)).toHaveLength(HELD[vCardVersion].length - 1);
    });

    /** The addresses in Thunderbird's order, each with what is said about it. */
    const addresses = (vCard) => code.VCardProperties.fromVCard(vCard).getAllEntriesSorted('email')
      .map(({ value, params: { pref: _, type, ...rest } }) => [value, [type ?? []].flat().filter((label) => !/^pref$/i.test(label)).join(), structuredClone(rest)]);
    const KIM = ['kim@example.com', 'work', { group: 'item1' }];
    const HOME = ['home@example.com', 'home', { 'x-source': 'import' }];
    it.each([
      ['a new first address', { email: 'new@example.com' }, [['new@example.com', '', {}], HOME], ['Email, now: kim@example.com', 'Email, new: new@example.com']],
      ['a new other address', { other_emails: ['club@example.com'] }, [KIM, ['club@example.com', '', {}]], ['Other emails, now: home@example.com', 'Other emails, new: club@example.com']],
      ['the other address first', { email: 'home@example.com', other_emails: ['kim@example.com'] }, [HOME, KIM],
        ['Email, now: kim@example.com', 'Email, new: home@example.com', 'Other emails, now: home@example.com', 'Other emails, new: kim@example.com']],
      ['another spelling', { email: 'Kim@example.com' }, [['Kim@example.com', ...KIM.slice(1)], HOME], ['Email, now: kim@example.com', 'Email, new: Kim@example.com']],
      ['no other address', { other_emails: [] }, [KIM], ['Other emails, now: home@example.com', 'Other emails, new: (none)']],
      ['the first address gone', { email: '' }, [HOME], ['Email, now: kim@example.com', 'Email, new: home@example.com', 'Other emails, now: home@example.com', 'Other emails, new: (none)']],
      ['one address given twice', { other_emails: ['kim@example.com', 'HOME@example.com', 'home@example.com'] }, [KIM, ['HOME@example.com', ...HOME.slice(1)]],
        ['Other emails, now: home@example.com', 'Other emails, new: HOME@example.com']],
    ])('%s: the other addresses keep their labels, and every other entry stays', async (_, fields, expected, shown) => {
      const before = held(vCardVersion);
      const { saved, lines } = await edit(before, fields);
      expect(lines).toEqual(shown);
      expect(addresses(saved)).toEqual(expected);
      const others = (vCard) => entriesOf(vCard).filter(({ name }) => name !== 'email');
      expect(others(saved)).toEqual(others(before));
    });

    it('a contact whose first address lost that place has one preferred address, for every other program too', async () => {
      const { saved } = await edit(held(vCardVersion), { email: 'home@example.com', other_emails: ['kim@example.com'] });
      const marked = saved.split('\r\n').filter((line) => /EMAIL.*PREF/i.test(line));
      expect(marked).toEqual([expect.stringContaining('home@example.com')]);
    });

    // A server or an import can give a contact the same address twice, or an empty one.
    it.each([
      ['the same address twice', ['EMAIL;TYPE=work:kim@example.com', 'EMAIL;TYPE=home:kim@example.com'], { email: 'kim@example.com', other_emails: ['kim@example.com'] }],
      ['an empty address', ['EMAIL;TYPE=home:', 'EMAIL;TYPE=work:kim@example.com'], {}],
    ])('a contact that holds %s keeps it when something else changes', async (_, emails, same) => {
      const before = held(vCardVersion, [`VERSION:${vCardVersion}`, 'FN:Kim', 'NICKNAME:K', ...emails]);
      const { saved, lines } = await edit(before, { nickname: 'Kay' });
      expect(lines).toEqual(['Nickname, now: K', 'Nickname, new: Kay']);
      const addressesOf = (vCard) => entriesOf(vCard).filter(({ name }) => name === 'email');
      expect(addressesOf(saved)).toEqual(addressesOf(before));
      expect(addressesOf(saved)).toHaveLength(2);
      const answer = await contactsEdit.run({ ...BOOK, contact_id: 'contact-1', nickname: 'K', ...same }, { callId: 'call-same' });
      expect(answer).toMatch(/^No change/);
    });

    it.each([
      ['every address, one repeated', ['EMAIL:lee@example.com', MARKED[vCardVersion]], ({ emails }) => ({ email: emails[0], other_emails: emails })],
      ['every address as the other ones', ['EMAIL:lee@example.com', MARKED[vCardVersion]], ({ emails }) => ({ other_emails: emails })],
      ['the only address, beside an empty one', ['EMAIL;TYPE=work:kim@example.com', 'EMAIL;TYPE=home:'], () => ({ email: 'kim@example.com', other_emails: [] })],
    ])('a request that names %s, changes no address', async (_, emails, named) => {
      const before = held(vCardVersion, [`VERSION:${vCardVersion}`, 'FN:Kim', ...emails]);
      const { saved, lines } = await edit(before, { nickname: 'Kay', ...named(await browser.tmContact.read(before)) });
      expect(lines).toEqual(['Nickname, now: (none)', 'Nickname, new: Kay']);
      const addressesOf = (vCard) => entriesOf(vCard).filter(({ name }) => name === 'email');
      expect(addressesOf(saved)).toEqual(addressesOf(before));
      expect(addressesOf(saved)).toHaveLength(2);
    });

    it.each([{}, { other_emails: [] }])('the other address can become the main one where the first is empty: %j', async (others) => {
      const before = held(vCardVersion, [`VERSION:${vCardVersion}`, 'FN:Kim', 'EMAIL;TYPE=home:', 'EMAIL;TYPE=work:kim@example.com']);
      const { saved, lines } = await edit(before, { email: 'kim@example.com', ...others });
      expect(lines).toEqual(['Email, now: (none)', 'Email, new: kim@example.com', 'Other emails, now: kim@example.com', 'Other emails, new: (none)']);
      expect(entriesOf(saved).filter(({ name }) => name === 'email')).toEqual([
        { name: 'email', value: 'kim@example.com', params: expect.objectContaining({ type: 'work' }) },
      ]);
    });

    // Every contact with up to three addresses, some empty, repeated or marked as preferred, and every request.
    it('any request for addresses is carried out, and what the card doesn\'t show doesn\'t change', async () => {
      const lists = (values, longest) => (longest === 0 ? [[]] : [...lists(values, longest - 1), ...lists(values, longest - 1)
        .filter((list) => list.length === longest - 1).flatMap((list) => values.map((value) => [...list, value]))]);
      const [A, B, C] = ['a@example.com', 'b@example.com', 'c@example.com'];
      const alike = (one, two) => [one, two].map(([first = '', ...rest]) => [first, ...rest.filter(Boolean).sort()].join()).reduce((x, y) => x === y);
      const addressesOf = (vCard) => JSON.stringify(entriesOf(vCard).filter(({ name }) => name === 'email'));
      const wrong = [];
      let tried = 0;
      for (const addresses of lists(['', A, B, C], 3)) for (const mark of [-1, addresses.length - 1]) {
        const marked = vCardVersion === '3.0' ? ';TYPE=pref' : ';PREF=2';
        const before = held(vCardVersion, [`VERSION:${vCardVersion}`, 'FN:Kim', ...addresses.map((one, index) => `EMAIL${index === mark ? marked : ''}:${one}`)]);
        const [first = '', ...rest] = (await browser.tmContact.read(before)).emails;
        for (const email of [undefined, '', A, C]) for (const other_emails of [undefined, ...lists([A, B, C], 2)]) {
          const { vCard, before: now, after } = await changedContact(before, { nickname: 'K', email, other_emails });
          const asked = [email ?? first, ...(other_emails ?? rest)];
          const cleaned = [...new Set(asked.filter(Boolean))];
          const reads = (await browser.tmContact.read(vCard)).emails;
          const carriedOut = alike(reads, asked) || alike(reads, cleaned);
          const onTheCard = ['Email', 'Other emails'].some((label) => now[label] !== after[label]);
          if (!carriedOut || (!onTheCard && addressesOf(vCard) !== addressesOf(before))) wrong.push({ addresses, mark, email, other_emails, reads });
          tried += 1;
        }
      }
      expect(wrong).toEqual([]);
      expect(tried).toBeGreaterThan(9000);
    });

    it('other addresses sent joined in one item, as contacts_search shows them, are read one by one', async () => {
      const addresses = ['EMAIL;PREF=1:kim@example.com', 'EMAIL;TYPE=work:a@example.com', 'EMAIL;TYPE=home:b@example.com'];
      const before = held(vCardVersion, [`VERSION:${vCardVersion}`, 'FN:Kim', ...addresses]);
      const addressesOf = (vCard) => entriesOf(vCard).filter(({ name }) => name === 'email');
      const same = await edit(before, { nickname: 'K', other_emails: ['a@example.com, b@example.com'] });
      expect(same.lines).toEqual(['Nickname, now: (none)', 'Nickname, new: K']);
      expect(addressesOf(same.saved)).toEqual(addressesOf(before));
      contacts.update.mockClear();
      const more = await edit(before, { other_emails: ['a@example.com,b@example.com', 'c@example.com'] });
      expect(more.lines).toEqual(['Other emails, now: a@example.com, b@example.com', 'Other emails, new: a@example.com, b@example.com, c@example.com']);
      expect(valuesOf(more.saved, 'email')).toEqual(['kim@example.com', 'a@example.com', 'b@example.com', 'c@example.com']);
    });

    it('an address held twice can be reduced to one, and the card says so', async () => {
      const before = held(vCardVersion, [`VERSION:${vCardVersion}`, 'FN:Kim', 'EMAIL;TYPE=work:kim@example.com', 'EMAIL;TYPE=home:kim@example.com']);
      const { saved, lines } = await edit(before, { other_emails: [] });
      expect(lines).toEqual(['Other emails, now: kim@example.com', 'Other emails, new: (none)']);
      expect(valuesOf(saved, 'email')).toEqual(['kim@example.com']);
    });

    it('reads values with commas and semicolons as they are, and does not call them a change', async () => {
      const vCard = held(vCardVersion, [`VERSION:${vCardVersion}`, 'FN:Lee\\, Kim', 'N:Lee\\; PhD;Kim;;;', 'NICKNAME:Kimmy\\, K', 'EMAIL:kim@example.com']);
      contacts.list.mockImplementation(async () => [{ id: 'contact-1', parentId: 'book1', vCard }]);
      const same = { name: 'Lee, Kim', last_name: 'Lee; PhD', first_name: 'Kim', nickname: 'Kimmy, K', email: 'kim@example.com', other_emails: [] };
      expect(await contactsEdit.run({ ...BOOK, contact_id: 'contact-1', ...same }, { callId: 'call-1' })).toMatch(/^No change/);
    });

    it('shows every value of a list, and first the address Thunderbird itself takes as the preferred one', async () => {
      // Thunderbird 140 does not read the preferred mark of a vCard 3.0 address (TYPE=pref): there it is the first one listed.
      const [first, other] = version === 140 && vCardVersion === '3.0' ? ['lee@example.com', 'kim@example.com'] : ['kim@example.com', 'lee@example.com'];
      const pref = vCardVersion === '3.0' ? 'TYPE=pref' : 'PREF=1';
      const before = held(vCardVersion, [`VERSION:${vCardVersion}`, 'FN:Kim', 'N:Lee,King;Kim,Ann;;;', 'NICKNAME:Kimmy,K', 'EMAIL:lee@example.com', `EMAIL;${pref}:kim@example.com`]);
      expect(code.VCardProperties.fromVCard(before).toPropertyMap().get('PrimaryEmail')).toBe(first);
      const { saved, lines } = await edit(before, { nickname: 'Kay', last_name: 'Lee', first_name: 'Kim', email: 'new@example.com' });
      expect(lines).toEqual(['First name, now: Kim Ann', 'First name, new: Kim', 'Last name, now: Lee King', 'Last name, new: Lee',
        'Nickname, now: Kimmy, K', 'Nickname, new: Kay', `Email, now: ${first}`, 'Email, new: new@example.com']);
      expect(valuesOf(saved, 'nickname')).toEqual(['Kay']);
      expect(addresses(saved).map(([value]) => value)).toEqual(['new@example.com', other]);
    });

    it('a name that has only one part gets the others', async () => {
      const { saved } = await edit(held(vCardVersion, [`VERSION:${vCardVersion}`, 'FN:Lee', 'N:Lee']), { first_name: 'Kim' });
      expect(valuesOf(saved, 'n')).toEqual([['Lee', 'Kim', '', '', '']]);
    });
  });

  // Thunderbird 140: a contact created since it started is answered by contacts.get with its first text until its book is
  // listed once, and with the current text from then on.
  it('a contact created just now can be edited twice in a row, and not over a change made by hand, with one read of the list each', async () => {
    const created = { id: 'contact-1', parentId: 'book1', vCard: held('4.0') };
    let now = created.vCard;
    let listed = false;
    const answer = { list: contacts.list, get: contacts.get, update: contacts.update };
    Object.assign(contacts, {
      list: vi.fn(async () => { listed = true; return [{ ...created, vCard: now }]; }),
      get: vi.fn(async () => (listed ? { ...created, vCard: now } : created)),
      update: vi.fn(async (_, vCard) => { now = vCard; }),
    });
    try {
      now = now.replace('Quinlan', 'Q.'); // A change before the book is listed: contacts.get doesn't know of it.
      for (const fields of [{ nickname: 'First' }, { name: 'Second' }]) {
        const { yes } = await askedBy(contactsEdit, ctx, { ...BOOK, contact_id: 'contact-1', ...fields });
        expect(await yes()).toBe('Contact updated.');
      }
      expect(contacts.list).toHaveBeenCalledTimes(2);
      expect([valuesOf(now, 'nickname'), valuesOf(now, 'fn'), valuesOf(now, 'n')[0][2]]).toEqual([['First'], ['Second'], 'Q.']);
      const { yes } = await askedBy(contactsEdit, ctx, { ...BOOK, contact_id: 'contact-1', nickname: 'Third' });
      const byHand = now.replace('Second', 'By hand');
      now = byHand;
      expect((await yes()).error).toMatch(/changed while the confirmation was open/);
      expect(now).toBe(byHand);
      expect(contacts.update).toHaveBeenCalledTimes(2);
    } finally {
      Object.assign(contacts, answer);
    }
  });

  it('the preferred mark the add-on used to write, TYPE=PREF alone, moves with the first place', async () => {
    const before = ['BEGIN:VCARD', 'VERSION:3.0', 'FN:Kim', 'N:;Kim;;;', 'EMAIL;TYPE=PREF:kim@example.com', 'EMAIL:home@example.com', 'END:VCARD'].join('\n');
    const { saved } = await edit(before, { email: 'home@example.com', other_emails: ['kim@example.com'] });
    const written = saved.split('\r\n').filter((line) => line.startsWith('EMAIL'));
    expect(written.filter((line) => /PREF/i.test(line))).toEqual([expect.stringMatching(/:home@example\.com$/)]);
    expect(written).toContain('EMAIL:kim@example.com');
  });

  it('a contact with only an address is saved with nothing else, and the contact is named by it on a later card', async () => {
    const { card, yes } = await askedBy(contactsAdd, ctx, { ...BOOK, email: 'kim@example.com' });
    expect(card.lines.map(({ label }) => label)).toEqual(['Email', 'Address book']);
    await yes();
    const saved = contacts.create.mock.calls[0][1];
    expect(entriesOf(saved).map(({ name, value }) => [name, value])).toEqual([['version', '3.0'], ['email', 'kim@example.com']]);
    contacts.list.mockImplementation(async () => [{ id: 'contact-1', parentId: 'book1', vCard: saved }]);
    const later = await askedBy(contactsEdit, ctx, { ...BOOK, contact_id: 'contact-1', nickname: 'K' });
    expect(later.card.lines[0]).toEqual({ label: 'Contact', value: 'kim@example.com' });
  });

  it('contacts_add saves exactly what its card shows', async () => {
    const { card, yes } = await askedBy(contactsAdd, ctx, {
      ...BOOK, first_name: 'Kim', last_name: 'Lee; PhD, Jr.', nickname: 'Bob, Bobby', email: 'kim@example.com', second_email: 'lee@example.com',
    });
    expect(card.lines.map(({ label, value }) => `${label}: ${value}`)).toEqual([
      'Name: Kim Lee; PhD, Jr.', 'First name: Kim', 'Last name: Lee; PhD, Jr.', 'Nickname: Bob, Bobby', 'Email: kim@example.com',
      'Other emails: lee@example.com', 'Address book: Personal',
    ]);
    await yes();
    const saved = contacts.create.mock.calls[0][1];
    expect(entriesOf(saved).map(({ name, value }) => [name, value])).toEqual([
      ['version', '3.0'], ['fn', 'Kim Lee; PhD, Jr.'], ['nickname', 'Bob, Bobby'], ['n', ['Lee; PhD, Jr.', 'Kim', '', '', '']],
      ['email', 'kim@example.com'], ['email', 'lee@example.com'],
    ]);
    expect(code.VCardProperties.fromVCard(saved).toPropertyMap().get('PrimaryEmail')).toBe('kim@example.com');
  });

  // Another Thunderbird can lack any of this; each piece the add-on uses is taken away once.
  const without = (name) => () => {
    const { VCardProperties } = code;
    class Changed extends VCardProperties {}
    Object.defineProperty(name === 'fromVCard' ? Changed : Changed.prototype, name, { value: undefined });
    if (name !== 'fromVCard') Changed.fromVCard = (vCard) => Object.assign(new Changed(), { entries: VCardProperties.fromVCard(vCard).entries });
    return { ...code, VCardProperties: Changed };
  };
  it.each([
    ['the module', () => null],
    ['the class', () => ({ ...code, VCardProperties: undefined })],
    ['the entry class', () => ({ ...code, VCardPropertyEntry: undefined })],
    ...['fromVCard', 'toVCard', 'getFirstValue', 'getAllValuesSorted', 'getFirstEntry', 'getAllEntriesSorted', 'addEntry', 'removeEntry', 'clearValues'].map((name) => [name, without(name)]),
  ])('without %s nothing is asked or saved, and the answer says so', async (_, changedCode) => {
    contacts.list.mockImplementation(async () => [{ id: 'contact-1', parentId: 'book1', vCard: held('4.0') }]);
    browser.tmContact = tmContact(changedCode());
    const fields = { name: '', nickname: 'K', email: 'new@example.com' };
    const refused = { error: expect.stringContaining('nothing was saved') };
    expect(await contactsEdit.run({ ...BOOK, contact_id: 'contact-1', ...fields }, { callId: 'call-1' })).toEqual(refused);
    expect(contacts.update).not.toHaveBeenCalled();
  });

  it('a contact Thunderbird can\'t read, or an add-on without the piece, is refused by both tools', async () => {
    contacts.list.mockImplementation(async () => [{ id: 'contact-1', parentId: 'book1', vCard: 'not a contact' }]);
    const refused = { error: expect.stringContaining('nothing was saved') };
    expect(await contactsEdit.run({ ...BOOK, contact_id: 'contact-1', name: 'Kim' }, { callId: 'call-1' })).toEqual(refused);
    delete browser.tmContact;
    expect(await contactsAdd.run({ ...BOOK, name: 'Kim' }, { callId: 'call-2' })).toEqual(refused);
    expect(contacts.create).not.toHaveBeenCalled();
  });
});
