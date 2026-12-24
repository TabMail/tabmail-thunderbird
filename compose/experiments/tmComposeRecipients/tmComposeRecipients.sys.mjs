/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
const { ExtensionCommon: TMRecipientExtensionCommon } = ChromeUtils.importESModule(
  'resource://gre/modules/ExtensionCommon.sys.mjs'
);
const { MailServices: TMRecipientMailServices } = ChromeUtils.importESModule(
  'resource:///modules/MailServices.sys.mjs'
);
const { parseEncodedAddrHeader: tmRecipientHeaderList } = ChromeUtils.importESModule(
  'resource:///modules/ExtensionMessages.sys.mjs'
);

const TM_RECIPIENT_FIELDS = ['to', 'cc', 'bcc'];

/** The recipients of `win`'s draft by field, each { name, email }, as Thunderbird reads them, but for those its account
 * always copies ("Cc/Bcc these email addresses" in the account's settings). */
function tmRecipients(win, details) {
  const read = text => TMRecipientMailServices.headerParser.parseEncodedHeaderW(text || '');
  const identity = win.gCurrentIdentity;
  const always = { to: '', cc: identity.doCc && identity.doCcList, bcc: identity.doBcc && identity.doBccList };
  return Object.fromEntries(TM_RECIPIENT_FIELDS.map(field => {
    const copied = new Set(read(always[field]).map(({ email }) => email.toLowerCase()));
    return [field, read(details[field]).filter(({ email }) => !copied.has(email.toLowerCase())).map(({ name, email }) => ({ name, email }))];
  }));
}

// The look of the suggestion bubble (compose/modules/preview.js), whose colours the theme gives every window.
const TM_LINES_CSS = `
:host { display: block; box-sizing: border-box; max-width: 100vw; padding: 8px; }
.bubble { display: flex; align-items: flex-end; gap: 12px; padding: 10px 12px; border: 1px solid var(--tm-preview-border); border-radius: 8px; background: var(--tm-preview-bg); color: var(--tm-preview-text); box-shadow: 0 4px 16px var(--tm-preview-shadow); font: 13px/1.5 system-ui; }
.text { flex: 1; min-width: 0; max-height: 30vh; overflow: auto; overflow-wrap: anywhere; user-select: text; }
button { flex: none; cursor: pointer; font: 11px/1.4 system-ui; color: var(--tm-preview-context); background: transparent; border: 0; border-radius: 4px; padding: 3px 6px; }
button:hover, button:focus-visible { background: var(--tm-preview-insert); color: var(--tm-preview-text); }
`;

/** The bubble with `lines`, each { line, all }. It is part of the window, below the text: nothing in the email's own
 * document stays out of a saved draft. */
function tmLinesBubble(doc, lines, onClose) {
  const host = doc.createElement('div');
  const style = doc.createElement('style');
  style.textContent = TM_LINES_CSS;
  const bubble = doc.createElement('div');
  bubble.className = 'bubble';
  const text = doc.createElement('div');
  text.className = 'text';
  text.setAttribute('role', 'status');
  const rows = lines.map(({ line }) => {
    const row = doc.createElement('div');
    row.textContent = line;
    return row;
  });
  text.append(...rows);
  const button = (label, run) => {
    const element = doc.createElement('button');
    element.textContent = label;
    // The cursor stays in the text.
    element.addEventListener('mousedown', event => event.preventDefault());
    element.addEventListener('click', run);
    return element;
  };
  bubble.append(text);
  if (lines.some(({ line, all }) => line !== all)) {
    const showAll = button('Show all', () => {
      rows.forEach((row, i) => { row.textContent = lines[i].all; });
      showAll.remove();
    });
    bubble.append(showAll);
  }
  bubble.append(button('Close', onClose));
  host.attachShadow({ mode: 'open' }).append(style, bubble);
  return host;
}

