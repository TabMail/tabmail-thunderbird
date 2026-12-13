/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// thunderbird#488: a main window opened after start-up reaches each experiment's window listener
// before its first 3-pane tab's about:3pane has loaded (Thunderbird opens the tab during the
// window's load; the tab loads after it). Every experiment that sets up about:3pane must set up
// that window once the tab's document has loaded, and stop waiting when the window closes or the
// add-on shuts down.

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

function listeners() {
  const handlers = new Map();
  return {
    handlers,
    addEventListener(name, callback) {
      if (!handlers.has(name)) handlers.set(name, new Set());
      handlers.get(name).add(callback);
    },
    removeEventListener(name, callback) { handlers.get(name)?.delete(callback); },
    dispatch(name, event) { for (const callback of [...(handlers.get(name) || [])]) callback(event); },
  };
}

/** A main window whose first 3-pane tab still shows its initial blank document. */
function openingWindow(name) {
  const w = makeWindow();
  const rowElement = name === 'tmMessageListCardView' ? 'thread-card' : 'thread-row';
  class Row { fillRow() {} }
  Row.ROW_HEIGHT = 46;
  w.Row = Row;
  w.originalFillRow = Row.prototype.fillRow;
  w.cw.customElements = { get: element => element === rowElement ? Row : undefined };
  if (name === 'tmMessageHeaderChip') {
    const header = { querySelector: () => null, querySelectorAll: () => [] };
    const getElementById = w.doc.getElementById;
    w.doc.getElementById = id => id === 'messageHeader' ? header : getElementById(id);
    w.doc.querySelectorAll = () => [];
  }

  const blankWindow = { ...listeners(), customElements: { get: () => undefined } };
  const blank = { ...listeners(), readyState: 'complete', location: { href: 'about:blank' }, defaultView: blankWindow, getElementById: () => null, querySelector: () => null };
  blankWindow.document = blank;
  const browser = { ...listeners(), contentDocument: blank, contentWindow: blankWindow };
  const tabmail = w.win.document.getElementById('tabmail');
  tabmail.currentAbout3Pane = null;
  tabmail.currentTabInfo = { mode: { name: 'mail3PaneTab' }, chromeBrowser: browser };
  tabmail.tabInfo = [tabmail.currentTabInfo];
  w.browser = browser;
  w.blank = blank;
  w.nestedLoad = () => browser.dispatch('load', { target: { readyState: 'complete' } });
  w.finishTabLoad = () => {
    browser.contentDocument = w.doc;
    browser.contentWindow = w.cw;
    tabmail.currentAbout3Pane = w.cw;
    browser.dispatch('load', { target: w.doc });
  };
  return w;
}

/** What the experiment did to the loaded about:3pane: listeners on its window, document or
 * thread tree, or its row renderer patched. */
function setupReached(w) {
  return handlerCount(w.cw) + handlerCount(w.doc) + handlerCount(w.tree)
    + (w.Row.prototype.fillRow === w.originalFillRow ? 0 : 1);
}

const create = name => experiment(specs.find(spec => spec[0] === name)[1], name);

describe('a main window opened after start-up', () => {
  for (const [name] of specs) {
    it(`${name} sets up the window once its 3-pane tab has loaded`, async () => {
      const x = create(name);
      await x.api.init();
      const w = openingWindow(name);
      x.openWindow(w.win);
      expect(setupReached(w)).toBe(0);
      w.nestedLoad();
      expect(setupReached(w)).toBe(0);
      w.finishTabLoad();
      expect(setupReached(w)).toBeGreaterThan(0);
      expect(handlerCount(w.browser)).toBe(0);
      x.instance.onShutdown(false);
      x.api.shutdown?.();
    });

    it(`${name} stops waiting when the window closes or the add-on shuts down`, async () => {
      const x = create(name);
      await x.api.init();
      const closing = openingWindow(name);
      const open = openingWindow(name);
      x.openWindow(closing.win);
      x.openWindow(open.win);
      x.closeWindow(closing.win);
      expect(handlerCount(closing.browser)).toBe(0);
      expect(handlerCount(open.browser)).toBe(1);
      x.instance.onShutdown(false);
      x.api.shutdown?.();
      expect(handlerCount(open.browser)).toBe(0);
      open.finishTabLoad();
      expect(setupReached(open)).toBe(0);
    });
  }
});
