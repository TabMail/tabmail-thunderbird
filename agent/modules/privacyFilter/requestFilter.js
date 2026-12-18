/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// requestFilter.js - filters one request as a whole.
// Follows iOS Shared/AI/PrivacyFilter/PrivacyRequestFilter.swift (its PrivacyOccurrenceIndex is occurrenceIndex.js, its
// PrivacyOffsetMap offsetMap.js). The pieces a seam assembles are parts.js, the cuts cuts.js, the excerpts excerpts.js.
// Texts are read by UTF-16 unit; ranges are `{ start, end }`. Every call is synchronous: a context transaction runs with
// no other code between its read and its write.

import { PrivacyFilterError } from "./config.js";
import { makeDetection } from "./detection.js";
import { PrivacyDetector } from "./detector.js";
import { hiddenList } from "./hiddenValue.js";
import { PrivacyOccurrenceIndex } from "./occurrenceIndex.js";
import { PrivacyOffsetMap } from "./offsetMap.js";
import { makePlaceholder, placeholderKey, placeholderText } from "./placeholder.js";
import { PrivacyReadingView } from "./readingView.js";
import { drawTag } from "./tagDrawer.js";
import { deleteFrom } from "./textDeletion.js";
import { parseURL, percentDecodedLeniently } from "./urlParts.js";

const LESS_THAN = 0x3c, GREATER_THAN = 0x3e;
const encoder = new TextEncoder();
const utf8Count = (text) => encoder.encode(text).length;
const isEmpty = (range) => range.end <= range.start;
const length = (range) => range.end - range.start;
const sameRange = (left, right) => left.start === right.start && left.end === right.end;
const mark = (flags, range) => {
  for (let i = range.start; i < range.end; i++) flags[i] = 1;
};
const anyMarked = (flags, range) => {
  for (let i = range.start; i < range.end; i++) if (flags[i]) return true;
  return false;
};

/** Filters one request as a whole, in two passes over all of its texts. The first pass detects in every text and every
 * scan-only text (a source the request does not send) and gives each original a placeholder in the context. The second
 * pass writes each sent text with its detections replaced and every whole occurrence of every value the context holds
 * replaced too, so a value cued in one text stays hidden where another text repeats it bare. A known value inside a link
 * hides the whole link, never the value alone, which would break the link. Any failure throws and returns no text:
 * nothing partial exists to send. */
export class PrivacyRequestFilter {
  /** Throws `PrivacyFilterError` where the detector cannot be built from `config`. */
  constructor(config) {
    this.config = config;
    this.detector = new PrivacyDetector(config);
    /** Issues a tag not in the given set (the scope's tags); tests pass their own `draw` to a call instead. */
    this.defaultDraw = (used) => drawTag(config.tag, used);
  }

  /** Whether a value the context holds is searched for again in every text. A link is not: wherever it appears it is a
   * link again, hidden by its own rules, and its length would make the search the largest structure in the call. The
   * context's byte bound counts exactly these values, the ones the search is built from. */
  searchedAgain(value) {
    return this.detector.links.prefixLength(value, 0) === null;
  }

  /** The held values the occurrence search is built from, with the placeholder each one takes. */
  searchedValues(map) {
    return new Map([...map.bySpread].filter(([value]) => this.searchedAgain(value)));
  }

  /** `searched` with each value's JSON string form beside it, under the same placeholder, where the two differ: a text may
   * carry a restored answer's JSON as written (a compose edit's history resends it), where a value holding `"`, `\` or a
   * control character is escaped. The bound counts the values, not these forms. `JSON.stringify` escapes a string as
   * iOS `JSONSerialization` does with slashes unescaped. */
  static withJSONForms(searched) {
    const all = new Map(searched);
    for (const [value, placeholder] of searched) {
      const form = PrivacyRequestFilter.jsonForm(value);
      if (form !== null && !all.has(form)) all.set(form, placeholder);
    }
    return all;
  }

