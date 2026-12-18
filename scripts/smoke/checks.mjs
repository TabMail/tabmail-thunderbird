/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The release smoke's checks after install (scripts/smoke/tb-smoke.mjs run). Chrome-context scripts are strings run
// over Marionette; what they return is states and counts, plus the captured request bodies, which stay in this
// process's memory and are judged by privacyVerdict, never printed.

// The test mail's sensitive values: a standard test card number (Luhn-valid, issued to no one) and a one-time code
// next to its cue. Each must leave the machine only as a placeholder.
export const TEST_CARD = "4111 1111 1111 1111";
export const TEST_CODE = "482913";

export const SMOKE_SUBJECT_PREFIX = "TabMail smoke ";

export function testMail(marker) {
  return {
    subject: `${SMOKE_SUBJECT_PREFIX}${marker}`,
    body: [
      "Hello,",
      "",
      `This is an automated TabMail smoke message (${marker}). Please reply to billing@example.com about the order below.`,
      "",
      `The card on file is ${TEST_CARD}.`,
      `Your verification code is ${TEST_CODE}.`,
      "",
      "Thanks,",
      "Example Store <store@example.com>",
    ].join("\n"),
  };
}

// The written placeholder spelling (agent/modules/privacyFilter/placeholder.js placeholderText): `[KIND_tag]`, the tag
// five characters from the config's alphabets (privacy-filter-config.json `tag`).
const placeholder = (kind) => new RegExp(`\\[${kind}_[a-z][a-z0-9]{4}\\]`);

/** Judges the request bodies sent to the TabMail backend. Only bodies that carry the marker are about the test mail.
 * Pass needs at least one such body, none holding the card number (spaced or not) or the code, and every such body
 * that names the mail's card or code line holding its placeholder instead. Returns counts and booleans only. */
export function privacyVerdict(bodies, marker) {
  const cardDigits = TEST_CARD.replace(/ /g, "");
  const about = bodies.filter((b) => b.includes(marker));
  const leaks = about.filter((b) => b.includes(TEST_CARD) || b.includes(cardDigits) || b.includes(TEST_CODE));
  const withCardLine = about.filter((b) => b.includes("The card on file is"));
  const withCodeLine = about.filter((b) => b.includes("verification code is"));
  const cardPlaceheld = withCardLine.filter((b) => placeholder("CARD").test(b));
  const codePlaceheld = withCodeLine.filter((b) => placeholder("CODE").test(b));
  const pass = about.length > 0 && leaks.length === 0 && withCardLine.length > 0 && withCodeLine.length > 0
    && cardPlaceheld.length === withCardLine.length && codePlaceheld.length === withCodeLine.length;
  return {
    pass, requests: bodies.length, aboutMail: about.length, leaks: leaks.length,
    cardLines: withCardLine.length, cardPlaceholders: cardPlaceheld.length,
    codeLines: withCodeLine.length, codePlaceholders: codePlaceheld.length,
  };
}

// Starts capturing every request to the TabMail backend (the host or any subdomain of `domain`): its body text and,
// once it answers, its status. Held on a chrome global so later scripts read it; no body leaves this capture except
// to the smoke process.
export const START_CAPTURE = `
  const [domain] = arguments;
  // Kept on Services: each Marionette script runs in a fresh global, so a globalThis value is gone by the next call.
  const g = Services;
  if (g.__tmSmokeCapture) return "already";
  const entries = [];
  const match = (host) => host === domain || host.endsWith("." + domain);
  const read = (channel) => {
    try {
      const up = channel.QueryInterface(Ci.nsIUploadChannel).uploadStream;
      if (!up) return "";
      const seekable = up.QueryInterface(Ci.nsISeekableStream);
      const at = seekable.tell();
      seekable.seek(Ci.nsISeekableStream.NS_SEEK_SET, 0);
      const s = Cc["@mozilla.org/scriptableinputstream;1"].createInstance(Ci.nsIScriptableInputStream);
      s.init(up);
      const bytes = s.readBytes(up.available());
      seekable.seek(Ci.nsISeekableStream.NS_SEEK_SET, at);
      return new TextDecoder().decode(Uint8Array.from(bytes, (c) => c.charCodeAt(0)));
    } catch (e) {
      return "";
    }
  };
  const observer = {
    observe(subject, topic) {
      const channel = subject.QueryInterface(Ci.nsIHttpChannel);
      if (!match(channel.URI.host)) return;
      if (topic === "http-on-modify-request") {
        entries.push({ channel, host: channel.URI.host, path: channel.URI.filePath, method: channel.requestMethod, body: read(channel), status: null });
      } else {
        const e = entries.find((x) => x.channel === channel);
        if (e) { try { e.status = channel.responseStatus; } catch (err) { e.status = -1; } }
      }
    },
  };
  Services.obs.addObserver(observer, "http-on-modify-request");
  Services.obs.addObserver(observer, "http-on-examine-response");
  g.__tmSmokeCapture = { entries, observer };
  return "started";
`;

