/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// thunderbird#488: a main window opened after start-up reaches each experiment's window listener
// before it has any tab: ExtensionSupport's load listener runs before messenger.js opens the first
// 3-pane tab, which then loads about:3pane and announces it with "mail-startup-done" (subject: the
// window). Every experiment that sets up about:3pane must set up that window once its first tab has
// loaded, and stop waiting when the window closes or the add-on shuts down.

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

/** A main window as a window listener first sees it: loaded, with no tab yet. `openFirstTab()`
 * opens the 3-pane tab on its initial blank document; `finishTabLoad()` loads about:3pane and sends
 * Thunderbird's "mail-startup-done" for this window. */
function openingWindow(name, x) {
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

  const tabmail = w.win.document.getElementById('tabmail');
  tabmail.currentAbout3Pane = null;
  tabmail.currentTabInfo = null;
  tabmail.tabInfo = [];
  let tab = null;
  w.openFirstTab = () => {
    const blankWindow = { addEventListener() {}, removeEventListener() {}, customElements: { get: () => undefined } };
    const blank = { readyState: 'uninitialized', location: { href: 'about:blank' }, defaultView: blankWindow, getElementById: () => null, querySelector: () => null };
    blankWindow.document = blank;
    tab = { mode: { name: 'mail3PaneTab' }, chromeBrowser: { contentDocument: blank, contentWindow: blankWindow } };
    tabmail.tabInfo = [tab];
    tabmail.currentTabInfo = tab;
  };
  w.finishTabLoad = () => {
    tab.chromeBrowser = { contentDocument: w.doc, contentWindow: w.cw };
    tabmail.currentAbout3Pane = w.cw;
    x.Services.obs.notifyObservers(w.win, 'mail-startup-done');
  };
  return w;
}

const pendingWaits = x => x.observers.get('mail-startup-done')?.size ?? 0;

/** What the experiment did to the loaded about:3pane: listeners on its window, document or
 * thread tree, or its row renderer patched. */
function setupReached(w) {
  return handlerCount(w.cw) + handlerCount(w.doc) + handlerCount(w.tree)
    + (w.Row.prototype.fillRow === w.originalFillRow ? 0 : 1);
}

const create = name => experiment(specs.find(spec => spec[0] === name)[1], name);

describe('a main window opened after start-up', () => {
  for (const [name] of specs) {
    it(`${name} sets up the window once its first 3-pane tab has loaded`, async () => {
      const x = create(name);
      await x.api.init();
      const w = openingWindow(name, x);
      x.openWindow(w.win);
      w.openFirstTab();
      expect(setupReached(w)).toBe(0);
      // Another window's first tab loading is not this window's.
      x.Services.obs.notifyObservers({}, 'mail-startup-done');
      expect(setupReached(w)).toBe(0);
      w.finishTabLoad();
      expect(setupReached(w)).toBeGreaterThan(0);
      expect(pendingWaits(x)).toBe(0);
      x.instance.onShutdown(false);
      x.api.shutdown?.();
    });

    it(`${name} does not wait for a window whose first 3-pane tab has already loaded`, async () => {
      const x = create(name);
      await x.api.init();
      const w = openingWindow(name, x);
      w.openFirstTab();
      w.finishTabLoad();
      x.openWindow(w.win);
      expect(setupReached(w)).toBeGreaterThan(0);
      expect(pendingWaits(x)).toBe(0);
      x.instance.onShutdown(false);
      x.api.shutdown?.();
    });

    it(`${name} stops waiting when the window closes or the add-on shuts down`, async () => {
      const x = create(name);
      await x.api.init();
      const closing = openingWindow(name, x);
      const open = openingWindow(name, x);
      x.openWindow(closing.win);
      x.openWindow(open.win);
      expect(pendingWaits(x)).toBe(2);
      x.closeWindow(closing.win);
      expect(pendingWaits(x)).toBe(1);
      x.instance.onShutdown(false);
      x.api.shutdown?.();
      expect(pendingWaits(x)).toBe(0);
      open.openFirstTab();
      open.finishTabLoad();
      expect(setupReached(open)).toBe(0);
    });
  }
});