  /** `value` as a JSON string writes it, without its quotes, slashes as written; null when that is `value` itself. */
  static jsonForm(value) {
    const form = JSON.stringify(value).slice(1, -1);
    return form === value ? null : form;
  }

  /** Filters a request's texts in one call: `{ texts, written, offsets }`, the sent texts filtered in the order given,
   * the placeholders written into them (each once, in first-written order: the tokens this request carries), and per
   * text a `PrivacyOffsetMap` from the caller's text to the filtered one. `draw` issues a tag not in the given set. */
  filterTexts(texts, context, { scanOnly = [], seeded = [], draw = this.defaultDraw } = {}) {
    // Detection reads no map, so it runs before the transaction; everything after it (the placeholders, the search and
    // the rewrite) runs in it. `seeded` are the values stored beside a text the request sends (`seeding`).
    const prepared = this.seeding(this.prepare(texts, this.scanned(scanOnly)), seeded, []);
    return context.transaction((map) => this.rewrite(prepared, map, { draw }).filtered);
  }

  /** The detections of scan-only texts, as `prepare` reads them. */
  scanned(scanOnly) {
    return scanOnly.flatMap((text) => this.detector.detectInSentText(deleteFrom(text, this.config.deletion)));
  }

  /** A request's texts read for detection, with the scan-only texts' detections already read (`scanned`): the texts, the
   * sent texts (after deletion), their reading views and detections, link extents and placeholder-shaped ranges, and
   * the scan-only detections. Reads no map. */
  prepare(texts, scanned) {
    const sent = texts.map((text) => deleteFrom(text, this.config.deletion));
    const views = sent.map((text) => new PrivacyReadingView(text, this.config.detection.readThroughRanges));
    const detected = views.map((view, i) => this.detector.detect(view, sent[i]));
    return {
      texts,
      sent,
      views,
      detections: detected.map((d) => d.detections),
      extents: detected.map((d) => d.linkExtents),
      placeholders: detected.map((d) => d.placeholders),
      scanned,
    };
  }

  /** `prepared` with the values a request seeds (`hiddenValue.js`, stored beside a text the request sends) added as
   * originals it collected, so the second pass hides each wherever it stands whole, as it hides a value cued in another
   * text. A value the search reads again joins the scan-only detections; a link, which the search never reads, is placed
   * as a detection at each whole occurrence in a sent text, as a detected link is. A seed never fails a request: an entry
   * is dropped, and the request sent as without it, when its kind is not one of the config's kinds or is the literal
   * kind, its value is empty, holds a line break, is shorter than its kind's configured minimum, or is a value its kind
   * never hides (a year as a code), when it stands whole in no sent text, or when it already stands bare in `sentBefore`
   * (what the chain sent in earlier rounds, read as the frozen-prefix check reads it: hiding it now would only fail the
   * round). */
  seeding(prepared, values, sentBefore) {
    if (values.length === 0 || prepared.sent.length === 0) return prepared;
    let collected = [];
    let placed = [];
    for (const entry of hiddenList(values)) {
      if (!this.acceptsSeed(entry)) continue;
      const detection = this.seedDetection(entry);
      if (detection === null) continue;
      if (this.searchedAgain(detection.spread ?? "")) collected.push(detection);
      else placed.push(detection);
    }
    collected = this.standingWhole(collected, prepared.views);
    placed = placed.filter((link) => prepared.sent.some((sent) => wholeOccurrences(link.original, sent).length > 0));
    if (sentBefore.length > 0) {
      collected = this.notBare(collected, sentBefore);
      const before = sentBefore.map((text) => deleteFrom(text, this.config.deletion));
      placed = placed.filter((link) => before.every((text) => wholeOccurrences(link.original, text).length === 0));
    }
    if (collected.length === 0 && placed.length === 0) return prepared;

    const detections = prepared.detections.map((list, position) => {
      if (placed.length === 0) return list;
      const sent = prepared.sent[position];
      const added = [...list];
      for (const link of placed) {
        for (const span of wholeOccurrences(link.original, sent)) {
          added.push(makeDetection({
            kind: link.kind, span, evidence: span, original: sent.slice(span.start, span.end), site: link.site, spread: link.spread,
          }));
        }
      }
      return added.sort((left, right) => left.span.start - right.span.start);
    });
    return { ...prepared, detections, scanned: [...prepared.scanned, ...collected] };
  }

