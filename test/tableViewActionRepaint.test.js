/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const TM_HDR_SOURCE = new URL(
  "../agent/experiments/tmHdr/tmHdr.sys.mjs",
  import.meta.url
);
const TABLE_VIEW_SOURCE = new URL(
  "../theme/experiments/tmMessageListTableView/tmMessageListTableView.sys.mjs",
  import.meta.url
);

const ACTION_COLORS = {
  reply: "#2e7d32",
  archive: "#1565c0",
  delete: "#c62828",
  none: "#757575",
};

class MockClassList {
  constructor() {
    this.values = new Set();
  }

  add(value) {
    this.values.add(value);
  }

  remove(value) {
    this.values.delete(value);
  }

  contains(value) {
    return this.values.has(value);
  }
}

class MockStyle {
  constructor() {
    this.values = new Map();
  }

  setProperty(name, value, priority = "") {
    this.values.set(name, { value, priority });
  }

  removeProperty(name) {
    this.values.delete(name);
  }

  getPropertyValue(name) {
    return this.values.get(name)?.value || "";
  }

  getPropertyPriority(name) {
    return this.values.get(name)?.priority || "";
  }
}

function makeHeader(messageKey, folderOverrides = {}) {
  const properties = new Map();
  const folder = {
    URI: "mailbox://account/Inbox",
    flags: 1,
    getUriForMsg: hdr => `mailbox-message://${hdr.messageKey}`,
    ...folderOverrides,
  };
  const hdr = {
    messageKey,
    messageId: `<message-${messageKey}@example.test>`,
    folder,
    setStringProperty(name, value) {
      properties.set(name, String(value));
    },
    getStringProperty(name) {
      return properties.get(name) || "";
    },
  };
  return hdr;
}

function makeView({
  headersByIndex,
  findIndexOfMsgHdr,
  findIndexForMsgURI,
  findKey,
  selectionIndex = 0,
}) {
  const rowsByIndex = new Map();
  const view = {
    rowCount: Math.max(...headersByIndex.keys()) + 1,
    msgFolder: { URI: "mailbox://account/Inbox" },
    selection: { currentIndex: selectionIndex },
    rowsByIndex,
    getMsgHdrAt(index) {
      return headersByIndex.get(index) || null;
    },
    getMessageHdrAt(index) {
      return headersByIndex.get(index) || null;
    },
    findIndexOfMsgHdr,
    findIndexForMsgURI,
    FindKey: findKey,

  };
  return view;
}

