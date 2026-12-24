/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * Device Sync's labelled bullets: the knowledge base's, the composition rules' and the action rules'
 * bullets, each carrying a label (writer name, counter), and per field the highest counter seen of
 * every name. The same rules run in TabMail Voice and iOS, pinned by the shared conformance vectors
 * (test/device-sync-vectors.json); each rule's ID is named where it is implemented. Pure functions:
 * storage, writer names and messages are the engine's (bulletSync.js).
 *
 * A field state is { head: string[], tail: string[], bullets: Bullet[], seen: Map<name, n> }, a bullet
 * { section, text, name, n, values? }. `values` holds the privacy entries { kind, id, value } of the ids standing in
 * the bullet's text (stored AI text is kept encoded): it travels and is stored with its bullet, never counts as a
 * difference (DS-SEND) and is the union of both sides' on a label both hold.
 */

import { readValues } from "./privacyFilter/encoded.js";

/** The fields in the order every app handles them (upgrade, connect). */
export const SYNC_FIELDS = ["kb", "composition", "action"];

/** The composition and action rules' sections: key, then the header name (DS-SECTION). The knowledge
 * base has the one section "" and no header (R1). */
export const SECTION_HEADERS = {
  kb: [],
  composition: [
    ["general", "General writing style"],
    ["language", "Language"],
    ["links", "Useful links to personal website and other resources"],
  ],
  action: [
    ["delete", "Emails to be marked as `delete`"],
    ["archive", "Emails to be marked as `archive`"],
    ["reply", "Emails to be marked as `reply`"],
    ["none", "Emails to be marked as `none`"],
  ],
};

export const HEADER_MARK = "DO NOT EDIT/DELETE THIS SECTION HEADER";
export const INSTRUCTIONS_END = "====END USER INSTRUCTIONS====";

/** Released apps' time of a text never edited, or reset (DS-LEGACY-IN, DS-LEGACY-OUT). */
export const EPOCH_ZERO = "1970-01-01T00:00:00.000Z";

/** The section keys this app shows for `field`. */
export function displayedSections(field) {
  return field === "kb" ? [""] : SECTION_HEADERS[field].map(([key]) => key);
}

// ─── Text (R2) ──────────────────────────────────────────────────────────

/** ECMAScript WhiteSpace and LineTerminator, listed (R2): what "trimmed" strips at both ends. */
const TRIMMED = new Set([
  0x09, 0x0b, 0x0c, 0x20, 0xa0, 0xfeff, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x202f, 0x205f, 0x3000,
  0x2028, 0x2029, 0x0d, 0x0a,
]);

/** `text` without R2's whitespace at either end. Every character listed is one UTF-16 unit. */
export function trim(text) {
  let start = 0;
  let end = text.length;
  while (start < end && TRIMMED.has(text.charCodeAt(start))) start += 1;
  while (end > start && TRIMMED.has(text.charCodeAt(end - 1))) end -= 1;
  return text.slice(start, end);
}

/** The lines of `text`, split on "\r\n", "\r" and "\n" (R2). */
export function lines(text) {
  return text.split(/\r\n|\r|\n/);
}

/** Whether `text` holds a line break as DS-VALIDATE means it (R2). */
export function hasLineBreak(text) {
  return text.includes("\n") || text.includes("\r");
}

/** A trimmed, non-empty line inside a section as a bullet's text: without its "- ", trimmed again; any
 * other line as it is (DS-PARSE, R3). */
function bulletText(line) {
  return line.startsWith("- ") ? trim(line.slice(2)) : line;
}

/** R23: in the sectioned fields a text holding the header mark or the END marker would be read back as
 * a header or the skeleton, so it is not a bullet: no writer makes one, and a snapshot carrying one is
 * dropped. The knowledge base has neither (R1). */
export function isMarkerText(field, text) {
  return field !== "kb" && (text.includes(HEADER_MARK) || text.includes(INSTRUCTIONS_END));
}

/** The section key whose header `line` is (R3): it holds the header's name and the marker; the first
 * in order when several match. */
export function headerOf(field, line) {
  if (!line.includes(HEADER_MARK)) return undefined;
  return SECTION_HEADERS[field].find(([, name]) => line.includes(name))?.[0];
}

// ─── Parse and render ───────────────────────────────────────────────────

/** DS-PARSE, DS-SKELETON: the shared reader. Lines before the first section header, and from the END
 * marker on, are the skeleton, kept verbatim; in a section an empty line is skipped and every other
 * line is a bullet. The knowledge base has no skeleton (R1). Returns { head, tail, bullets }. */