  /** Whether an entry passes the checks that read the entry alone. */
  acceptsSeed(entry) {
    const { kinds, literalKind, detection } = this.config;
    const value = entry.value;
    if (!kinds.includes(entry.kind) || entry.kind === literalKind || value.length === 0) return false;
    for (let i = 0; i < value.length; i++) if (detection.lineBreaks.includes(value[i])) return false;
    const minimum = this.seedMinimum(entry.kind);
    if (minimum !== null && value.length < minimum) return false;
    if (entry.kind === detection.code.kind && this.detector.codes.holdsYear({ start: 0, end: value.length }, value)) return false;
    return true;
  }

  /** The shortest value of `kind` its detectors hide, where every detector of that kind has a minimum length: a code
   * (digits or letters and digits), a recovery code, a password after a label, a card. A shorter seed would hide
   * ordinary words and numbers. Null when no detector of the kind has one. */
  seedMinimum(kind) {
    const { code, recovery, password, card } = this.config.detection;
    const minimums = [
      [code.kind, Math.min(code.digitsMinimum, code.mixedMinimum)],
      [recovery.kind, recovery.minimum],
      [password.kind, password.minimumLength],
      [card.kind, card.digitsMinimum],
    ].filter(([candidate]) => candidate === kind).map(([, minimum]) => minimum);
    return minimums.length === 0 ? null : Math.min(...minimums);
  }

  /** A seed as an original the first pass collects: its value read as detection reads it, and for a link its link as
   * read and, for the link kind, the site derived from it as a kept link's is. Null when the value reads as nothing. */
  seedDetection(entry) {
    const value = entry.value;
    const whole = { start: 0, end: value.length };
    if (!this.searchedAgain(value)) {
      const url = this.detector.links.decoded(value, whole, true).units;
      const { schemes, mailtoScheme } = this.config.detection.link;
      const parts = parseURL(url, schemes, mailtoScheme);
      const site = entry.kind === this.config.siteKind && parts !== null ? this.detector.links.siteOf(parts) : null;
      return makeDetection({ kind: entry.kind, span: whole, evidence: whole, original: value, site, spread: url });
    }
    const read = new PrivacyReadingView(value, this.config.detection.readThroughRanges).text;
    if (read.length === 0) return null;
    return makeDetection({ kind: entry.kind, span: whole, evidence: whole, original: value, site: null, spread: read });
  }

  /** The seeds whose value as read stands whole in a sent text, as the second pass searches for it (its JSON string form
   * included). */
  standingWhole(seeds, views) {
    if (seeds.length === 0) return [];
    const { index, owners } = seedIndex(seeds);
    const found = new Set();
    for (const view of views) {
      for (const occurrence of index.wholeOccurrences(view.text)) found.add(owners[occurrence.value]);
    }
    return seeds.filter((_, i) => found.has(i));
  }

  /** The seeds that stand bare nowhere in `sentBefore`, each earlier text read as the frozen-prefix check reads it. The
   * search reports the longest value at each start, so a seed inside a longer bare one is found only once that one is
   * dropped: the search runs again until it drops nothing, and every seed kept stands bare nowhere. */
  notBare(seeds, sentBefore) {
    let kept = seeds;
    while (kept.length > 0) {
      const { index, owners } = seedIndex(kept);
      const bare = new Set();
      for (const found of this.knownValuesFound(sentBefore, index).flat()) {
        if (found.link !== undefined) {
          for (const value of this.valuesHeld(found.link, index)) bare.add(owners[value]);
        } else {
          bare.add(owners[found.value]);
        }
      }
      if (bare.size === 0) break;
      kept = kept.filter((_, i) => !bare.has(i));
    }
    return kept;
  }

