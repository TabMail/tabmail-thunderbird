/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A stored chat turn's display snapshot (`_rendered`) is rendered from its stored text, which holds each hidden value
// as its keyed id, so the snapshot holds ids too, but for the numbers its item links open (`withItemNumbers`). It is shown decoded from the turn's own entries: each text node, and
// each address a link kept as an id (`data-tm-href`, markdown.js), whose scheme is checked after decoding. A value
// decoded into a text node cannot change the markup. In a link's words and address a value is read as the open chat
// reads them (`markdownLinkText`), in code there as beside links. What the snapshot froze from the mail store (an
// [Email](N) link's text and tooltip) is not AI text and is kept as it is.

import { exactAddresses, markdownLinkText } from "../../agent/modules/markdownLinks.js";
import { storedIdPattern } from "../../agent/modules/privacyLoop.js";
import { decodedText } from "../../agent/modules/storedText.js";
import { log } from "../../agent/modules/utils.js";
import { getIdMap } from "./idTranslator.js";
import { renderMarkdown, sanitizeUrl } from "./markdown.js";

/** A stored answer's text for its snapshot and its `_refs`: where an email's or a template's link has an id as its target
 * that stands for a number this chat's map holds now, the number. Every other id stays, and the stored text itself is not
 * changed. A contact or an event is linked by two numbers (`[Event](1:2)`), which stay as stored. */
export async function withItemNumbers({ text, values }) {
  if (values.length === 0) return text;
  const given = getIdMap();
  const { source, flags } = await storedIdPattern();
  const targets = [...text.matchAll(new RegExp(`(?<=\\[(?:Email|Template)\\]\\()${source}(?=\\))`, flags))];
  let out = text;
  for (const { 0: id, index } of targets.reverse()) {
    const value = await decodedText(id, values);
    if (/^[1-9][0-9]*$/.test(value) && given.has(Number(value))) out = out.slice(0, index) + value + out.slice(index + id.length);
  }
  return out;
}

/** A stored turn's snapshot: its text rendered, ids in place. */
export function storedSnapshot(storedText) {
  return renderMarkdown(storedText);
}

/** `html` as shown: decoded from `values` in a detached template (nothing in it runs). A turn with no entries, and a
 * snapshot that cannot be decoded (the config unreadable), are shown as stored: an id shows as the id. */
export async function shownSnapshot(html, values) {
  if (!Array.isArray(values) || values.length === 0) return html;
  try {
    // An address reads as the email has it.
    const exact = values.map((entry) => ({ ...entry, value: exactAddresses(entry.value, { inMarkdownLinks: false }) }));
    const inLink = values.map((entry) => {
      const points = Array.from(entry.value);
      return { ...entry, value: markdownLinkText(points, { start: 0, end: points.length }) };
    });
    const template = document.createElement("template");
    template.innerHTML = html;
    const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    await Promise.all(nodes.map(async (node) => {
      const inWords = node.parentElement?.closest("a") && !node.parentElement.closest("code");
      node.nodeValue = await decodedText(node.nodeValue, inWords ? inLink : exact);
    }));
    for (const link of template.content.querySelectorAll("a[data-tm-href]")) {
      const kept = link.getAttribute("data-tm-href");
      link.removeAttribute("data-tm-href");
      const address = await decodedText(kept, inLink);
      // Only a decoded address is a link; an id with no entry stays an inert "#".
      if (address !== kept) link.setAttribute("href", sanitizeUrl(address));
    }
    return template.innerHTML;
  } catch (e) {
    log(`[StoredSnapshot] Snapshot shown as stored: ${e}`, "warn");
    return html;
  }
}

/** The snapshots of `turns` as shown, by turn: only turns with a snapshot and entries. */
export async function shownSnapshots(turns) {
  const shown = new Map();
  await Promise.all(turns.map(async (turn) => {
    if (turn._rendered && Array.isArray(turn.values) && turn.values.length > 0) shown.set(turn, await shownSnapshot(turn._rendered, turn.values));
  }));
  return shown;
}