export function parse(field, text) {
  const parsed = { head: [], tail: [], bullets: [] };
  let section = field === "kb" ? "" : null;
  let ended = false;
  for (const line of lines(text)) {
    if (field !== "kb") {
      if (ended || line.includes(INSTRUCTIONS_END)) {
        ended = true;
        parsed.tail.push(line);
        continue;
      }
      const header = headerOf(field, line);
      if (header !== undefined) {
        section = header;
        continue;
      }
      if (section === null) {
        parsed.head.push(line);
        continue;
      }
    }
    const content = trim(line);
    if (content !== "") parsed.bullets.push({ section: section ?? "", text: bulletText(content) });
  }
  return parsed;
}

/** DS-RENDER: the field's text, from its skeleton and its live bullets in local order, each section
 * under its header. Bullets in a section this app doesn't know are kept but not shown. */
export function render(field, state) {
  const of = (section) => state.bullets.filter((bullet) => bullet.section === section).map((bullet) => `- ${bullet.text}`);
  if (field === "kb") return of("").join("\n");
  const rendered = [...state.head];
  for (const [key, name] of SECTION_HEADERS[field]) rendered.push(`# ${name} (${HEADER_MARK})`, ...of(key), "");
  rendered.push(...state.tail);
  return rendered.join("\n");
}

// ─── Labels ─────────────────────────────────────────────────────────────

export function sameLabel(a, b) {
  return a.name === b.name && a.n === b.n;
}

/** DS-DEDUP's order: the name as a byte string, then the counter. Names are ASCII (DS-VALIDATE), so
 * UTF-16 order is byte order. */
export function compareLabels(a, b) {
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  return a.n - b.n;
}

export function labelKey(bullet) {
  return `${bullet.name}\u0000${bullet.n}`;
}

function textKey(bullet) {
  return `${bullet.section}\u0000${bullet.text}`;
}

// ─── Entries ────────────────────────────────────────────────────────────

/** The ids standing in `text`, as `KIND\u0000id` keys (ids read in any case). */
function idsIn(text) {
  return new Set([...text.matchAll(/\[([A-Z]+)_([0-9A-Za-z]{10})[\] ]/g)].map(([, kind, id]) => `${kind}\u0000${id.toLowerCase()}`));
}

/** The entries of `lists` (each a `values` array, or undefined) for ids standing in `text`, each id once, the first
 * list's entry first; undefined when there is none. */
export function valuesFor(text, ...lists) {
  const standing = idsIn(text);
  const kept = new Map();
  for (const list of lists) {
    for (const entry of list ?? []) {
      const key = `${entry.kind}\u0000${entry.id.toLowerCase()}`;
      if (standing.has(key) && !kept.has(key)) kept.set(key, entry);
    }
  }
  return kept.size === 0 ? undefined : [...kept.values()];
}

/** The entries of `bullets` as a message part or the stored state carries them, beside the bullet tuples (a released
 * app refuses a tuple of another length): `[[name, n, values]]` for each bullet that has any, or undefined. */
export function labelValues(bullets) {
  const list = bullets.filter((bullet) => bullet.values !== undefined).map((bullet) => [bullet.name, bullet.n, bullet.values]);
  return list.length === 0 ? undefined : list;
}

/** `bullets` each with the entries `raw` (a `labelValues` field) gives its label, kept to the ids standing in its text.
 * A malformed field or row reads as none and never refuses its bullets. */
export function withLabelValues(bullets, raw) {
  if (!Array.isArray(raw)) return bullets;
  const byLabel = new Map();
  for (const row of raw) {
    if (!Array.isArray(row) || row.length !== 3 || typeof row[0] !== "string" || typeof row[1] !== "number") continue;
    byLabel.set(labelKey({ name: row[0], n: row[1] }), readValues(row[2]));
  }
  return bullets.map((bullet) => {
    const values = byLabel.get(labelKey(bullet));
    return values === undefined ? bullet : withValues(bullet, valuesFor(bullet.text, bullet.values, values));
  });
}

/** Every entry of `bullets`, each id once: what a reader of the field's whole text decodes it with. */
export function fieldValues(bullets) {
  const kept = new Map();
  for (const bullet of bullets) for (const entry of bullet.values ?? []) kept.set(`${entry.kind}\u0000${entry.id.toLowerCase()}`, entry);
  return [...kept.values()];
}

/** Whether an id stands in `bullet`'s text without its entry, so the bullet can't be read as its value here: it came from
 * another device to an app version that kept no entries. `patterns` are the filter's own (PrivacyPlaceholderPatterns). */
export function lacksEntry(bullet, patterns) {
  return patterns.tokens(bullet.text).some(({ kind, id }) => !(bullet.values ?? []).some((entry) => entry.kind === kind && entry.id.toLowerCase() === id));
}

function withValues(bullet, values) {
  const { values: _old, ...rest } = bullet;
  return values === undefined ? rest : { ...rest, values };
}