  /** Both passes over prepared texts against `map`, which gains the placeholders the sent texts carry: `{ filtered,
   * replaced }`, the filtered result and per sent text the spans replaced, in order. Every original either pass finds
   * protects every sent text of the call, but one found only in a scan-only text stays in `map` only when a sent text
   * carries its placeholder, so the bound counts values requests send and a call's unsent sources cannot fill it. One
   * that stands bare in `sentBefore` (texts a request chain sent in earlier rounds) also stays, so the chain's check
   * fails the round and a retry hides the value from its first round. The filter runs this on the context's map in a
   * transaction, which checks the bound on the map kept; a cut's dry run runs it on a copy it keeps nothing of. Either
   * way the values the call's search is built from are held to the bound (`checkWorkingMap`). */
  rewrite(prepared, map, { sentBefore = [], draw = this.defaultDraw } = {}) {
    const { siteKind } = this.config;
    // The originals and spread values this call adds, which stay only when a sent text carries their placeholder.
    const addedOriginals = [];
    const addedSpreads = [];
    const placeholder = (detection) => {
      let issued = map.byOriginal.get(detection.original);
      if (issued === undefined) {
        const tag = draw(map.tags);
        map.tags.add(tag);
        issued = makePlaceholder(detection.kind, tag, detection.kind === siteKind ? detection.site : null);
        map.byOriginal.set(detection.original, issued);
        addedOriginals.push(detection.original);
      }
      const spread = detection.spread;
      if (spread !== null && spread !== "" && !map.bySpread.has(spread)) {
        map.bySpread.set(spread, issued);
        addedSpreads.push(spread);
        if (this.searchedAgain(spread)) map.bytes += utf8Count(spread);
      }
      return issued;
    };

    // First pass: every text, the scan-only ones included, gives its originals to the call. The values the search is
    // built from are held to the bound before it is built, so the search's size has a limit even when the call's texts
    // do not; the transaction checks the bound on every entry of the map the call keeps, once its unsent originals are
    // dropped (a link the second pass hides adds an entry).
    for (const detection of [...prepared.detections.flat(), ...prepared.scanned]) placeholder(detection);
    const searchedNow = this.searchedValues(map);
    this.checkWorkingMap(searchedNow.size, map.bytes);
    const searched = PrivacyRequestFilter.withJSONForms(searchedNow);
    const values = [...searched.keys()];
    const holders = [...searched.values()];
    const index = new PrivacyOccurrenceIndex(values);

    const written = [];
    const seen = new Set();
    // Placeholders of spans a merge hid under another span's placeholder: their values were in a sent text, hidden.
    const absorbed = new Set();
    const filtered = [];
    const offsets = [];
    const replaced = [];
    prepared.sent.forEach((units, position) => {
      const view = prepared.views[position];
      // Sent units a replacement already takes, so each overlap test costs its own span only.
      const taken = new Uint8Array(units.length);
      let replacements = [];
      for (const detection of prepared.detections[position]) {
        mark(taken, detection.span);
        replacements.push({ span: detection.span, placeholder: placeholder(detection) });
      }

      // Second pass: kept links holding a known value, then whole occurrences of known values.
      const found = this.knownValues(view, units, prepared.extents[position], prepared.placeholders[position], index, taken);
      for (const known of found) {
        if (known.link) {
          replacements.push({ span: known.link.span, placeholder: placeholder(known.link) });
          // The values the link holds are in this sent text, hidden inside it, so they are carried.
          for (const value of this.valuesHeld(known.link, index)) absorbed.add(placeholderKey(holders[value]));
        } else {
          replacements.push({ span: known.span, placeholder: holders[known.value] });
        }
      }

      // A placeholder-shaped literal no span took travels as a placeholder of its own, whose original is the literal as
      // written, so no source text reaches the model as a token. One inside a detected original or a hidden link stays in
      // that original. Not a value: never searched again (no spread).
      for (const range of prepared.placeholders[position]) {
        const span = view.sentRange(range.start, range.end);
        if (span.end <= span.start || anyMarked(taken, span)) continue;
        mark(taken, span);
        replacements.push({ span, placeholder: placeholder(makeDetection({
          kind: this.config.literalKind, span, evidence: span, original: units.slice(span.start, span.end),
        })) });
      }

      // Spans that overlap (a known value running into a detection or a hidden link) are hidden as one: their union
      // takes the placeholder of a span that covers it, or else one of its own, of the widest span's kind, so no part of
      // either value is left bare beside the other's placeholder. Ties keep the order found (the sort is stable), so on
      // one span a detection or link keeps its placeholder over a known value's.
      replacements.sort((left, right) => left.span.start - right.span.start);
      const merged = [];
      let group = [];
      let groupEnd = 0;
      const closeGroup = () => {
        if (group.length === 0) return;
        const members = group;
        group = [];
        if (members.length > 1) for (const member of members) absorbed.add(placeholderKey(member.placeholder));
        const union = { start: members[0].span.start, end: groupEnd };
        const covering = members.find((member) => sameRange(member.span, union));
        if (covering) {
          merged.push(covering);
          return;
        }
        let widest = members[0];
        for (const member of members) if (length(member.span) > length(widest.span)) widest = member;
        const kind = widest.placeholder.kind;
        merged.push({
          span: union,
          placeholder: placeholder(makeDetection({
            kind, span: union, evidence: union, original: units.slice(union.start, union.end),
            site: kind === siteKind ? widest.placeholder.site : null, spread: null,
          })),
        });
      };
      for (const replacement of replacements) {
        if (group.length > 0 && replacement.span.start >= groupEnd) closeGroup();
        groupEnd = group.length === 0 ? replacement.span.end : Math.max(groupEnd, replacement.span.end);
        group.push(replacement);
      }
      closeGroup();
      replacements = merged;

      let out = "";
      let cursor = 0;
      for (const replacement of replacements) {
        out += units.slice(cursor, replacement.span.start) + placeholderText(replacement.placeholder);
        cursor = replacement.span.end;
        const key = placeholderKey(replacement.placeholder);
        if (!seen.has(key)) {
          seen.add(key);
          written.push(replacement.placeholder);
        }
      }
      out += units.slice(cursor);
      filtered.push(out);
      offsets.push(new PrivacyOffsetMap(prepared.texts[position], this.config.deletion,
        replacements.map((r) => ({ span: r.span, length: placeholderText(r.placeholder).length }))));
      replaced.push(replacements.map((r) => r.span));
    });

    // An original or spread value this call added whose placeholder no sent text carries, written or hidden inside a
    // merged span, leaves the map, unless an earlier round of the chain sent it bare.
    const kept = new Set([...seen, ...absorbed]);
    const unsent = new Set();
    for (const original of addedOriginals) {
      const issued = map.byOriginal.get(original);
      if (issued !== undefined && !kept.has(placeholderKey(issued))) unsent.add(placeholderKey(issued));
    }
    for (const spread of addedSpreads) {
      const issued = map.bySpread.get(spread);
      if (issued !== undefined && !kept.has(placeholderKey(issued))) unsent.add(placeholderKey(issued));
    }
    // The earlier texts are read with the call's own search, as the frozen-prefix check reads them, so the two cannot
    // disagree; a value kept that the call did not add is never trimmed. Links are not searched for, so with no searched
    // value left unsent there is nothing to find.
    if (sentBefore.length > 0 && holders.some((holder) => unsent.has(placeholderKey(holder)))) {
      for (const known of this.knownValuesFound(sentBefore, index).flat()) {
        // A kept link holding one of these values keeps the ones its readings hold.
        if (known.link) {
          for (const value of this.valuesHeld(known.link, index)) kept.add(placeholderKey(holders[value]));
        } else {
          kept.add(placeholderKey(holders[known.value]));
        }
      }
    }
    for (const original of addedOriginals) {
      const issued = map.byOriginal.get(original);
      if (issued === undefined || kept.has(placeholderKey(issued))) continue;
      map.byOriginal.delete(original);
      map.tags.delete(issued.tag);
    }
    for (const spread of addedSpreads) {
      const issued = map.bySpread.get(spread);
      if (issued === undefined || kept.has(placeholderKey(issued))) continue;
      map.bySpread.delete(spread);
      if (this.searchedAgain(spread)) map.bytes -= utf8Count(spread);
    }
    return { filtered: { texts: filtered, written, offsets }, replaced };
  }

