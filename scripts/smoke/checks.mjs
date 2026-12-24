/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The release smoke's checks after install (scripts/smoke/tb-smoke.mjs run). Chrome-context scripts are strings run
// over Marionette; what they return is states and counts, plus the captured request bodies, which stay in this
// process's memory and are judged by privacyVerdict, never printed.

import { readFileSync } from "node:fs";
import { SMOKE } from "./config.mjs";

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

// The written placeholder spelling (agent/modules/privacyFilter/placeholder.js placeholderText): `[KIND_id]`, the id
// `id.length` characters of `id.alphabet` (privacy-filter-config.json, read here so the two never drift apart).
const ID = JSON.parse(readFileSync(new URL("../../agent/modules/privacyFilter/privacy-filter-config.json", import.meta.url), "utf8")).id;
const ID_PATTERN = `[${ID.alphabet}]{${ID.length}}`;
const placeholder = (kind) => new RegExp(`\\[${kind}_${ID_PATTERN}\\]`);

/** Judges the request bodies sent to the TabMail backend. Only bodies that carry the marker are about the test mail.
 * Pass needs at least one such body, none holding the card number (spaced or not) or the code, and every such body
 * that names the mail's card or code line holding its placeholder instead. Returns counts and booleans only. */
const holdsCard = (body) => body.includes(TEST_CARD) || body.includes(TEST_CARD.replace(/ /g, ""));
// The code as a number of its own, so a longer number that happens to contain its digits (a timestamp) is not a leak.
const holdsCode = (body) => new RegExp(`(^|\\D)${TEST_CODE}(\\D|$)`).test(body);

/** Where a request body holds a real value, as JSON locations with the message's role and, for a tool result or a
 * tool call, the tool's name: "messages[4].content (tool email_read) code". Never any text of the body. */
export function realValueLocations(body) {
  let json;
  try {
    json = JSON.parse(body);
  } catch (_) {
    return [`not JSON${holdsCard(body) ? " card" : ""}${holdsCode(body) ? " code" : ""}`];
  }
  const toolNames = new Map();
  for (const message of Array.isArray(json?.messages) ? json.messages : []) {
    for (const call of Array.isArray(message?.tool_calls) ? message.tool_calls : []) toolNames.set(call?.id, call?.function?.name);
  }
  const found = [];
  const walk = (value, path, message) => {
    if (typeof value === "string") {
      const kinds = [holdsCard(value) && "card", holdsCode(value) && "code"].filter(Boolean);
      if (!kinds.length) return;
      const tool = message?.role === "tool" ? toolNames.get(message.tool_call_id) : message?.tool_calls ? "call" : null;
      found.push(`${path}${message?.role ? ` (${message.role}${tool ? ` ${tool}` : ""})` : ""} ${kinds.join("+")}`);
    } else if (Array.isArray(value)) {
      value.forEach((item, i) => walk(item, `${path}[${i}]`, path === "messages" ? item : message));
    } else if (value && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) walk(item, path ? `${path}.${key}` : key, message);
    }
  };
  walk(json, "", null);
  return found;
}

/** Whether a request body holds the test mail's card number or code. */
export function holdsRealValue(body) {
  return holdsCard(body) || holdsCode(body);
}

export function privacyVerdict(bodies, marker) {
  const about = bodies.filter((b) => b.includes(marker));
  // Every request counts for a leak, about the test mail or not: a tool round can carry a value without the subject.
  const leaks = bodies.filter(holdsRealValue);
  const withCardLine = about.filter((b) => b.includes("The card on file is"));
  const withCodeLine = about.filter((b) => b.includes("verification code is"));
  const cardPlaceheld = withCardLine.filter((b) => placeholder("CARD").test(b));
  const codePlaceheld = withCodeLine.filter((b) => placeholder("CODE").test(b));
  const pass = about.length > 0 && leaks.length === 0 && withCardLine.length > 0 && withCodeLine.length > 0
    && cardPlaceheld.length === withCardLine.length && codePlaceheld.length === withCodeLine.length;
  const cardLeaks = bodies.filter(holdsCard).length;
  return {
    pass, requests: bodies.length, aboutMail: about.length, leaks: leaks.length, cardLeaks,
    codeLeaks: bodies.filter(holdsCode).length,
    cardLines: withCardLine.length, cardPlaceholders: cardPlaceheld.length,
    codeLines: withCodeLine.length, codePlaceholders: codePlaceheld.length,
  };
}

/** Judges text shown to the user (a chat reply, a draft's own text) about the test mail. It must hold the card number
 * (spaced or not) and the code with their real values, no placeholder, and no other run of 6 or more digits (spaces
 * and dashes between digits allowed), which would be an invented number. Returns booleans and counts only. */