function sameValues(a, b) {
  const key = (list) => JSON.stringify((list ?? []).map((entry) => [entry.kind, entry.id.toLowerCase(), entry.value]).sort());
  return key(a) === key(b);
}

export function isLive(state, item) {
  return state.bullets.some((bullet) => bullet.section === item.section && bullet.text === item.text);
}

const WRITER_NAME = /^[0-9a-f]{16}$/;
const DEFAULT_NAME = /^default:[a-z0-9-]+$/;

/** DS-LABEL, R4: a writer name (16 lowercase hex) or a default's (`default:<id>`). */
export function isName(value) {
  return typeof value === "string" && (WRITER_NAME.test(value) || DEFAULT_NAME.test(value));
}

/** DS-DEDUP: one label for each (section, text), the smallest, where the first of them stood. */
export function dedup(bullets) {
  const kept = new Map();
  const result = [];
  for (const bullet of bullets) {
    const key = textKey(bullet);
    const at = kept.get(key);
    if (at === undefined) {
      kept.set(key, result.length);
      result.push(bullet);
    } else {
      // The same text holds the same ids: the kept label keeps both labels' entries.
      const values = valuesFor(bullet.text, result[at].values, bullet.values);
      result[at] = withValues(compareLabels(bullet, result[at]) < 0 ? bullet : result[at], values);
    }
  }
  return result;
}

// ─── Defaults (DS-DEFAULT) ──────────────────────────────────────────────
// The catalog is { version, defaults: [{ id, field, section, text }] }, the shared
// agent/modules/device-sync-default-catalog.json, byte-identical in the three apps.

export function defaultName(entry) {
  return `default:${entry.id}`;
}

/** DS-DEFAULT, DS-RESET: `field` as a new install or a reset holds it: every catalog default under its
 * own label, each seen. */
export function defaultState(field, skeleton, catalog) {
  const entries = catalog.defaults.filter((entry) => entry.field === field);
  return {
    head: [...skeleton.head],
    tail: [...skeleton.tail],
    bullets: entries.map((entry) => ({ section: entry.section, text: entry.text, name: defaultName(entry), n: 1 })),
    seen: new Map(entries.map((entry) => [defaultName(entry), 1])),
  };
}

function catalogMatch(field, item, catalog) {
  return catalog.defaults.find((entry) => entry.field === field && entry.section === item.section && entry.text === item.text);
}

// ─── Local operations ───────────────────────────────────────────────────
// `labels.next()` hands out { name, n } under this process's writer name (DS-NAME, DS-ORDER, R7):
// one name for every field, counted in commit order.

function cloneState(state) {
  return { head: [...state.head], tail: [...state.tail], bullets: [...state.bullets], seen: new Map(state.seen) };
}

function withLabel(state, item, labels) {
  const { name, n } = labels.next();
  state.bullets.push(withValues({ section: item.section, text: item.text, name, n }, valuesFor(item.text, item.values)));
  // DS-ORDER: seen in the same commit.
  state.seen.set(name, Math.max(state.seen.get(name) ?? 0, n));
}

/** DS-ADD: `items` added, each not already live, under fresh labels. An item already live adds its entries to the
 * live bullet's, under its label. */
export function add(state, items, labels) {
  const next = cloneState(state);
  for (const item of items) {
    const at = next.bullets.findIndex((bullet) => bullet.section === item.section && bullet.text === item.text);
    if (at === -1) withLabel(next, item, labels);
    else if (item.values !== undefined) next.bullets[at] = withValues(next.bullets[at], valuesFor(item.text, next.bullets[at].values, item.values));
  }
  return next;
}

/** DS-CAPTURE commit, and with it DS-DELETE and DS-EDIT (a deleted or reworded bullet is a captured
 * text `result` lacks; a reworded or moved one's new text is added under a new label): of the `captured` labels, those whose (section, text) `result` lacks are deleted
 * when still live; a captured text `result` keeps its label; every other text of `result` is
 * added (DS-ADD). A bullet that arrived since the capture is never deleted. */
export function commitCapture(state, captured, result, labels) {
  const kept = new Set(result.map(textKey));
  const capturedTexts = new Set(captured.map(textKey));
  const deleted = new Set(captured.filter((bullet) => !kept.has(textKey(bullet))).map(labelKey));
  const next = { ...cloneState(state), bullets: state.bullets.filter((bullet) => !deleted.has(labelKey(bullet))) };
  // A kept text keeps its label and gains the result's entries for it, if still live: one deleted since stays deleted.
  return add(next, result.filter((item) => !capturedTexts.has(textKey(item)) || (item.values !== undefined && isLive(next, item))), labels);
}

/** DS-UPGRADE steps 1-4: `text` parsed; a catalog default under its label, every other bullet under a
 * fresh one, in order; seen from those labels only; then DS-DEDUP. The device's own skeleton is kept. */