  /** The second pass over one sent text: every kept link holding a known value (`{ link }`, a detection of the whole
   * link), in sent units no earlier span took, then every whole occurrence of a known value outside placeholder-shaped
   * text (`{ span, value }`, `value` its position in the search's values), including one that runs into a span already
   * taken (the filter hides the two as one). `taken` holds the units detection already replaced and gains each span
   * found. The filter and the frozen-prefix check both read a text through this one step. */
  knownValues(view, units, extents, placeholders, index, taken) {
    const found = [];
    const viewUnits = view.text;
    // A link detection kept that holds a known value is hidden whole, with that value as its private part. Extents that
    // read as links go first, so a destination that does not (`<https://...` left unclosed) is hidden whole only when no
    // link inside it was.
    const candidates = [];
    for (const extent of extents) {
      if (isEmpty(extent)) continue;
      // A Markdown destination written `<url>`: the link is inside the angle brackets, as detection reads it, and an
      // empty one holds no link.
      let inner = extent;
      if (length(inner) >= 2 && viewUnits.charCodeAt(inner.start) === LESS_THAN && viewUnits.charCodeAt(inner.end - 1) === GREATER_THAN) {
        inner = { start: inner.start + 1, end: inner.end - 1 };
      }
      if (isEmpty(inner)) continue;
      candidates.push(this.linkCandidate(view, inner));
    }
    const ordered = [...candidates.filter((c) => c.parts !== null), ...candidates.filter((c) => c.parts === null)];
    for (const candidate of ordered) {
      const span = view.sentRange(candidate.extent.start, candidate.extent.end);
      if (anyMarked(taken, span)) continue;
      const link = this.linkHoldingKnownValue(candidate, view, span, units, index);
      if (link === null) continue;
      mark(taken, span);
      found.push({ link });
    }

    // Every whole occurrence of a known value outside placeholder-shaped text. A link holding one is already taken whole
    // above, so an occurrence left inside a link's extent is beside a hidden link that overlaps it; one that overlaps a
    // taken span is kept, and the filter hides it together with that span.
    const blocked = new Uint8Array(viewUnits.length);
    for (const range of placeholders) mark(blocked, range);
    for (const occurrence of index.wholeOccurrences(viewUnits)) {
      if (anyMarked(blocked, occurrence.range)) continue;
      const span = view.sentRange(occurrence.range.start, occurrence.range.end);
      mark(taken, span);
      found.push({ span, value: occurrence.value });
    }
    return found;
  }