function makeTableDocument(view, renderedIndices) {
  class ThreadRow {
    constructor(index) {
      this._index = index;
      this.view = view;
      this.nodeType = 1;
      this.classList = new MockClassList();
      this.style = new MockStyle();
      this.nativeFillCount = 0;
    }

    fillRow() {
      this.nativeFillCount++;
    }

    querySelector() {
      return null;
    }

    matches(selector) {
      return selector.includes("thread-row") || selector.includes("threadTree-row");
    }

    closest() {
      return this;
    }
  }

  const rows = renderedIndices.map(index => new ThreadRow(index));
  for (const row of rows) {
    view.rowsByIndex.set(row._index, row);
  }

  const scheduledFrames = new Map();
  let nextFrameId = 1;
  const tree = {
    // Thunderbird exposes invalidation on the thread tree, not nsIMsgDBView.
    invalidateRow(index) {
      view.rowsByIndex.get(index)?.fillRow();
    },
    invalidate() {
      for (const row of rows) row.fillRow();
    },
    querySelectorAll() {
      return rows;
    },
  };
  const doc = {
    readyState: "complete",
    observer: null,
    getElementById(id) {
      return id === "threadTree" ? tree : null;
    },
    querySelector(selector) {
      if (selector === '[is="thread-card"]') return null;
      if (selector === '[is="thread-row"]') return rows[0] || null;
      return null;
    },
  };
  const contentWindow = {
    document: doc,
    gDBView: view,
    customElements: {
      get(name) {
        return name === "thread-row" ? ThreadRow : null;
      },
    },
    MutationObserver: class {
      constructor(callback) {
        this.callback = callback;
        this.connected = false;
        doc.observer = this;
      }

      observe() {
        this.connected = true;
      }

      disconnect() {
        this.connected = false;
      }
    },
    requestAnimationFrame(callback) {
      const id = nextFrameId++;
      scheduledFrames.set(id, callback);
      return id;
    },
    cancelAnimationFrame(id) {
      scheduledFrames.delete(id);
    },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = contentWindow;
  doc.fireInsertion = node => {
    if (!doc.observer?.connected) return;
    doc.observer.callback([{ target: tree, addedNodes: node ? [node] : [] }]);
  };
  doc.flushAnimationFrames = () => {
    const callbacks = [...scheduledFrames.values()];
    scheduledFrames.clear();
    for (const callback of callbacks) callback();
  };
  doc.pendingAnimationFrameCount = () => scheduledFrames.size;

  return { contentWindow, doc, rows, ThreadRow };
}

function makeOuterWindow(contentWindows, currentIndex = 0) {
  const tabmail = {
    currentAbout3Pane: contentWindows[currentIndex],
    currentTabInfo: {
      chromeBrowser: { contentWindow: contentWindows[currentIndex] },
    },
    tabInfo: contentWindows.map(contentWindow => ({
      chromeBrowser: { contentWindow },
    })),
    tabContainer: {
      addEventListener() {},
      removeEventListener() {},
    },
  };
  return {
    document: {
      readyState: "complete",
      getElementById(id) {
        return id === "tabmail" ? tabmail : null;
      },
      querySelector() {
        return null;
      },
    },
    addEventListener() {},
  };
}

function makeServices(windows) {
  const observers = new Map();
  return {
    obs: {
      observers,
      addObserver(observer, topic) {
        if (!observers.has(topic)) observers.set(topic, new Set());
        observers.get(topic).add(observer);
      },
      removeObserver(observer, topic) { observers.get(topic)?.delete(observer); },
      notifyObservers(subject, topic) {
        for (const observer of [...(observers.get(topic) || [])]) observer.observe(subject, topic);
      },
    },
    wm: {
      getEnumerator() {
        let index = 0;
        return {
          hasMoreElements() {
            return index < windows.length;
          },
          getNext() {
            return windows[index++];
          },
        };
      },
    },
  };
}

function makeExperimentSandbox(Services) {
  class ExtensionAPI {
    constructor(extension) {
      this.extension = extension;
    }
  }
  class EventManager {
    api() {
      return {};
    }
  }
  const ExtensionCommon = { ExtensionAPI, ExtensionAPIPersistent: ExtensionAPI, EventManager };
  const windowListeners = new Map();
  const ExtensionSupport = {
    windowListeners,
    registerWindowListener(id, listener) { windowListeners.set(id, listener); },
    unregisterWindowListener(id) { windowListeners.delete(id); },
  };
  const MailServices = {
    tags: {
      getColorForKey(key) {
        return ACTION_COLORS[key.replace(/^tm_/, "")] || null;
      },
    },
  };
  const silentConsole = {
    log() {},
    warn() {},
    error() {},
  };
  return {
    ExtensionSupport,
    Services,
    Components: {
      interfaces: {
        nsMsgMessageFlags: {
          Replied: 1,
          Forwarded: 2,
          Read: 4,
        },
      },
    },
    Ci: { nsMsgFolderFlags: { Inbox: 1, Virtual: 2 } },
    ChromeUtils: {
      importESModule(uri) {
        if (uri.includes("ExtensionCommon")) return { ExtensionCommon };
        if (uri.includes("ExtensionSupport")) return { ExtensionSupport };
        if (uri.includes("MailServices")) return { MailServices };
        if (uri.includes("MailUtils")) return { MailUtils: {} };
        throw new Error(`Unexpected import: ${uri}`);
      },
    },
    console: silentConsole,
  };
}

function loadExperiment(sourceUrl, className, sandbox) {
  const source = readFileSync(sourceUrl, "utf8");
  runInNewContext(
    `${source}\nglobalThis.__ExperimentClass = ${className};`,
    sandbox,
    { filename: fileURLToPath(sourceUrl) }
  );
  return sandbox.__ExperimentClass;
}

async function startExperiments(Services, headersByWebExtensionId) {
  const listeners = new Map();
  const extension = {
    id: "table-repaint-test@example.test",
    on(name, callback) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(callback);
    },
    off(name, callback) { listeners.get(name)?.delete(callback); },
    emit(name, ...args) {
      for (const callback of listeners.get(name) || []) callback(name, ...args);
    },
    messageManager: {
      get(id) {
        return headersByWebExtensionId.get(id) || null;
      },
      convert(hdr) {
        return { id: hdr.messageKey };
      },
    },
  };
  const context = { extension };

  const tableSandbox = makeExperimentSandbox(Services);
  const TableExperiment = loadExperiment(
    TABLE_VIEW_SOURCE,
    "tmMessageListTableView",
    tableSandbox
  );
  const tableExperiment = new TableExperiment(extension);
  const tableApi = tableExperiment.getAPI(context).tmMessageListTableView;
  await tableApi.init();

  const hdrSandbox = makeExperimentSandbox(Services);
  const HdrExperiment = loadExperiment(TM_HDR_SOURCE, "tmHdr", hdrSandbox);
  const hdrApi = new HdrExperiment(extension).getAPI(context).tmHdr;

  return { hdrApi, tableApi, tableExperiment, windowListeners: tableSandbox.ExtensionSupport.windowListeners };
}