export function shownValuesVerdict(text, marker) {
  const cardDigits = TEST_CARD.replace(/ /g, "");
  const card = text.includes(TEST_CARD) || text.includes(cardDigits);
  const code = text.includes(TEST_CODE);
  const placeholders = (text.match(new RegExp(`\\[[A-Z]+_${ID_PATTERN}\\]`, "gi")) || []).length;
  const rest = text.split(TEST_CARD).join(" ").split(cardDigits).join(" ").split(TEST_CODE).join(" ").split(marker).join(" ");
  const invented = (rest.match(/\d[\d -]*\d/g) || []).filter((run) => run.replace(/\D/g, "").length >= 6).length;
  return { pass: card && code && placeholders === 0 && invented === 0, card, code, placeholders, invented };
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

// The Gmail account signed in to the smoke profile: an IMAP server at Google with OAuth2, and its default identity.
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

// Moves every copy of the test mail (Inbox, Sent, and a reply draft check g left in Drafts) to Trash: the copies whose
// subject holds the given text.
// A run passes its own subject at the end, and SMOKE_SUBJECT_PREFIX at the start to clear a killed run's copies.
export const TRASH_TEST_MAIL = `
  const [accountKey, subject] = arguments;
  const { MailServices } = ChromeUtils.importESModule("resource:///modules/MailServices.sys.mjs");
  const account = MailServices.accounts.getAccount(accountKey);
  const root = account.incomingServer.rootFolder;
  let moved = 0;
  for (const flag of [Ci.nsMsgFolderFlags.Inbox, Ci.nsMsgFolderFlags.SentMail, Ci.nsMsgFolderFlags.Drafts]) {
    const folder = root.getFolderWithFlags(flag);
    if (!folder) continue;
    await new Promise((resolve) => {
      try { folder.updateFolderWithListener(null, { OnStartRunningUrl() {}, OnStopRunningUrl() { resolve(); } }); } catch (e) { resolve(); }
    });
    // includes, not startsWith: a draft of a reply is "Re: <subject>".
    const hdrs = [...folder.messages].filter((h) => (h.mime2DecodedSubject || "").includes(subject));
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
    for (const end = Date.now() + ms; Date.now() < end; await wait(${SMOKE.scriptPollMs})) { try { if (test()) return true; } catch (e) {} }
    return false;
  };
  const inbox = MailServices.accounts.getAccount(accountKey).incomingServer.rootFolder
    .getFolderWithFlags(Ci.nsMsgFolderFlags.Inbox);
  const listview = Services.prefs.prefHasUserValue("mail.threadpane.listview")
    ? Services.prefs.getIntPref("mail.threadpane.listview") : null;
  for (const w of [...Services.wm.getEnumerator("mail:3pane")]) w.close();
  const closed = await until(() => ![...Services.wm.getEnumerator("mail:3pane")].length, ${SMOKE.windowsClosedMs});
  const win = Services.ww.openWindow(null, "chrome://messenger/content/messenger.xhtml", "_blank",
    "chrome,dialog=no,all", null);
  const tabmail = () => win.document.getElementById("tabmail");
  // Any folder tab, not the current one: the window may restore another tab (the add-on's settings) in front.
  const opened = await until(() => tabmail()?.tabInfo.some((t) => t.mode.name === "mail3PaneTab"
    && t.chromeBrowser?.contentWindow?.threadTree), ${SMOKE.windowOpenedMs});
  if (!closed || !opened) return { closed, opened, tabs: [] };
  const first = tabmail().tabInfo.find((t) => t.mode.name === "mail3PaneTab");
  tabmail().switchToTab(first);
  first.chromeBrowser.contentWindow.displayFolder(inbox.URI);
  tabmail().openTab("mail3PaneTab", { folderURI: inbox.URI, background: false });
  const tabs = [];
  for (const tab of tabmail().tabInfo.filter((t) => t.mode.name === "mail3PaneTab")) {
    tabmail().switchToTab(tab);
    const about3 = tab.chromeBrowser.contentWindow;
    await until(() => about3.gFolder?.URI === inbox.URI && about3.gDBView?.rowCount > 0, ${SMOKE.inboxRowsMs});
    const views = {};
    for (const view of ["cards", "table"]) {
      // Thunderbird reads the view from this pref (0 cards, 1 table); updateThreadView() takes no argument.
      Services.prefs.setIntPref("mail.threadpane.listview", view === "table" ? 1 : 0);
      about3.threadPane.updateThreadView();
      await wait(${SMOKE.viewSettleMs});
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

// Checks f and g: opens the add-on's chat page in a tab, with the TmSmoke actor (scripts/smoke/actors) registered for
// it. The actor file is served from the profile's chrome folder, the one folder of the profile the extension process
// may read. Keeps the tab on Services for the calls that follow.
export const OPEN_CHAT = `
  const [actorDir, addonId] = arguments;
  const dir = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
  dir.initWithPath(actorDir);
  Services.io.getProtocolHandler("resource").QueryInterface(Ci.nsIResProtocolHandler)
    .setSubstitution("tmsmoke", Services.io.newFileURI(dir));
  try { ChromeUtils.unregisterWindowActor("TmSmoke"); } catch (e) {}
  ChromeUtils.registerWindowActor("TmSmoke", { child: { esModuleURI: "resource://tmsmoke/TmSmokeChild.sys.mjs" },
    matches: ["moz-extension://*/chat/chat.html"], remoteTypes: ["extension"] });
  const url = WebExtensionPolicy.getByID(addonId).getURL("chat/chat.html");
  const tab = Services.wm.getMostRecentWindow("mail:3pane").document.getElementById("tabmail").openTab("contentTab", { url });
  Services.__tmSmokeChat = tab;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < ${SMOKE.chatOpenTries}; i++) {
    await wait(${SMOKE.chatOpenPollMs});
    try {
      const actor = tab.browser.browsingContext.currentWindowGlobal.getActor("TmSmoke");
      const state = await Promise.race([actor.sendQuery("state"), wait(${SMOKE.chatStateMs}).then(() => null)]);
      if (state && state.input && state.send) return true;
    } catch (e) {}
  }
  return false;