export function upgrade(field, text, labels, catalog) {
  const parsed = parse(field, text);
  const state = { head: parsed.head, tail: parsed.tail, bullets: [], seen: new Map() };
  for (const item of parsed.bullets) {
    if (isMarkerText(field, item.text)) continue;
    const entry = catalogMatch(field, item, catalog);
    if (entry === undefined) {
      withLabel(state, item, labels);
      continue;
    }
    const name = defaultName(entry);
    if (!state.bullets.some((bullet) => bullet.name === name)) state.bullets.push({ ...item, name, n: 1 });
    state.seen.set(name, 1);
  }
  return { ...state, bullets: dedup(state.bullets) };
}

/** DS-LEGACY-IN: a released device's `text` imported, additions only: each (section, text) not live
 * here added, a catalog default under its own label unless it was seen (deleted here), any other
 * under a fresh one. Nothing is deleted. */
export function importLegacy(field, state, text, labels, catalog) {
  const next = cloneState(state);
  for (const item of parse(field, text).bullets) {
    if (isLive(next, item) || isMarkerText(field, item.text)) continue;
    const entry = catalogMatch(field, item, catalog);
    if (entry === undefined) {
      withLabel(next, item, labels);
      continue;
    }
    const name = defaultName(entry);
    // DS-MERGE-1 for the default's label.
    if ((next.seen.get(name) ?? 0) >= 1) continue;
    next.bullets.push({ ...item, name, n: 1 });
    next.seen.set(name, 1);
  }
  return { ...next, bullets: dedup(next.bullets) };
}

// ─── Merge (DS-MERGE-1..5) ─────────────────────────────────────────────────────────

/** DS-MERGE-1..5: an incoming complete snapshot { bullets, seen } merged into `local`. Returns
 * { kind: "merged", state, differed } or, for DS-MERGE-3 (one label with another text or section here,
 * or twice in the message), { kind: "conflict", label: { name, n } }. */
export function merge(local, incoming) {
  const localByLabel = new Map(local.bullets.map((bullet) => [labelKey(bullet), bullet]));
  const incomingByLabel = new Map();
  for (const bullet of incoming.bullets) {
    const key = labelKey(bullet);
    const other = incomingByLabel.get(key) ?? localByLabel.get(key);
    if (other !== undefined && (other.section !== bullet.section || other.text !== bullet.text)) return { kind: "conflict", label: { name: bullet.name, n: bullet.n } };
    if (!incomingByLabel.has(key)) incomingByLabel.set(key, bullet);
  }
  const before = local.seen;
  // DS-MERGE-2 and -3: a local label the message lacks is dropped when the sender has seen it. A label both hold (same
  // text) keeps the union of both sides' entries.
  const bullets = local.bullets
    .filter((bullet) => incomingByLabel.has(labelKey(bullet)) || (incoming.seen.get(bullet.name) ?? 0) < bullet.n)
    .map((bullet) => {
      const other = incomingByLabel.get(labelKey(bullet));
      return other === undefined ? bullet : withValues(bullet, valuesFor(bullet.text, bullet.values, other.values));
    });
  // DS-MERGE-1: an incoming label new here is rejected when the map BEFORE this merge has seen it.
  for (const [key, bullet] of incomingByLabel) {
    if (!localByLabel.has(key) && (before.get(bullet.name) ?? 0) < bullet.n) bullets.push(withValues(bullet, valuesFor(bullet.text, bullet.values)));
  }
  // DS-MERGE-4.
  const seen = new Map(before);
  for (const [name, n] of incoming.seen) if ((seen.get(name) ?? 0) < n) seen.set(name, n);
  // DS-SEND's difference: the incoming labels against this device's before the merge.
  const differed = incomingByLabel.size !== localByLabel.size || [...incomingByLabel.keys()].some((key) => !localByLabel.has(key));
  // DS-MERGE-5.
  return { kind: "merged", state: { head: local.head, tail: local.tail, bullets: dedup(bullets), seen }, differed };
}

/** Whether two states hold the same bullets in the same order, the same seen map and skeleton. */
export function sameState(a, b) {
  return (
    a.bullets.length === b.bullets.length &&
    a.bullets.every((bullet, index) => {
      const other = b.bullets[index];
      return bullet.section === other.section && bullet.text === other.text && sameLabel(bullet, other) && sameValues(bullet.values, other.values);
    }) &&
    a.seen.size === b.seen.size &&
    [...a.seen].every(([name, n]) => b.seen.get(name) === n) &&
    a.head.length === b.head.length &&
    a.head.every((line, index) => line === b.head[index]) &&
    a.tail.length === b.tail.length &&
    a.tail.every((line, index) => line === b.tail[index])
  );
}