var tmComposeRecipients = class extends TMRecipientExtensionCommon.ExtensionAPIPersistent {
  constructor(extension) {
    super(extension);
    this.listeners = { onChanged: new Set(), onLinesClosed: new Set() };
    // The edit under way in each draft, by window. Not made in getAPI, which runs again for every page that uses this API.
    this.operations = new WeakMap();
    // The observer of each draft watched for a changed recipient, and the bubble of each that shows lines, by window.
    this.observers = new Map();
    this.bubbles = new Map();
    // Both wake a sleeping background. They carry the tab's id and nothing else.
    this.PERSISTENT_EVENTS = Object.fromEntries(Object.entries(this.listeners).map(([event, listeners]) => [event, ({ fire }) => {
      const listener = { fire };
      listeners.add(listener);
      return {
        unregister: () => listeners.delete(listener),
        convert: newFire => { listener.fire = newFire; },
      };
    }]));
  }
  emit(event, tabId) {
    for (const listener of this.listeners[event]) listener.fire.async(tabId);
  }
  getAPI(context) {
    const composeWindow = tabId => {
      const tab = context.extension.tabManager.get(tabId);
      if (tab.type !== 'messageCompose' || tab.nativeTab.closed) throw new Error('Invalid compose tab');
      return tab.nativeTab;
    };
    const event = name => new TMRecipientExtensionCommon.EventManager({
      context, module: 'tmComposeRecipients', event: name, extensionApi: this,
    }).api();
    return { tmComposeRecipients: {
      begin: async tabId => {
        const win = composeWindow(tabId);
        const id = Services.uuid.generateUUID().toString();
        this.operations.set(win, id);
        return id;
      },
      commit: async (tabId, id, baseline, deltas) => {
        const win = composeWindow(tabId);
        if (this.operations.get(win) !== id) return false;
        this.operations.delete(win);
        // Public compose.setComposeDetails awaits recipient parsing between read
        // and write. Keep validation and SetComposeDetails in ONE native turn:
        // a later user action must never be overwritten by an older proposal.
        // Only mailboxes are written; no async address-book resolution.
        // GetComposeDetails serializes committed pills only. Preserve unfinished
        // manual input (including an existing pill being edited) before native
        // SetComposeDetails rebuilds the address rows and discards that input.
        for (const field of ['to', 'cc', 'bcc']) {
          const row = win.document.querySelector(`.address-row[data-recipienttype="addr_${field}"]`);
          if (row?.querySelector('.address-row-input')?.value ||
              Array.from(row?.querySelectorAll('mail-address-pill') || []).some(pill => pill.isEditing)) return false;
        }
        const current = win.GetComposeDetails();
        for (const field of ['to', 'cc', 'bcc']) {
          if (JSON.stringify(tmRecipientHeaderList(current[field], false)) !== JSON.stringify(baseline[field])) return false;
        }
        // Each changed field is Thunderbird's own parse of the window's field (the parse
        // behind the compose API's recipient strings), minus the removed addresses, plus
        // the added mailboxes, each written as header text with Thunderbird's own
        // makeMimeAddress, the way Thunderbird writes every pill at Send. So for a name
        // Thunderbird reads back as one name, the pills this write makes are what Send
        // reads; a name with an unbalanced quote mark is read as Thunderbird reads such a
        // header itself. A pill with no address (typed text that is not an address) is
        // kept like any other recipient.
        const before = tmRecipients(win, current);
        const nativePatch = {};
        for (const field of ['to', 'cc', 'bcc']) {
          // Optional schema properties arrive as null at the experiment boundary.
          const delta = deltas[field];
          if (delta == null) continue;
          const removes = delta.removes || [];
          const removed = new Set(removes.filter(email => email !== '*').map(email => email.toLowerCase()));
          const mailboxes = removes.includes('*') ? [] :
            TMRecipientMailServices.headerParser.parseEncodedHeaderW(current[field] || '')
              .filter(mailbox => !removed.has(mailbox.email.toLowerCase()));
          const seen = new Set(mailboxes.map(mailbox => mailbox.email.toLowerCase()));
          for (const add of delta.adds || []) {
            const email = String(add.email || '').trim();
            if (!email || email === '*' || seen.has(email.toLowerCase())) continue;
            mailboxes.push({ name: String(add.name || '').trim(), email });
            seen.add(email.toLowerCase());
          }
          nativePatch[field] = mailboxes
            .map(mailbox => TMRecipientMailServices.headerParser.makeMimeAddress(mailbox.name, mailbox.email))
            .join(',');
        }
        if (Object.keys(nativePatch).length) {
          const active = win.document.activeElement;
          win.SetComposeDetails(nativePatch);
          active?.focus();
        }
        return before;
      },
      read: async tabId => {
        const win = composeWindow(tabId);
        return tmRecipients(win, win.GetComposeDetails());
      },
      watch: async tabId => {
        const win = composeWindow(tabId);
        if (this.observers.has(win)) return;
        // Thunderbird has no event for this. A recipient is a pill in its field's row, and holds its text in an attribute.
        const observer = new win.MutationObserver(() => this.emit('onChanged', tabId));
        observer.observe(win.document.getElementById('recipientsContainer'), {
          subtree: true, childList: true, attributes: true, attributeFilter: ['fullAddress'],
        });
        this.observers.set(win, observer);
        win.addEventListener('unload', () => this.observers.delete(win), { once: true });
      },
      showLines: async (tabId, lines) => {
        const win = composeWindow(tabId);
        this.bubbles.get(win)?.remove();
        this.bubbles.delete(win);
        if (lines.length === 0) return;
        const bubble = tmLinesBubble(win.document, lines, () => this.emit('onLinesClosed', tabId));
        win.document.getElementById('FindToolbar').before(bubble);
        this.bubbles.set(win, bubble);
        win.addEventListener('unload', () => this.bubbles.delete(win), { once: true });
      },
      onChanged: event('onChanged'),
      onLinesClosed: event('onLinesClosed'),
    }};
  }
  onShutdown() {
    this.operations = new WeakMap();
    for (const observer of this.observers.values()) observer.disconnect();
    this.observers.clear();
    for (const bubble of this.bubbles.values()) bubble.remove();
    this.bubbles.clear();
  }
};
