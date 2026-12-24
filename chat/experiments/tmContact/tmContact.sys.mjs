/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// tmContact: a contact's text (vCard) read and changed with Thunderbird's own class for it, which knows its escapes,
// lists, parameters and versions. browser.addressBooks takes and gives only the text. Text in, text out: nothing is
// saved here. A Thunderbird whose class is gone or differs throws, and the tools then save nothing.

const { ExtensionCommon: ExtensionCommonContact } = ChromeUtils.importESModule("resource://gre/modules/ExtensionCommon.sys.mjs");

const vCardModule = () => ChromeUtils.importESModule("resource:///modules/VCardUtils.sys.mjs");

/** The contact in `vCard`; a new, empty one for "". */
function openContact(vCard) {
  const { VCardProperties } = vCardModule();
  return vCard ? VCardProperties.fromVCard(vCard) : new VCardProperties("3.0");
}

/** The parts of the name entry: last, first and what else it holds. */
const nameParts = (contact) => [contact.getFirstValue("n") ?? []].flat();

function fieldsOf(contact) {
  const [last, first] = nameParts(contact);
  // Several names in one part are joined as Thunderbird shows them.
  const part = (value) => [value ?? ""].flat().join(" ").trim();
  return {
    name: contact.getFirstValue("fn") ?? "",
    first_name: part(first),
    last_name: part(last),
    nickname: [contact.getFirstValue("nickname") ?? ""].flat().join(", "),
    emails: contact.getAllValuesSorted("email"),
  };
}

function setText(contact, name, value) {
  const entry = contact.getFirstEntry(name);
  if (!value) contact.clearValues(name);
  else if (entry) entry.value = value;
  else contact.addEntry(new (vCardModule().VCardPropertyEntry)(name, {}, "text", value));
}

/** Gives the contact these addresses, the first one preferred. One it holds already keeps its labels. */
function setEmails(contact, emails) {
  const held = contact.getAllEntriesSorted("email");
  const entries = emails.map((email) => {
    const entry = held.find(({ value }) => value.toLowerCase() === email.toLowerCase());
    if (!entry) return new (vCardModule().VCardPropertyEntry)("email", {}, "text", email);
    entry.value = email;
    return entry;
  });
  for (const entry of held) if (!entries.includes(entry)) contact.removeEntry(entry);
  entries.forEach((entry, index) => {
    const { params } = entry;
    // Thunderbird 140 leaves the older mark of the preferred address, TYPE=PREF, among the labels.
    const labels = [params.type ?? []].flat().filter((label) => label.toLowerCase() !== "pref");
    if (labels.length > 0) params.type = labels;
    else delete params.type;
    if (index === 0) params.pref = "1";
    else delete params.pref;
    if (!held.includes(entry)) contact.addEntry(entry);
  });
}

function changeContact(contact, { name, first_name, last_name, nickname, email, other_emails }) {
  const now = fieldsOf(contact);
  const changes = (value, held) => typeof value === "string" && value !== held;
  if (changes(name, now.name)) setText(contact, "fn", name);
  if (changes(nickname, now.nickname)) setText(contact, "nickname", nickname);
  if (changes(first_name, now.first_name) || changes(last_name, now.last_name)) {
    const parts = nameParts(contact);
    while (parts.length < 5) parts.push("");
    if (changes(last_name, now.last_name)) parts[0] = last_name;
    if (changes(first_name, now.first_name)) parts[1] = first_name;
    setText(contact, "n", parts);
  }
  const [first = "", ...others] = now.emails;
  const asked = [email ?? first, ...(other_emails ?? others)];
  const wanted = asked.filter((one, index) => one && asked.findIndex((other) => other.toLowerCase() === one.toLowerCase()) === index);
  // Left alone when the card would show no change: the same first address and the same other ones, in any order, as the
  // contact holds them (one can be there twice) or with one of them repeated in the request.
  const shown = ([one = "", ...rest]) => JSON.stringify([one, ...rest.filter(Boolean).sort()]);
  if (![asked, wanted].some((list) => shown(list) === shown(now.emails))) setEmails(contact, wanted);
  return contact;
}

var tmContact = class extends ExtensionCommonContact.ExtensionAPI {
  getAPI() {
    return {
      tmContact: {
        async read(vCard) {
          return fieldsOf(openContact(vCard));
        },
        async change(vCard, fields) {
          return changeContact(openContact(vCard), fields).toVCard();
        },
      },
    };
  }
};