  /** Whether any of `texts`, each a text this filter produced earlier, holds a value the context now holds: a whole
   * occurrence outside placeholder-shaped text, or a kept link holding one. Filtering such a text again would replace
   * it. Reads a snapshot of the context and never changes it. A later round of a request chain runs this over every
   * text the chain sent before, because a value found since may stand bare in one. */
  holdsKnownValue(texts, context) {
    const searched = PrivacyRequestFilter.withJSONForms(this.searchedValues(context.snapshot));
    const index = new PrivacyOccurrenceIndex([...searched.keys()]);
    return this.knownValuesFound(texts, index).some((found) => found.length > 0);
  }

  /** Per text this filter produced earlier, the known values `index` is built from that stand in it bare. */
  knownValuesFound(texts, index) {
    return texts.map((text) => {
      const sent = deleteFrom(text, this.config.deletion);
      const view = new PrivacyReadingView(sent, this.config.detection.readThroughRanges);
      const detected = this.detector.detect(view, sent);
      // Nothing is taken: detection may now find spans that were not there when the text was written (a placeholder is
      // itself a code cue), and a known value inside one was sent bare, so it is flagged too.
      const taken = new Uint8Array(sent.length);
      return this.knownValues(view, sent, detected.linkExtents, detected.placeholders, index, taken);
    });
  }

