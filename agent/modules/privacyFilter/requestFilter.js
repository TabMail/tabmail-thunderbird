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
import { EncodedText, entryMap, plainText } from "./encoded.js";
import { PrivacyOccurrenceIndex } from "./occurrenceIndex.js";
import { PrivacyOffsetMap } from "./offsetMap.js";
import { keyedId } from "./keyedId.js";
import { idKey, makePlaceholder, placeholderKey, placeholderText, PrivacyPlaceholderPatterns } from "./placeholder.js";
import { PrivacyReadingView } from "./readingView.js";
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
    this.patterns = new PrivacyPlaceholderPatterns(config);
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
      const form = JSON.stringify(value).slice(1, -1);
      if (form !== value && !all.has(form)) all.set(form, placeholder);
    }
    return all;
  }

  /** Filters a request's texts in one call: `{ texts, written, offsets }`, the sent texts filtered in the order given,
   * the placeholders written into them (each once, in first-written order: the tokens this request carries), and per
   * text a `PrivacyOffsetMap` from the caller's text to the filtered one. A text is a string (fresh) or an `EncodedText`
   * (read back from storage with its own entries, `rewrite`). */
  filterTexts(texts, context, { scanOnly = [] } = {}) {
    // Detection reads no map, so it runs before the transaction; everything after it (the placeholders, the search and
    // the rewrite) runs in it.
    const prepared = this.prepare(texts, this.scanned(scanOnly));
    return context.transaction((map) => this.rewrite(prepared, map).filtered);
  }

  /** The detections of scan-only texts, as `prepare` reads them, random-looking values left out (`scanOnlyKept`). */
  scanned(scanOnly) {
    return this.scanOnlyKept(scanOnly.flatMap((text) => this.detector.detectInSentText(deleteFrom(plainText(text), this.config.deletion))));
  }

  /** `detections` without the random-looking values (the ID kind), for a text read but not sent: such a value needs no
   * cue, so wherever it is sent it is found again there, and read only in an unsent source it would fill the context's
   * bound with values no request carries. */
  scanOnlyKept(detections) {
    return detections.filter((detection) => detection.kind !== this.config.detection.random.kind);
  }

  /** A request's texts read for detection, with the scan-only texts' detections already read (`scanned`): the texts, the
   * sent texts (after deletion), their reading views and detections, link extents and placeholder-shaped ranges, and
   * the scan-only detections, and per text its own entries (an id key to value map) when it is encoded, else null. Reads
   * no map. */
  prepare(given, scanned) {
    const texts = given.map(plainText);
    // Each encoded text's regions, in sent units (deletion drops code points one by one, so a region's bounds are its
    // prefix's length after deletion), with their entries.
    const entries = given.map((text) => {
      if (!(text instanceof EncodedText) || text.regions.length === 0) return null;
      const sentAt = (offset) => deleteFrom(text.text.slice(0, offset), this.config.deletion).length;
      return text.regions.map((region) => ({ start: sentAt(region.start), end: sentAt(region.end), entries: entryMap(region.values) }));
    });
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
      entries,
    };
  }

  /** Both passes over prepared texts against `map`, which gains the placeholders the sent texts carry: `{ filtered,
   * replaced }`, the filtered result and per sent text the spans replaced, in order. Every original either pass finds
   * protects every sent text of the call, but one found only in a scan-only text stays in `map` only when a sent text
   * carries its placeholder, so the bound counts values requests send and a call's unsent sources cannot fill it. One
   * that stands bare in `sentBefore` (texts a request chain sent in earlier rounds) also stays, so the chain's check
   * fails the round and a retry hides the value from its first round. The filter runs this on the context's map in a
   * transaction, which checks the bound on the map kept; a cut's dry run runs it on a copy it keeps nothing of. Either
   * way the values the call's search is built from are held to the bound (`checkWorkingMap`). */
  rewrite(prepared, map, { sentBefore = [] } = {}) {
    const { siteKind } = this.config;
    // The originals and spread values this call adds, which stay only when a sent text carries their placeholder.
    const addedOriginals = [];
    const addedSpreads = [];
    const placeholder = (detection) => {
      let issued = map.byOriginal.get(detection.original);
      if (issued === undefined) {
        // The keyed id of the original as written under its kind. Another original already under that id in this scope
        // is a collision (about N^2/2^51 for N values): the call fails closed rather than give one id two values.
        const id = keyedId(map.key, detection.kind, detection.original, this.config.id);
        const holder = map.ids.get(idKey(detection.kind, id));
        if (holder !== undefined && holder !== detection.original) throw new PrivacyFilterError("idConflict");
        map.ids.set(idKey(detection.kind, id), detection.original);
        issued = makePlaceholder(detection.kind, id, detection.kind === siteKind ? detection.site : null);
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
    // An encoded text's tokens whose ids are in its own entries are carried as they stand: each id joins the call with its
    // value (another value under that id fails the call closed), and the value is searched for like any other, so a bare
    // repeat of it in any text is hidden under the current key's id. A link is not searched for: wherever it stands bare
    // it is a link again, hidden by its own rules. Every other token-shaped run stays a literal (below).
    const carried = new Map();
    // The current key's placeholder of each carried value (another key's id, a peer's or this device's before it adopted
    // the account's key, makes it differ from the token's): the token is sent, so its value stays in the context under
    // this key's id and a later bare repeat is hidden.
    const carriedCurrent = new Set();
    prepared.entries.forEach((entries, position) => {
      if (entries === null) return;
      const units = prepared.sent[position];
      for (const range of prepared.placeholders[position]) {
        const span = prepared.views[position].sentRange(range.start, range.end);
        const token = this.ownToken(units.slice(span.start, span.end), span, entries);
        if (token === null) continue;
        const key = idKey(token.placeholder.kind, token.placeholder.id);
        const holder = map.ids.get(key);
        if (holder !== undefined && holder !== token.value) throw new PrivacyFilterError("idConflict");
        map.ids.set(key, token.value);
        carried.set(`${position}:${span.start}`, token.placeholder);
        if (token.placeholder.kind !== siteKind) {
          // Searched for as a detection's value is: read through (a stored value keeps the characters it was written
          // with). A literal is never searched for.
          const spread = token.placeholder.kind === this.config.literalKind ? null
            : new PrivacyReadingView(token.value, this.config.detection.readThroughRanges).text;
          const current = placeholder(makeDetection({ kind: token.placeholder.kind, span, evidence: span, original: token.value, spread }));
          carriedCurrent.add(placeholderKey(current));
        }
      }
    });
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
      // that original. Not a value: never searched again (no spread). An encoded text's own token is carried instead.
      for (const range of prepared.placeholders[position]) {
        const span = view.sentRange(range.start, range.end);
        if (span.end <= span.start || anyMarked(taken, span)) continue;
        mark(taken, span);
        const own = carried.get(`${position}:${span.start}`);
        if (own !== undefined) {
          replacements.push({ span, placeholder: own });
          continue;
        }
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
    const kept = new Set([...seen, ...absorbed, ...carriedCurrent]);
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
      map.ids.delete(idKey(issued.kind, issued.id));
    }
    for (const spread of addedSpreads) {
      const issued = map.bySpread.get(spread);
      if (issued === undefined || kept.has(placeholderKey(issued))) continue;
      map.bySpread.delete(spread);
      if (this.searchedAgain(spread)) map.bytes -= utf8Count(spread);
    }
    return { filtered: { texts: filtered, written, offsets }, replaced };
  }

  /** `slice`, placeholder-shaped text of an encoded text at `span` (sent units), as one of its own tokens:
   * `{ placeholder, value }` when it is exactly one token, inside one of `regions` (the text's regions with their
   * entries), whose id is in that region's entries; else null (a literal). */
  ownToken(slice, span, regions) {
    const region = regions.find((r) => r.start <= span.start && span.end <= r.end);
    if (region === undefined) return null;
    const entries = region.entries;
    const tokens = [...slice.matchAll(this.patterns.token)];
    if (tokens.length !== 1 || tokens[0][0] !== slice) return null;
    const [token] = this.patterns.tokens(slice);
    if (token === undefined) return null;
    const value = entries.get(idKey(token.kind, token.id));
    // An entry with no value vouches for nothing: its token is a literal.
    if (value === undefined || value === "") return null;
    return { placeholder: makePlaceholder(token.kind, token.id, token.site), value };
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
