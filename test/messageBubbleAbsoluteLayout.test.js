/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// messageBubbleAbsoluteLayout.test.js — an email laid out only in absolutely positioned blocks
// (a report generator's export) must stay readable inside the message bubble wrapper.
//
// jsdom has no layout, so the wrapper's box heights are stubbed with the values a real engine
// measures for these fixtures (Chrome, 900px pane: clientHeight 16 = padding only, scrollHeight
// 1070 for the report). Positions come from jsdom's own style cascade (inline styles and the
// injected stylesheet).

import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { JSDOM } from 'jsdom';

const ROOT = resolve(import.meta.dirname, '..');
const SCRIPTS = ['theme/modules/messageBubbleConfig.js', 'theme/modules/messageBubbleStyles.js', 'theme/modules/messageBubble.js']
  .map((f) => readFileSync(resolve(ROOT, f), 'utf8'));
const WRAPPER_ID = 'tm-message-bubble-wrapper';

// The structure of a report-generator email: an absolute wrapper with no size of its own whose only
// in-flow content is a 1x1 tracking image, holding a fixed-size absolute page box with overflow:hidden
// and absolute text blocks.
const REPORT = `
<style>div.report div {position:absolute}</style>
<div class="report" style="position:absolute;top:31px;left:31px;">
  <div id="page" class="report" style="top:0px;left:0px;width:720px;height:1023px;overflow:hidden;">
    <div id="line1" style="top:86px;left:0px;width:720px;height:63px;"><p id="line1p" style="position:relative;margin:0;white-space:nowrap">Placeholder report line</p></div>
    <div id="last" style="top:995px;left:0px;width:720px;height:28px;"><p style="margin:0">Placeholder last line</p></div>
  </div>
  <img src="https://example.com/open.gif" width="1" height="1" alt="">
</div>`;

let dom;
afterEach(() => { dom?.window.close(); dom = null; });

async function render(html, { clientHeight, scrollHeight }) {
  dom = new JSDOM(`<!doctype html><html><head></head><body>${html}</body></html>`, { runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  window.console = { log() {}, error() {}, warn() {}, debug() {} };
  for (const [prop, value] of [['clientHeight', clientHeight], ['scrollHeight', scrollHeight]]) {
    Object.defineProperty(window.HTMLElement.prototype, prop, {
      configurable: true,
      get() { return this.id === WRAPPER_ID ? value : 0; },
    });
  }
  for (const code of SCRIPTS) window.eval(code);
  // The scripts wrap the body on DOMContentLoaded while the document is still loading.
  if (window.document.readyState === 'loading') {
    await new Promise((done) => window.document.addEventListener('DOMContentLoaded', () => setTimeout(done, 0), { once: true }));
  }
  const doc = window.document;
  return { doc, wrapper: doc.getElementById(WRAPPER_ID) };
}

const maxWidthOf = (el) => el.style.getPropertyValue('max-width');

describe('message bubble: email laid out only in absolutely positioned blocks', () => {
  it('lifts the width cap of every absolute box inside an absolute containing block', async () => {
    const { doc, wrapper } = await render(REPORT, { clientHeight: 16, scrollHeight: 1070 });
    expect(wrapper).not.toBeNull();
    for (const id of ['page', 'line1', 'last']) {
      expect(maxWidthOf(doc.getElementById(id))).toBe('none');
      expect(doc.getElementById(id).style.getPropertyPriority('max-width')).toBe('important');
    }
    // The outer wrapper sits in the bubble wrapper (an in-flow container): it keeps the cap.
    expect(maxWidthOf(doc.querySelector('div.report'))).toBe('');
    // An in-flow (relative) paragraph inside a lifted block keeps the cap too.
    expect(maxWidthOf(doc.getElementById('line1p'))).toBe('');
  });

  it('gives a wrapper with no in-flow content the height of its content and a sideways scroll', async () => {
    const { wrapper } = await render(REPORT, { clientHeight: 16, scrollHeight: 1070 });
    expect(wrapper.style.getPropertyValue('min-height')).toBe('1070px');
    expect(wrapper.style.getPropertyPriority('min-height')).toBe('important');
    expect(wrapper.style.getPropertyValue('overflow-x')).toBe('auto');
  });

  it('leaves an email with in-flow content as it was', async () => {
    const html = '<p>Placeholder in-flow line.</p><div id="block" style="position:absolute;top:300px;left:0;width:200px;height:200px">Placeholder block</div>';
    const { doc, wrapper } = await render(html, { clientHeight: 40, scrollHeight: 516 });
    expect(wrapper.getAttribute('style')).toBeNull();
    expect(maxWidthOf(doc.getElementById('block'))).toBe('');
  });

  it('keeps the cap on an absolute box positioned inside a relative container', async () => {
    const html = '<div id="rel" style="position:relative;width:300px;height:200px"><div id="box" style="position:absolute;top:10px;left:0;width:500px">Placeholder overlay</div></div>';
    const { doc, wrapper } = await render(html, { clientHeight: 216, scrollHeight: 216 });
    expect(maxWidthOf(doc.getElementById('box'))).toBe('');
    expect(wrapper.getAttribute('style')).toBeNull();
  });

  it('does not hold the height of an empty wrapper that has nothing to show', async () => {
    const { wrapper } = await render('', { clientHeight: 16, scrollHeight: 16 });
    expect(wrapper.getAttribute('style')).toBeNull();
  });
});