/** A main window opened after start-up, as Thunderbird hands it to a window listener: loaded,
 * with no tab yet (messenger.js opens the first 3-pane tab after the listener has run).
 * `openFirstTab()` opens that tab on its blank document; `finishTabLoad()` loads about:3pane and
 * sends "mail-startup-done" for this window, as Thunderbird's first-tab load handler does. */
function makeOpeningWindow(contentWindow, Services) {
  const tabmail = {
    currentAbout3Pane: null,
    currentTabInfo: null,
    tabInfo: [],
    tabContainer: { addEventListener() {}, removeEventListener() {} },
  };
  const unloadListeners = new Set();
  const win = {
    document: {
      readyState: "complete",
      getElementById(id) { return id === "tabmail" ? tabmail : null; },
      querySelector() { return null; },
    },
    addEventListener(type, listener) { if (type === "unload") unloadListeners.add(listener); },
    removeEventListener(type, listener) { if (type === "unload") unloadListeners.delete(listener); },
  };
  let tab = null;
  return {
    win,
    pendingWaits: () => Services.obs.observers.get("mail-startup-done")?.size ?? 0,
    openFirstTab() {
      const placeholder = { readyState: "uninitialized", location: { href: "about:blank" }, getElementById() { return null; }, querySelector() { return null; } };
      const placeholderWindow = { document: placeholder, customElements: { get() { return undefined; } }, addEventListener() {}, removeEventListener() {} };
      placeholder.defaultView = placeholderWindow;
      tab = { mode: { name: "mail3PaneTab" }, chromeBrowser: { contentWindow: placeholderWindow, contentDocument: placeholder } };
      tabmail.tabInfo = [tab];
      tabmail.currentTabInfo = tab;
    },
    finishTabLoad() {
      tab.chromeBrowser = { contentWindow, contentDocument: contentWindow.document };
      tabmail.currentAbout3Pane = contentWindow;
      Services.obs.notifyObservers(win, "mail-startup-done");
    },
    close() { for (const listener of [...unloadListeners]) listener({ type: "unload" }); },
  };
}

function expectPainted(row, action) {
  expect(row.classList.contains(`tm-action-${action}`)).toBe(true);
  expect(row.style.getPropertyValue("background-color")).toContain(ACTION_COLORS[action]);
  expect(row.style.getPropertyPriority("background-color")).toBe("important");
}

function expectUnpainted(row) {
  for (const action of Object.keys(ACTION_COLORS)) {
    expect(row.classList.contains(`tm-action-${action}`)).toBe(false);
  }
  expect(row.style.getPropertyValue("background-color")).toBe("");
}

