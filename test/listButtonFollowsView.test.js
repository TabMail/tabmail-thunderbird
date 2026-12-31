/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The list header's view button shows the current view (sign) and names the other one (tooltip). The view is also
// changed elsewhere, on the welcome page for one, by setting mail.threadpane.listview. Every mail tab's button must
// follow, also that of a tab behind another one, and nothing may be left watching the setting after a shutdown.

import { describe, expect, it } from 'vitest';
import { experiment, makeWindow } from './helpers/nativeLifecycleHarness.js';

const FILE = 'theme/experiments/threadPaneDisplayToggle/threadPaneDisplayToggle.sys.mjs';
const VIEW = 'mail.threadpane.listview';
const ORDER = 'mailnews.default_sort_order';
const CARDS = { sign: 'view-relaxed.svg', title: 'Toggle message list to compact (Table) view' };
const TABLE = { sign: 'view-compact.svg', title: 'Toggle message list to relaxed (Cards) view' };

function button(id) {
  const style = new Map();
  const attributes = new Map();
  const listeners = new Set();
  return {
    id,
    style: { setProperty: (name, value) => style.set(name, value) },
    getAttribute: name => attributes.get(name) ?? null,
    setAttribute: (name, value) => attributes.set(name, value),
    removeAttribute: name => attributes.delete(name),
    addEventListener: (_type, listener) => listeners.add(listener),
    removeEventListener: (_type, listener) => listeners.delete(listener),
    remove() {},
    click: () => { for (const listener of listeners) listener({}); },
    shown: () => ({ sign: style.get('mask-image')?.match(/([\w-]+\.svg)/)?.[1], title: attributes.get('title') }),
  };
}

/** A main window whose mail tab holds the view button and, beside it, the sort arrow the add-on puts there. */
function mailTab() {
  const w = makeWindow();
  const view = button('threadPaneDisplayButton');
  let arrow = null;
  view.insertAdjacentElement = (_where, element) => { arrow = element; };
  w.doc.createElement = () => button('');
  const find = w.doc.getElementById;
  w.doc.getElementById = id => id === view.id ? view : id === 'tmThreadPaneSortDirectionButton' ? arrow : find(id);
  return { ...w, button: view, arrow: () => arrow };
}

/** Puts a tab into a main window and, unless it stays behind, in front, as Thunderbird tells the add-on. */
function addTab(w, contentWindow, { select = true } = {}) {
  const tab = { chromeBrowser: { contentWindow, contentDocument: contentWindow.document } };
  w.tabmail.tabInfo.push(tab);
  if (select) selectTab(w, tab);
  return tab;
}

function selectTab(w, tab) {
  w.tabmail.currentTabInfo = tab;
  w.tabmail.currentAbout3Pane = tab.chromeBrowser.contentWindow;
  w.tabContainer.dispatch('TabSelect', {});
}

/** The experiment with settings that tell their observers about a change, as Thunderbird's do. */
function start(windows, settings = {}) {
  const x = experiment(FILE, 'threadPaneDisplayToggle', { windows });
  const values = new Map(Object.entries(settings));
  const observers = [];
  x.Services.prefs = {
    getIntPref: (name, fallback) => values.get(name) ?? fallback,
    setIntPref(name, value) {
      if (values.get(name) === value) return;
      values.set(name, value);
      for (const o of [...observers]) if (o.name === name) o.observer.observe(null, 'nsPref:changed', name);
    },
    addObserver: (name, observer) => observers.push({ name, observer }),
    removeObserver(name, observer) {
      const at = observers.findIndex(o => o.name === name && o.observer === observer);
      if (at >= 0) observers.splice(at, 1);
    },
  };
  x.api.init();
  return { ...x, set: (name, value) => x.Services.prefs.setIntPref(name, value), watched: () => observers.map(o => o.name).sort() };
}

