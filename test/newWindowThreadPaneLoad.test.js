/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// thunderbird#488: a main window's 3-pane tabs load after each experiment's window listener has
// run. A window opened after start-up has no tab yet when onLoadWindow runs (ExtensionSupport's
// load listener runs before messenger.js opens the first 3-pane tab), and a 3-pane tab restored or
// opened later loads after its TabSelect. Every experiment that sets up about:3pane must run its
// window set-up again whenever an about:3pane document of a main window loads, and stop when the
// window closes, its background context is replaced or the add-on shuts down. Thunderbird delivers a tab document's load event to a capturing listener on
// <tabmail>, the order these fixtures follow (measured in Thunderbird 162).

import { describe, expect, it } from 'vitest';
import { experiment, makeWindow } from './helpers/nativeLifecycleHarness.js';

const specs = [
  ['tmMessageListTableView', 'theme/experiments/tmMessageListTableView/tmMessageListTableView.sys.mjs'],
  ['tmMessageListCardView', 'theme/experiments/tmMessageListCardView/tmMessageListCardView.sys.mjs'],
  ['tagSort', 'theme/experiments/tagSort/tagSort.sys.mjs'],
  ['threadPaneDisplayToggle', 'theme/experiments/threadPaneDisplayToggle/threadPaneDisplayToggle.sys.mjs'],
  ['staleRowFilter', 'theme/experiments/staleRowFilter/staleRowFilter.sys.mjs'],
  ['tmPreviewGate', 'theme/experiments/tmPreviewGate/tmPreviewGate.sys.mjs'],
  ['tmMessageHeaderChip', 'theme/experiments/tmMessageHeaderChip/tmMessageHeaderChip.sys.mjs'],
];

function handlerCount(target) {
  return [...target.handlers.values()].reduce((sum, set) => sum + set.size, 0);
}

/** One about:3pane document, as a tab shows it once loaded, with what each experiment sets up. */
function threePane(name) {
  const page = makeWindow();
  const rowElement = name === 'tmMessageListCardView' ? 'thread-card' : 'thread-row';
  class Row { fillRow() {} }
  Row.ROW_HEIGHT = 46;
  page.Row = Row;
  page.originalFillRow = Row.prototype.fillRow;
  page.cw.customElements = { get: element => element === rowElement ? Row : undefined };
  if (name === 'tmMessageHeaderChip') {
    const header = { querySelector: () => null, querySelectorAll: () => [] };
    const getElementById = page.doc.getElementById;
    page.doc.getElementById = id => id === 'messageHeader' ? header : getElementById(id);
    page.doc.querySelectorAll = () => [];
  }
  return page;
}

/** What the experiment did to a loaded about:3pane: listeners on its window, document or thread
 * tree, or its row renderer patched. */
function setupReached(page) {
  return handlerCount(page.cw) + handlerCount(page.doc) + handlerCount(page.tree)
    + (page.Row.prototype.fillRow === page.originalFillRow ? 0 : 1);
}

/** A main window as a window listener first sees it: loaded, with no tab yet. `openTab(page)`
 * opens a 3-pane tab on its blank document and selects it; `loadTab(tab)` loads its about:3pane,
 * firing the load event Thunderbird delivers to <tabmail>. Load events do not bubble, so <tabmail>
 * delivers them to capturing listeners only. */