  /** A link's readings a known value is searched in: as written, as read (the writer's escapes undone), and the whole
   * link percent-decoded: every component's decoded text sits in it between the same separators, and a value across
   * components or in the port is read too. Lenient, so a link that detection did not judge (or one with a malformed
   * escape) is still read. */
  static readings(written, url) {
    const readings = [written];
    if (url !== written) readings.push(url);
    const decoded = percentDecodedLeniently(url);
    if (decoded !== url) readings.push(decoded);
    return readings;
  }

  /** The positions, in the search's values, of the known values a link the second pass hid holds in its readings. */
  valuesHeld(link, index) {
    return PrivacyRequestFilter.readings(link.original, link.spread ?? link.original)
      .flatMap((reading) => index.wholeOccurrences(reading).map((occurrence) => occurrence.value));
  }

  /** Throws `contextBound` when the values a call's occurrence search is built from (the context's searched values plus
   * every one the call read, sent or not: `searched` of them, `bytes` UTF-8 bytes) are past the bound, so the bound
   * limits that search whatever the texts hold. Links are not counted here: they are not searched, and the transaction
   * counts the ones the call keeps. The bound itself is the limit, not a multiple of it: the search's cost follows its
   * searched bytes, so a larger search would miss the hostile-input time budget and the app's memory budget (iOS
   * measured it). Only hostile, password-flooded text comes near the bound. */
  checkWorkingMap(searched, bytes) {
    const bound = this.config.context;
    if (searched > bound.maximumEntries || bytes > bound.maximumBytes) throw new PrivacyFilterError("contextBound");
  }

  /** A kept link's extent with the link read the way detection reads one (the writer's escapes undone) and parsed:
   * `{ extent, url, parts }`, `parts` null when it does not parse. */
  linkCandidate(view, extent) {
    const url = this.detector.links.decoded(view.text, extent, true).units;
    const { schemes, mailtoScheme } = this.config.detection.link;
    return { extent, url, parts: parseURL(url, schemes, mailtoScheme) };
  }

  /** A kept link as a detection of the whole link when it holds a whole occurrence of a known value: in the link as
   * written, as read (escapes undone), or as read and percent-decoded (a percent-encoded copy); else null. A reading equal
   * to the one before it is not searched again, so each unit of the link is searched at most three times. */
  linkHoldingKnownValue(candidate, view, span, units, index) {
    const written = view.text.slice(candidate.extent.start, candidate.extent.end);
    const readings = PrivacyRequestFilter.readings(written, candidate.url);
    if (!readings.some((reading) => index.wholeOccurrences(reading).length > 0)) return null;
    // No site when the host as written, the mailto address, or the site derived from them holds a known value.
    const parts = candidate.parts;
    let site = parts !== null ? this.detector.links.siteOf(parts) : null;
    const hosts = [parts?.host?.decoded, parts?.mailtoAddress?.decoded, site].filter((host) => host !== null && host !== undefined);
    if (hosts.some((host) => index.wholeOccurrences(host).length > 0)) site = null;
    return makeDetection({
      kind: this.config.siteKind, span, evidence: span, original: units.slice(span.start, span.end), site, spread: candidate.url,
    });
  }
}

/** An occurrence search over the seeds' values as read and their JSON string forms, and for each searched value the seed
 * it belongs to. */
function seedIndex(seeds) {
  const values = [];
  const owners = [];
  seeds.forEach((seed, number) => {
    const value = seed.spread ?? "";
    const form = PrivacyRequestFilter.jsonForm(value);
    for (const searched of form === null ? [value] : [value, form]) {
      values.push(searched);
      owners.push(number);
    }
  });
  return { index: new PrivacyOccurrenceIndex(values), owners };
}

/** The ranges of each whole occurrence of `value` in `text`, as the occurrence search finds them. */
export function wholeOccurrences(value, text) {
  return new PrivacyOccurrenceIndex([value]).wholeOccurrences(text).map((occurrence) => occurrence.range);
}
