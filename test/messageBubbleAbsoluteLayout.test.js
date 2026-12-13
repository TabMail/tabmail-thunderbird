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

// `widthOf(el)`, when given, stands in for layout widths (jsdom reports 0 for every box).
async function render(html, { clientHeight, scrollHeight, widthOf }) {
  // jsdom computes position as '' (not 'static') for an element that declares none; real engines
  // report 'static', so the fixture states that default for the containing-block walk.
  dom = new JSDOM(`<!doctype html><html><head><style>* { position: static; }</style></head><body>${html}</body></html>`, { runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  window.console = { log() {}, error() {}, warn() {}, debug() {} };
  for (const [prop, value] of [['clientHeight', clientHeight], ['scrollHeight', scrollHeight]]) {
    Object.defineProperty(window.HTMLElement.prototype, prop, {
      configurable: true,
      get() { return this.id === WRAPPER_ID ? value : 0; },
    });
  }
  if (widthOf) {
    window.Element.prototype.getBoundingClientRect = function () {
      const width = widthOf(this);
      return { width, height: 0, top: 0, left: 0, right: width, bottom: 0, x: 0, y: 0 };
    };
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
    // Without important, the stylesheet's overflow-x:hidden !important would clip a wide page.
    expect(wrapper.style.getPropertyPriority('overflow-x')).toBe('important');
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

  // A pane narrower than the page: the width strip (wider than the wrapper -> width:auto) must not
  // see the lifted page box, or it shrinks the box (whose children are all absolute) back to ~0px.
  it('lifts after the width strip, so a page wider than the pane keeps its width', async () => {
    const widthOf = (el) => {
      if (el.id === WRAPPER_ID) return 584;
      // A lifted box takes its authored width; a capped one inside the ~1px outer box collapses.
      if (el.style.getPropertyValue('max-width') === 'none') return parseFloat(el.style.width) || 0;
      return 1;
    };
    const { doc } = await render(REPORT, { clientHeight: 16, scrollHeight: 1070, widthOf });
    const page = doc.getElementById('page');
    expect(maxWidthOf(page)).toBe('none');
    expect(page.style.getPropertyValue('width')).toBe('720px');
    expect(page.style.getPropertyValue('min-width')).toBe('');
  });

  it('finds the containing block past static elements between the boxes', async () => {
    const html = `<div class="outer" style="position:absolute;top:0;left:0">
      <span id="static-span"><center><div id="page" style="position:absolute;top:0;left:0;width:720px;height:400px;overflow:hidden">
        <div id="line" style="position:absolute;top:10px;left:0;width:720px;height:20px">Placeholder line</div>
      </div></center></span>
      <div id="rel" style="position:relative;width:300px;height:100px"><div id="inrel" style="position:absolute;top:0;left:0;width:500px">Placeholder overlay</div></div>
    </div>`;
    const { doc } = await render(html, { clientHeight: 16, scrollHeight: 416 });
    // The page box's containing block is the absolute outer box, past the static span and center.
    expect(maxWidthOf(doc.getElementById('page'))).toBe('none');
    expect(maxWidthOf(doc.getElementById('line'))).toBe('none');
    // A box in a relative container keeps the cap, even inside an absolute outer box.
    expect(maxWidthOf(doc.getElementById('inrel'))).toBe('');
  });

  it('lifts absolute tables and paragraphs, and boxes in a fixed containing block', async () => {
    const html = `<div style="position:absolute;top:0;left:0">
      <div id="page" style="position:absolute;top:0;left:0;width:720px;height:400px;overflow:hidden">
        <p id="abs-p" style="position:absolute;top:10px;left:0;width:720px;margin:0">Placeholder paragraph</p>
        <table id="abs-table" style="position:absolute;top:40px;left:0;width:720px"><tr><td>Placeholder cell</td></tr></table>
      </div>
    </div>
    <div style="position:fixed;top:0;left:0"><div id="in-fixed" style="position:absolute;top:0;left:0;width:720px">Placeholder fixed page</div></div>`;
    const { doc } = await render(html, { clientHeight: 16, scrollHeight: 416 });
    for (const id of ['page', 'abs-p', 'abs-table', 'in-fixed']) {
      expect(maxWidthOf(doc.getElementById(id))).toBe('none');
    }
  });

  it('lifts an absolute box in an absolute containing block of an email with in-flow content too', async () => {
    const html = `<p>Placeholder in-flow line.</p><div style="position:absolute;top:40px;left:0"><div id="inner" style="position:absolute;top:0;left:0;width:500px">Placeholder block</div></div>`;
    const { doc, wrapper } = await render(html, { clientHeight: 40, scrollHeight: 80 });
    // It takes its authored width, as in plain Thunderbird; the height rule stays out of it.
    expect(maxWidthOf(doc.getElementById('inner'))).toBe('none');
    expect(wrapper.getAttribute('style')).toBeNull();
  });
});