`;

// Sends one actor message to the chat page ("send" with { text }, or "replies").
export const CHAT_QUERY = `
  const [name, data] = arguments;
  return Services.__tmSmokeChat.browser.browsingContext.currentWindowGlobal.getActor("TmSmoke").sendQuery(name, data);
`;

export const CLOSE_CHAT = `
  const tab = Services.__tmSmokeChat;
  if (tab) Services.wm.getMostRecentWindow("mail:3pane").document.getElementById("tabmail").closeTab(tab);
  delete Services.__tmSmokeChat;
  try { ChromeUtils.unregisterWindowActor("TmSmoke"); } catch (e) {}
  return true;
`;

// Check g: finds the compose window whose subject holds the marker, returns the text the draft adds (the quoted
// original removed: it holds the real values by itself), then closes the window without sending or saving.
export const TAKE_DRAFT = `
  const [marker] = arguments;
  for (const w of [...Services.wm.getEnumerator("msgcompose")]) {
    const subject = w.document.getElementById("msgSubject")?.value || "";
    if (!subject.includes(marker)) continue;
    const body = w.document.getElementById("messageEditor").contentDocument.body.cloneNode(true);
    for (const q of body.querySelectorAll("blockquote, .moz-cite-prefix, .moz-signature")) q.remove();
    const text = body.textContent || "";
    w.ComposeCanClose = () => true;
    w.close();
    return { found: true, text };
  }
  return { found: false, text: "" };
`;

// The add-on's state as Thunderbird sees it.
export const ADDON_STATE = `
  const [id] = arguments;
  const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
  const a = await AddonManager.getAddonByID(id);
  return a && { version: a.version, isActive: a.isActive, appDisabled: a.appDisabled, isCompatible: a.isCompatible };
`;

// The add-on's contact piece (tmContact) on this Thunderbird's own contact code, on made-up text; nothing is saved. A new
// Thunderbird whose code lacks or changed something the piece uses fails here. Returns "" or what went wrong.
export const CONTACT_PIECE = `
  const [id] = arguments;
  try {
    const { extension } = WebExtensionPolicy.getByID(id);
    const piece = extension.apiManager.getAPI("tmContact", extension, "addon_parent").getAPI().tmContact;
    const added = await piece.change("", { name: "Lee, Kim", last_name: "Lee; PhD", email: "kim@example.com", other_emails: ["lee@example.com"] });
    const held = added.replace("END:VCARD", "X-SMOKE:kept\\r\\nEND:VCARD");
    const text = await piece.change(held, { name: "", first_name: "Kim", nickname: "K, Kim", email: "lee@example.com", other_emails: ["new@example.com"] });
    const read = JSON.stringify(await piece.read(text));
    const expected = JSON.stringify({ name: "", first_name: "Kim", last_name: "Lee; PhD", nickname: "K, Kim", emails: ["lee@example.com", "new@example.com"] });
    if (read !== expected) return "read " + read;
    return text.includes("X-SMOKE:kept") ? "" : "another entry was lost";
  } catch (e) {
    return String(e);
  }
`;