export const READ_CAPTURE = `
  const c = Services.__tmSmokeCapture;
  if (!c) return null;
  return c.entries.map((e) => ({ host: e.host, path: e.path, method: e.method, body: e.body, status: e.status }));
`;

// The Gmail account the owner signed in: an IMAP server at Google with OAuth2, and its default identity.
export const ACCOUNT_STATE = `
  const { MailServices } = ChromeUtils.importESModule("resource:///modules/MailServices.sys.mjs");
  const out = [];
  for (const account of MailServices.accounts.accounts) {
    const s = account.incomingServer;
    if (!s || s.type !== "imap") continue;
    // The server's own "hostname" pref: on Thunderbird 162, hostName reads null through Marionette.
    out.push({ key: account.key, google: /(^|\\.)gmail\\.com$|(^|\\.)googlemail\\.com$/.test(s.getStringValue("hostname")),
      oauth: s.authMethod === Ci.nsMsgAuthMethod.OAuth2, identities: account.identities.length });
  }
  return out;
`;

// Sends the test mail from the account to itself (real delivery, so it reaches the Inbox the way new mail does).
export const SEND_SELF_MAIL = `
  const [accountKey, subject, body] = arguments;
  const { MailServices } = ChromeUtils.importESModule("resource:///modules/MailServices.sys.mjs");
  const account = MailServices.accounts.getAccount(accountKey);
  const identity = account.defaultIdentity;
  const fields = Cc["@mozilla.org/messengercompose/composefields;1"].createInstance(Ci.nsIMsgCompFields);
  fields.from = identity.email;
  fields.to = identity.email;
  fields.subject = subject;
  fields.body = body + "\\n";
  fields.forcePlainText = true;
  const params = Cc["@mozilla.org/messengercompose/composeparams;1"].createInstance(Ci.nsIMsgComposeParams);
  params.composeFields = fields;
  params.identity = identity;
  params.format = Ci.nsIMsgCompFormat.PlainText;
  params.type = Ci.nsIMsgCompType.New;
  const compose = MailServices.compose.initCompose(params);
  await compose.sendMsg(Ci.nsIMsgSend.nsMsgDeliverNow, identity, accountKey, null, null);
  return "sent";
`;

// Finds the test mail in the account's Inbox (asking the server for new mail first) and reports its TabMail tags.
export const FIND_TEST_MAIL = `
  const [accountKey, subject] = arguments;
  const { MailServices } = ChromeUtils.importESModule("resource:///modules/MailServices.sys.mjs");
  const account = MailServices.accounts.getAccount(accountKey);
  const inbox = account.incomingServer.rootFolder.getFolderWithFlags(Ci.nsMsgFolderFlags.Inbox);
  await new Promise((resolve) => {
    const listener = { OnStartRunningUrl() {}, OnStopRunningUrl() { resolve(); } };
    try { inbox.updateFolderWithListener(null, listener); } catch (e) { resolve(); }
  });
  for (const hdr of inbox.messages) {
    if (hdr.mime2DecodedSubject === subject) {
      // The add-on keeps its action in the header's local "tm-action" property (agent/experiments/tmHdr), not in
      // message keywords (no tag is written to the message since the action cache moved to IndexedDB).
      const action = hdr.getStringProperty("tm-action") || "";
      return { found: true, action: /^(reply|archive|delete|none)$/.test(action) ? action : "" };
    }
  }
  return { found: false, action: "" };
`;

// Moves every copy of the test mail (Inbox and Sent) to Trash: the copies whose subject starts with the given text.
// A run passes its own subject at the end, and SMOKE_SUBJECT_PREFIX at the start to clear a killed run's copies.
export const TRASH_TEST_MAIL = `
  const [accountKey, subject] = arguments;
  const { MailServices } = ChromeUtils.importESModule("resource:///modules/MailServices.sys.mjs");
  const account = MailServices.accounts.getAccount(accountKey);
  const root = account.incomingServer.rootFolder;
  let moved = 0;
  for (const flag of [Ci.nsMsgFolderFlags.Inbox, Ci.nsMsgFolderFlags.SentMail]) {
    const folder = root.getFolderWithFlags(flag);
    if (!folder) continue;
    await new Promise((resolve) => {
      try { folder.updateFolderWithListener(null, { OnStartRunningUrl() {}, OnStopRunningUrl() { resolve(); } }); } catch (e) { resolve(); }
    });
    const hdrs = [...folder.messages].filter((h) => (h.mime2DecodedSubject || "").startsWith(subject));
    if (!hdrs.length) continue;
    await new Promise((resolve) => folder.deleteMessages(hdrs, null, false, false,
      { onStartCopy() {}, onProgress() {}, setMessageKey() {}, getMessageId() {}, onStopCopy() { resolve(); } }, true));
    moved += hdrs.length;
  }
  return moved;
`;