describe("Table-view action repaint integration", () => {
  it("emits an untagged Inbox row's identity from the native table painter", async () => {
    const hdr = makeHeader(103);
    const view = makeView({
      headersByIndex: new Map([[0, hdr]]),
      findIndexOfMsgHdr: candidate => candidate === hdr ? 0 : -1,
      findIndexForMsgURI: () => -1,
      findKey: () => -1,
    });
    const doc = makeTableDocument(view, [0]);
    const { tableExperiment } = await startExperiments(
      makeServices([makeOuterWindow([doc.contentWindow])]), new Map([[103, hdr]])
    );
    const received = vi.fn(async () => {});
    const subscription = tableExperiment._registerUntaggedListener_MLTV({ async: received });
    doc.rows[0].fillRow();
    await Promise.resolve();
    expect(received).toHaveBeenCalledOnce();
    expect(received.mock.calls[0][0]).toEqual([{
      messageKey: 103,
      messageId: '<message-103@example.test>',
      weMsgId: 103,
      folderUri: 'mailbox://account/Inbox',
      rowIndex: 0,
    }]);
    subscription.unregister();
    doc.rows[0].fillRow();
    expect(received).toHaveBeenCalledOnce();
    tableExperiment.onShutdown(false);
  });

  // thunderbird#488: a main window opened after start-up got no colouring until a restart, because it
  // had no loaded 3-pane tab when the window listener ran. Every new main window is set up once its
  // first 3-pane tab has loaded.
  it("colours the rows of a main window opened after start-up, once its 3-pane tab has loaded", async () => {
    const hdr = makeHeader(104);
    hdr.setStringProperty("tm-action", "reply");
    const view = makeView({
      headersByIndex: new Map([[0, hdr]]),
      findIndexOfMsgHdr: candidate => candidate === hdr ? 0 : -1,
      findIndexForMsgURI: () => -1,
      findKey: () => -1,
    });
    const doc = makeTableDocument(view, [0]);
    const windows = [];
    const Services = makeServices(windows);
    const { tableExperiment, windowListeners } = await startExperiments(Services, new Map([[104, hdr]]));
    const opening = makeOpeningWindow(doc.contentWindow, Services);
    windows.push(opening.win);
    const [listener] = windowListeners.values();
    listener.onLoadWindow(opening.win);
    opening.openFirstTab();
    Services.obs.notifyObservers({}, "mail-startup-done");
    opening.finishTabLoad();
    doc.rows[0].fillRow();
    expectPainted(doc.rows[0], "reply");
    expect(opening.pendingWaits()).toBe(0);
    tableExperiment.onShutdown(false);
  });

  it("stops waiting for a new window's 3-pane tab when the window closes or the add-on shuts down", async () => {
    const view = makeView({ headersByIndex: new Map([[0, makeHeader(105)]]), findIndexOfMsgHdr: () => -1, findIndexForMsgURI: () => -1, findKey: () => -1 });
    const Services = makeServices([]);
    const closing = makeOpeningWindow(makeTableDocument(view, [0]).contentWindow, Services);
    const open = makeOpeningWindow(makeTableDocument(view, [0]).contentWindow, Services);
    const { tableExperiment, windowListeners } = await startExperiments(Services, new Map());
    const [listener] = windowListeners.values();
    listener.onLoadWindow(closing.win);
    listener.onLoadWindow(open.win);
    expect(open.pendingWaits()).toBe(2);
    closing.close();
    expect(open.pendingWaits()).toBe(1);
    tableExperiment.onShutdown(false);
    expect(open.pendingWaits()).toBe(0);
  });

  it("paints and clears the rendered row in every open 3-pane tab without moving selection", async () => {
    const hdr = makeHeader(101);
    const currentView = makeView({
      headersByIndex: new Map([[0, hdr]]),
      findIndexOfMsgHdr: candidate => candidate === hdr ? 0 : -1,
      findIndexForMsgURI: () => -1,
      findKey: () => -1,
      selectionIndex: 0,
    });
    const backgroundView = makeView({
      headersByIndex: new Map([[0, hdr]]),
      findIndexOfMsgHdr: candidate => candidate === hdr ? 0 : -1,
      findIndexForMsgURI: () => -1,
      findKey: () => -1,
      selectionIndex: 0,
    });
    const currentDoc = makeTableDocument(currentView, [0]);
    const backgroundDoc = makeTableDocument(backgroundView, [0]);
    const outerWindow = makeOuterWindow([
      currentDoc.contentWindow,
      backgroundDoc.contentWindow,
    ]);
    const Services = makeServices([outerWindow]);
    const { hdrApi } = await startExperiments(Services, new Map([[7001, hdr]]));

    expect(currentView.NoteChange).toBeUndefined();
    expectUnpainted(currentDoc.rows[0]);
    expectUnpainted(backgroundDoc.rows[0]);
    expect(await hdrApi.setAction(7001, "reply")).toBe(true);
    expect(hdr.getStringProperty("tm-action")).toBe("reply");
    expect(hdr.getStringProperty("keywords")).toBe("");
    expectPainted(currentDoc.rows[0], "reply");
    expectPainted(backgroundDoc.rows[0], "reply");
    expect(currentView.selection.currentIndex).toBe(0);
    expect(backgroundView.selection.currentIndex).toBe(0);

    expect(await hdrApi.clearAction(7001)).toBe(true);
    expect(hdr.getStringProperty("tm-action")).toBe("");
    expect(hdr.getStringProperty("keywords")).toBe("");
    expectUnpainted(currentDoc.rows[0]);
    expectUnpainted(backgroundDoc.rows[0]);
    expect(currentView.selection.currentIndex).toBe(0);
    expect(backgroundView.selection.currentIndex).toBe(0);
  });

  it("bulk backfill repaints rendered rows in background 3-pane tabs", async () => {
    const hdr = makeHeader(102);
    const currentView = makeView({
      headersByIndex: new Map([[0, hdr]]),
      findIndexOfMsgHdr: () => 0,
      findIndexForMsgURI: () => -1,
      findKey: () => -1,
    });
    const backgroundView = makeView({
      headersByIndex: new Map([[0, hdr]]),
      findIndexOfMsgHdr: () => 0,
      findIndexForMsgURI: () => -1,
      findKey: () => -1,
    });
    const currentDoc = makeTableDocument(currentView, [0]);
    const backgroundDoc = makeTableDocument(backgroundView, [0]);
    const Services = makeServices([
      makeOuterWindow([currentDoc.contentWindow, backgroundDoc.contentWindow]),
    ]);
    const { hdrApi } = await startExperiments(Services, new Map([[7002, hdr]]));

    expectUnpainted(backgroundDoc.rows[0]);
    expect(await hdrApi.setActionsBulk([{ weMsgId: 7002, action: "archive" }])).toBe(1);
    expectPainted(currentDoc.rows[0], "archive");
    expectPainted(backgroundDoc.rows[0], "archive");
  });

  it("aggregates hidden child actions onto the visible collapsed-thread root", async () => {
    const visibleRoot = makeHeader(201);
    const target = makeHeader(202);
    const competingChild = makeHeader(203);
    const thread = {
      numChildren: 3,
      getChildHdrAt(index) {
        return [visibleRoot, target, competingChild][index] || null;
      },
    };
    const view = makeView({
      // The visible row owns the root hdr. Hidden children exist only in the
      // nsIMsgThread and map back to that root through Thunderbird's URI
      // lookup; getMsgHdrAt(rootIndex) must never return the hidden target.
      headersByIndex: new Map([[1, visibleRoot]]),
      findIndexOfMsgHdr: candidate => candidate === visibleRoot ? 1 : -1,
      findIndexForMsgURI: uri => (
        uri === "mailbox-message://202" || uri === "mailbox-message://203"
          ? 1
          : -1
      ),
      findKey: () => -1,
    });
    view.isContainer = index => index === 1;
    view.isContainerOpen = () => false;
    view.getThreadContainingIndex = index => index === 1 ? thread : null;
    const tableDoc = makeTableDocument(view, [1]);
    const Services = makeServices([makeOuterWindow([tableDoc.contentWindow])]);
    const { hdrApi } = await startExperiments(Services, new Map([
      [7003, target],
      [7004, competingChild],
    ]));
    const rootRow = view.rowsByIndex.get(1);

    expect(view.getMsgHdrAt(1)).toBe(visibleRoot);
    expect(view.getMsgHdrAt(1)).not.toBe(target);
    expectUnpainted(rootRow);
    expect(await hdrApi.setAction(7003, "delete")).toBe(true);
    expectPainted(rootRow, "delete");

    // Card-view priority is reply > none > archive > delete. The table row
    // must use the same thread aggregation semantics.
    expect(await hdrApi.setAction(7004, "archive")).toBe(true);
    expectPainted(rootRow, "archive");
    expect(await hdrApi.setAction(7003, "reply")).toBe(true);
    expectPainted(rootRow, "reply");

    expect(await hdrApi.clearAction(7003)).toBe(true);
    expectPainted(rootRow, "archive");
    expect(await hdrApi.clearAction(7004)).toBe(true);
    expectUnpainted(rootRow);
  });

  it("limits thread aggregation to closed multi-message containers", async () => {
    const visibleRoot = makeHeader(211);
    const child = makeHeader(212);
    visibleRoot.setStringProperty("tm-action", "archive");
    child.setStringProperty("tm-action", "reply");

    let isContainer = false;
    let isOpen = false;
    const threadResult = {
      numChildren: 2,
      getChildHdrAt(index) {
        return [visibleRoot, child][index] || null;
      },
    };
    const view = makeView({
      headersByIndex: new Map([[0, visibleRoot]]),
      findIndexOfMsgHdr: candidate => candidate === visibleRoot ? 0 : -1,
      findIndexForMsgURI: () => -1,
      findKey: () => -1,
    });
    view.isContainer = () => isContainer;
    view.isContainerOpen = () => isOpen;
    view.getThreadContainingIndex = () => threadResult;

    const tableDoc = makeTableDocument(view, [0]);
    const Services = makeServices([makeOuterWindow([tableDoc.contentWindow])]);
    await startExperiments(Services, new Map());
    const row = tableDoc.rows[0];

    row.fillRow();
    expectPainted(row, "archive");

    isContainer = true;
    isOpen = true;
    row.fillRow();
    expectPainted(row, "archive");

    isOpen = false;
    view.getThreadContainingIndex = undefined;
    row.fillRow();
    expectPainted(row, "archive");

    view.getThreadContainingIndex = () => ({
      numChildren: 1,
      getChildHdrAt: () => visibleRoot,
    });
    row.fillRow();
    expectPainted(row, "archive");

    view.getThreadContainingIndex = () => ({
      numChildren: 2,
      getChildHdrAt(index) {
        if (index === 0) throw new Error("unavailable child");
        return makeHeader(213);
      },
    });
    row.fillRow();
    expectPainted(row, "archive");

    const invalidChild = makeHeader(214);
    invalidChild.setStringProperty("tm-action", "unexpected");
    view.getThreadContainingIndex = () => ({
      numChildren: 2,
      getChildHdrAt: () => invalidChild,
    });
    row.fillRow();
    expectPainted(row, "archive");

    view.getThreadContainingIndex = () => {
      throw new Error("thread unavailable");
    };
    row.fillRow();
    expectPainted(row, "archive");

    view.isContainerOpen = undefined;
    view.getThreadContainingIndex = () => threadResult;
    row.fillRow();
    expectPainted(row, "reply");
  });

  it("self-heals a direct invalidation miss when the rendered row is inserted", async () => {
    const hdr = makeHeader(301);
    const view = makeView({
      headersByIndex: new Map([[0, hdr]]),
      findIndexOfMsgHdr: () => -1,
      findIndexForMsgURI: () => -1,
      findKey: () => -1,
    });
    const tableDoc = makeTableDocument(view, [0]);
    const Services = makeServices([makeOuterWindow([tableDoc.contentWindow])]);
    const { hdrApi } = await startExperiments(Services, new Map([[7004, hdr]]));
    const row = tableDoc.rows[0];

    expectUnpainted(row);
    expect(await hdrApi.setAction(7004, "none")).toBe(true);
    // Prove the fixture holds the direct-miss precondition before insertion.
    expectUnpainted(row);

    tableDoc.doc.fireInsertion(row);
    tableDoc.doc.flushAnimationFrames();
    expectPainted(row, "none");
  });

  it("heals the entire rendered pool beyond 200 rows", async () => {
    const headers = new Map(Array.from({length: 250}, (_, i) => [i, makeHeader(i + 1000)]));
    const view = makeView({headersByIndex:headers,findIndexOfMsgHdr:()=>-1,findIndexForMsgURI:()=>-1,findKey:()=>-1});
    const tableDoc = makeTableDocument(view, [...headers.keys()]);
    const Services = makeServices([makeOuterWindow([tableDoc.contentWindow])]);
    await startExperiments(Services, new Map());
    for (const hdr of headers.values()) hdr.setStringProperty("tm-action", "none");
    tableDoc.doc.fireInsertion(tableDoc.rows[249]);
    tableDoc.doc.flushAnimationFrames();
    for (const row of tableDoc.rows) expectPainted(row, "none");
  });

  it("bulk clear removes tint without restoring legacy action keywords", async () => {
    const hdr = makeHeader(900);
    hdr.setStringProperty("tm-action", "reply");
    hdr.setStringProperty("keywords", "tm_reply");
    const view = makeView({headersByIndex:new Map([[0,hdr]]),findIndexOfMsgHdr:()=>0});
    const tableDoc = makeTableDocument(view,[0]);
    const Services = makeServices([makeOuterWindow([tableDoc.contentWindow])]);
    const {hdrApi} = await startExperiments(Services,new Map([[9,hdr]]));
    expectPainted(tableDoc.rows[0],"reply");
    expect(await hdrApi.setActionsBulk([{weMsgId:9,action:""}])).toBe(1);
    expectUnpainted(tableDoc.rows[0]);
    expect(await hdrApi.setActionsBulk([{weMsgId:9,action:"invalid"}])).toBe(0);
  });

  it("cancels pending self-heal work and restores the pristine row renderer on shutdown", async () => {
    const hdr = makeHeader(401);
    const view = makeView({
      headersByIndex: new Map([[0, hdr]]),
      findIndexOfMsgHdr: () => -1,
      findIndexForMsgURI: () => -1,
      findKey: () => -1,
    });
    const tableDoc = makeTableDocument(view, [0]);
    const pristineFillRow = tableDoc.ThreadRow.prototype.fillRow;
    const Services = makeServices([makeOuterWindow([tableDoc.contentWindow])]);
    const { hdrApi, tableApi } = await startExperiments(
      Services,
      new Map([[7005, hdr]])
    );
    const row = tableDoc.rows[0];

    expect(await hdrApi.setAction(7005, "reply")).toBe(true);
    expectUnpainted(row);
    tableDoc.doc.fireInsertion(row);
    expect(tableDoc.doc.pendingAnimationFrameCount()).toBe(1);

    await tableApi.shutdown();
    expect(tableDoc.doc.pendingAnimationFrameCount()).toBe(0);
    expect(tableDoc.doc.observer.connected).toBe(false);
    expect(tableDoc.ThreadRow.prototype.fillRow).toBe(pristineFillRow);
    tableDoc.doc.flushAnimationFrames();
    expectUnpainted(row);
  });

  it("keeps a newer hot-reload wrapper functional when the stale instance shuts down", async () => {
    const hdr = makeHeader(501);
    const view = makeView({
      headersByIndex: new Map([[0, hdr]]),
      findIndexOfMsgHdr: candidate => candidate === hdr ? 0 : -1,
      findIndexForMsgURI: () => -1,
      findKey: () => -1,
    });
    const tableDoc = makeTableDocument(view, [0]);
    const pristineFillRow = tableDoc.ThreadRow.prototype.fillRow;
    const Services = makeServices([makeOuterWindow([tableDoc.contentWindow])]);
    const instanceA = await startExperiments(Services, new Map([[7006, hdr]]));
    const wrapperA = tableDoc.ThreadRow.prototype.fillRow;
    const instanceB = await startExperiments(Services, new Map([[7006, hdr]]));
    const wrapperB = tableDoc.ThreadRow.prototype.fillRow;
    const row = tableDoc.rows[0];

    expect(wrapperA).not.toBe(pristineFillRow);
    expect(wrapperB).not.toBe(wrapperA);
    expect(wrapperB).not.toBe(pristineFillRow);

    await instanceA.tableApi.shutdown();
    expect(tableDoc.ThreadRow.prototype.fillRow).toBe(wrapperB);
    expect(tableDoc.doc.observer.connected).toBe(true);
    expect(await instanceB.hdrApi.setAction(7006, "reply")).toBe(true);
    expectPainted(row, "reply");

    await instanceB.tableApi.shutdown();
    expect(tableDoc.ThreadRow.prototype.fillRow).toBe(pristineFillRow);
    expect(tableDoc.doc.observer.connected).toBe(false);
  });
});