function openingWindow(name) {
  const w = threePane(name);
  const tabmail = w.tabmail;
  const capturing = new Set();
  const bubbling = new Set();
  const isCapture = options => options === true || options?.capture === true;
  tabmail.addEventListener = (type, listener, options) => {
    if (type === 'load') (isCapture(options) ? capturing : bubbling).add(listener);
  };
  tabmail.removeEventListener = (type, listener, options) => {
    if (type === 'load') (isCapture(options) ? capturing : bubbling).delete(listener);
  };
  w.fireLoad = target => { for (const listener of [...capturing]) listener({ type: 'load', target }); };
  w.watchers = () => capturing.size + bubbling.size;
  tabmail.currentAbout3Pane = null;
  tabmail.currentTabInfo = null;
  tabmail.tabInfo = [];
  w.openTab = page => {
    const blankWindow = { addEventListener() {}, removeEventListener() {}, customElements: { get: () => undefined } };
    const blank = { readyState: 'uninitialized', documentURI: 'about:blank', location: { href: 'about:blank' }, defaultView: blankWindow, getElementById: () => null, querySelector: () => null };
    blankWindow.document = blank;
    const tab = { page, mode: { name: 'mail3PaneTab' }, chromeBrowser: { contentDocument: blank, contentWindow: blankWindow } };
    tabmail.tabInfo.push(tab);
    tabmail.currentTabInfo = tab;
    tabmail.currentAbout3Pane = blankWindow;
    w.fireLoad(blank);
    return tab;
  };
  /** The tab now shows its about:3pane, before that document's own load event. */
  w.showPage = tab => {
    tab.chromeBrowser = { contentDocument: tab.page.doc, contentWindow: tab.page.cw };
    if (tabmail.currentTabInfo === tab) tabmail.currentAbout3Pane = tab.page.cw;
  };
  w.loadTab = tab => {
    w.showPage(tab);
    w.fireLoad(tab.page.doc);
  };
  return w;
}

const create = name => experiment(specs.find(spec => spec[0] === name)[1], name);

describe('a main window opened after start-up', () => {
  for (const [name] of specs) {
    it(`${name} sets up the window's first 3-pane tab once it has loaded`, async () => {
      const x = create(name);
      await x.api.init();
      const w = openingWindow(name);
      x.openWindow(w.win);
      const tab = w.openTab(w);
      expect(setupReached(w)).toBe(0);
      w.showPage(tab);
      // A load of a document that is not about:3pane (the message pane's) is not the tab's.
      w.fireLoad({ documentURI: 'about:message', readyState: 'complete' });
      expect(setupReached(w)).toBe(0);
      w.fireLoad(w.doc);
      expect(setupReached(w)).toBeGreaterThan(0);
      x.instance.onShutdown(false);
      x.api.shutdown?.();
    });

    it(`${name} sets up a 3-pane tab opened after the window's first tab`, async () => {
      const x = create(name);
      await x.api.init();
      const w = openingWindow(name);
      x.openWindow(w.win);
      w.loadTab(w.openTab(w));
      const later = threePane(name);
      const tab = w.openTab(later);
      expect(setupReached(later)).toBe(0);
      w.loadTab(tab);
      expect(setupReached(later)).toBeGreaterThan(0);
      x.instance.onShutdown(false);
      x.api.shutdown?.();
    });

    it(`${name} stops watching when the window closes or the add-on shuts down`, async () => {
      const x = create(name);
      await x.api.init();
      const closing = openingWindow(name);
      const open = openingWindow(name);
      x.openWindow(closing.win);
      x.openWindow(open.win);
      // Loads re-run the set-up, which must not add a second watcher.
      closing.loadTab(closing.openTab(closing));
      open.loadTab(open.openTab(open));
      open.loadTab(open.openTab(threePane(name)));
      expect(closing.watchers()).toBe(1);
      expect(open.watchers()).toBe(1);
      x.closeWindow(closing.win);
      expect(closing.watchers()).toBe(0);
      expect(open.watchers()).toBe(1);
      x.instance.onShutdown(false);
      x.api.shutdown?.();
      expect(open.watchers()).toBe(0);
      const after = threePane(name);
      open.loadTab(open.openTab(after));
      expect(setupReached(after)).toBe(0);
    });

    it(`${name} leaves no watcher from a replaced background context`, async () => {
      const x = create(name);
      await x.api.init();
      const w = openingWindow(name);
      x.openWindow(w.win);
      w.loadTab(w.openTab(w));
      // The background restarts: a new API context initializes while the window stays open.
      const next = x.instance.getAPI({ extension: x.context.extension })[name];
      await next.init();
      x.windowListeners.forEach(listener => listener.onLoadWindow?.(w.win));
      expect(w.watchers()).toBe(1);
      x.instance.onShutdown(false);
      next.shutdown?.();
      expect(w.watchers()).toBe(0);
      const after = threePane(name);
      w.loadTab(w.openTab(after));
      expect(setupReached(after)).toBe(0);
    });
  }
});