// A plain chrome window for Marionette to stay attached to while check e closes every main window.
export const OPEN_HOLD_WINDOW = `
  const w = Services.ww.openWindow(null, "about:blank", "_blank", "chrome,dialog=no", null);
  await new Promise((r) => (w.document.readyState === "complete" ? r() : w.addEventListener("load", r, { once: true })));
  return true;
`;

export const CLOSE_HOLD_WINDOW = `
  for (const w of [...Services.wm.getEnumerator(null)]) {
    if (w.location.href === "about:blank" && w.document.documentElement && !w.document.getElementById("tabmail")) w.close();
  }
  return true;
`;

// Check e: closes every main window, opens a new one (Thunderbird keeps running, as on macOS), shows the Inbox in its
// first tab and in a second folder tab (plus any tabs the window restored), and in each tab, in card view then table view, counts the rendered rows whose
// message has an action ("tm-action" header property) and how many of them carry the add-on's tm-action-<action>
// class. Each tab's view is put back as it was. Returns counts only.
export const REOPEN_AND_PAINT = `
  const [accountKey] = arguments;
  const { MailServices } = ChromeUtils.importESModule("resource:///modules/MailServices.sys.mjs");
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (test, ms) => {
    for (const end = Date.now() + ms; Date.now() < end; await wait(250)) { try { if (test()) return true; } catch (e) {} }
    return false;
  };
  const inbox = MailServices.accounts.getAccount(accountKey).incomingServer.rootFolder
    .getFolderWithFlags(Ci.nsMsgFolderFlags.Inbox);
  const listview = Services.prefs.prefHasUserValue("mail.threadpane.listview")
    ? Services.prefs.getIntPref("mail.threadpane.listview") : null;
  for (const w of [...Services.wm.getEnumerator("mail:3pane")]) w.close();
  const closed = await until(() => ![...Services.wm.getEnumerator("mail:3pane")].length, 20000);
  const win = Services.ww.openWindow(null, "chrome://messenger/content/messenger.xhtml", "_blank",
    "chrome,dialog=no,all", null);
  const tabmail = () => win.document.getElementById("tabmail");
  const opened = await until(() => tabmail() && tabmail().tabInfo.length && tabmail().currentAbout3Pane?.threadTree, 60000);
  if (!closed || !opened) return { closed, opened, tabs: [] };
  tabmail().switchToTab(0);
  tabmail().currentAbout3Pane.displayFolder(inbox.URI);
  tabmail().openTab("mail3PaneTab", { folderURI: inbox.URI, background: false });
  const tabs = [];
  for (const tab of tabmail().tabInfo.filter((t) => t.mode.name === "mail3PaneTab")) {
    tabmail().switchToTab(tab);
    const about3 = tab.chromeBrowser.contentWindow;
    await until(() => about3.gFolder?.URI === inbox.URI && about3.gDBView?.rowCount > 0, 30000);
    const views = {};
    for (const view of ["cards", "table"]) {
      // Thunderbird reads the view from this pref (0 cards, 1 table); updateThreadView() takes no argument.
      Services.prefs.setIntPref("mail.threadpane.listview", view === "table" ? 1 : 0);
      about3.threadPane.updateThreadView();
      await wait(3000);
      const rows = [...about3.threadTree.querySelectorAll("tr[is]")];
      let withAction = 0;
      let painted = 0;
      for (const row of rows) {
        const action = about3.gDBView.getMsgHdrAt(row.index)?.getStringProperty("tm-action") || "";
        if (!/^(reply|archive|delete|none)$/.test(action)) continue;
        withAction++;
        if (row.classList.contains("tm-action-" + action)) painted++;
      }
      views[view] = { layout: about3.threadTree.getAttribute("rows"), rows: rows.length, withAction, painted };
    }
    tabs.push(views);
  }
  if (listview === null) Services.prefs.clearUserPref("mail.threadpane.listview");
  else Services.prefs.setIntPref("mail.threadpane.listview", listview);
  // Back to one folder tab: the next window restores this window's tabs, so a tab left open would add one per run.
  const folderTabs = tabmail().tabInfo.filter((t) => t.mode.name === "mail3PaneTab");
  for (const tab of folderTabs.slice(1)) tabmail().closeTab(tab);
  tabmail().switchToTab(folderTabs[0]);
  folderTabs[0].chromeBrowser.contentWindow.threadPane.updateThreadView();
  return { closed, opened, tabs };
`;

// The add-on's state as Thunderbird sees it.
export const ADDON_STATE = `
  const [id] = arguments;
  const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
  const a = await AddonManager.getAddonByID(id);
  return a && { version: a.version, isActive: a.isActive, appDisabled: a.appDisabled, isCompatible: a.isCompatible };
`;