describe('the view button in the list header', () => {
  it('follows the view when it is changed elsewhere, in both directions', () => {
    const tab = mailTab();
    const x = start([tab.win], { [VIEW]: 0 });
    expect(tab.button.shown()).toEqual(CARDS);
    x.set(VIEW, 1);
    expect(tab.button.shown()).toEqual(TABLE);
    x.set(VIEW, 0);
    expect(tab.button.shown()).toEqual(CARDS);
  });

  it('follows it in every window and in a mail tab behind another tab', () => {
    const behind = mailTab();
    const other = mailTab();
    const x = start([behind.win, other.win], { [VIEW]: 0 });
    // A tab with a page of its own is in front now: it has no message list and no such button.
    const page = makeWindow();
    behind.tabmail.currentAbout3Pane = null;
    behind.tabmail.currentTabInfo = { chromeBrowser: { contentWindow: page.cw } };
    x.set(VIEW, 1);
    expect(behind.button.shown()).toEqual(TABLE);
    expect(other.button.shown()).toEqual(TABLE);
  });

  it('follows it in each mail tab of one window, past other tabs and one that was closed', () => {
    const first = mailTab();
    const x = start([first.win], { [VIEW]: 0 });
    // What a closed PDF tab leaves behind: every use of its window throws.
    const pdf = Proxy.revocable(makeWindow().cw, {});
    addTab(first, pdf.proxy);
    first.tabmail.tabInfo.pop();
    pdf.revoke();
    // Open tabs without this button, before the second mail tab: one with a page of its own, one with a message.
    first.tabmail.tabInfo.push({});
    addTab(first, makeWindow().cw);
    const second = mailTab();
    addTab(first, second.cw);
    expect(second.button.shown()).toEqual(CARDS);
    x.set(VIEW, 1);
    expect(first.button.shown()).toEqual(TABLE);
    expect(second.button.shown()).toEqual(TABLE);
  });

  it('leaves the button of a mail tab that was never in front alone until it is', () => {
    const first = mailTab();
    const x = start([first.win], { [VIEW]: 0 });
    const waiting = mailTab();
    const tab = addTab(first, waiting.cw, { select: false });
    x.set(VIEW, 1);
    expect(first.button.shown()).toEqual(TABLE);
    expect(waiting.button.shown()).toEqual({ sign: undefined, title: undefined });
    selectTab(first, tab);
    expect(waiting.button.shown()).toEqual(TABLE);
  });

  it('still switches the view with a click after a change elsewhere', () => {
    const tab = mailTab();
    const x = start([tab.win], { [VIEW]: 0 });
    x.set(VIEW, 1);
    tab.button.click();
    expect(x.Services.prefs.getIntPref(VIEW)).toBe(0);
    expect(tab.button.shown()).toEqual(CARDS);
  });

  it('leaves the sort arrow to its own setting', () => {
    const tab = mailTab();
    const x = start([tab.win], { [VIEW]: 0, [ORDER]: 2 });
    const before = tab.arrow().shown();
    expect(before.sign).toBe('sort-newest-top.svg');
    x.set(VIEW, 1);
    expect(tab.arrow().shown()).toEqual(before);
    x.set(ORDER, 1);
    expect(tab.arrow().shown().sign).toBe('sort-newest-bottom.svg');
    expect(tab.button.shown()).toEqual(TABLE);
  });

  it('follows it again after the add-on was switched off and on', () => {
    const tab = mailTab();
    const x = start([tab.win], { [VIEW]: 0 });
    x.instance.onShutdown(false);
    x.instance.getAPI(x.context).threadPaneDisplayToggle.init();
    expect(x.watched()).toEqual([VIEW, ORDER].sort());
    x.set(VIEW, 1);
    expect(tab.button.shown()).toEqual(TABLE);
  });

  it.each([null, ORDER, VIEW])('watches no setting after a shutdown (removal that fails: %s)', failing => {
    const tab = mailTab();
    const x = start([tab.win], { [VIEW]: 0 });
    expect(x.watched()).toEqual([VIEW, ORDER].sort());
    const remove = x.Services.prefs.removeObserver;
    x.Services.prefs.removeObserver = (name, observer) => {
      if (name === failing) throw new Error('not removed');
      remove(name, observer);
    };
    x.instance.onShutdown(false);
    expect(x.watched()).toEqual(failing ? [failing] : []);
  });
});
