/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// excerpts.js - an excerpt cut and marked where the detectors do not run, aligned with the source it came from.
// Follows iOS Shared/AI/PrivacyFilter/PrivacyRequestFilter+Excerpts.swift. Each function takes the request filter
// (`PrivacyRequestFilter`) first.
//
// The marks a producer adds to an excerpt it cuts (SQLite's `snippet()`): `{ open, close, ellipsis }`, a mark before and
// after each matched term and an ellipsis where it cut, each one character. The producer is asked for match marks the
// filter's deletion removes (U+0001 and U+0002), so the excerpt after deletion is its source's text with an ellipsis at a
// cut edge, and a mark is never mistaken for source text nor sent. The ellipsis is one UTF-16 unit.

import { characterBoundaries, firstIndex, protectedRangesOf } from "./cuts.js";
import { deleteFrom } from "./textDeletion.js";

/** `excerpt`, cut by its producer from one of `sources` and marked with `marks`, protected as if the source had been
 * sent, as `{ text, scanOnly }` (`scanOnly` then holds the sources too), or null to withhold it whole. Found in the
 * source, its start moves forward and its end back out of every range `safeCut` keeps whole (a value and its cue, a span
 * the filter would replace, a Markdown link). Every place the excerpt is found, in every source, counts when it agrees
 * with the producer's ellipses: an excerpt with no leading ellipsis starts its source, one with no trailing ellipsis ends
 * it. The text is source text with the producer's ellipses. `scanOnly` holds every other text of the request (the other
 * excerpts' sources, the texts sent with it), so a value labelled there and cut here is protected. Null when its match
 * marks are not ones the deletion removes, its ellipsis is not one UTF-16 unit or is one the deletion removes, it holds
 * no text, is found nowhere, or nothing of it lies outside the protected ranges. The context is read, never changed.
 *
 * A seam never calls this: `filterParts` aligns an excerpt piece and filters it in one context transaction. This is the
 * step that call composes, tested on its own by the shared vectors. */
export function alignedExcerpt(filter, excerpt, sources, marks, scanOnly, context) {
  const prepared = filter.prepare(sources, filter.scanned(scanOnly));
  const protectedRanges = new ProtectedRanges(protectedRangesOf(filter, prepared, context.snapshot));
  const text = aligned(filter, excerpt, prepared.sent.map((_, i) => i), prepared, protectedRanges, marks);
  return text === null ? null : { text, scanOnly: [...scanOnly, ...sources] };
}

/** Each prepared text's protected ranges sorted by start, with their starts and the running farthest end, so the ranges
 * about any place are found by binary search. */
export class ProtectedRanges {
  constructor(unsorted) {
    this.ranges = unsorted.map((ranges) => [...ranges].sort((left, right) => left.start - right.start));
    this.starts = this.ranges.map((ranges) => ranges.map((range) => range.start));
    this.reach = this.ranges.map((ranges) => {
      const reach = [];
      for (const range of ranges) reach.push(Math.max(reach.length > 0 ? reach[reach.length - 1] : -Infinity, range.end));
      return reach;
    });
  }
}

const isOneScalar = (text) => typeof text === "string" && Array.from(text).length === 1;

/** `excerpt` aligned with the prepared texts at `sources` (indices into `prepared`), whose protected ranges are
 * `protectedRanges` (a `ProtectedRanges`): source text with the producer's ellipses, or null to withhold it, as
 * `alignedExcerpt` says. */
export function aligned(filter, excerpt, sources, prepared, protectedRanges, marks) {
  const deletion = filter.config.deletion;
  // Each mark is one character (iOS types it as one scalar); anything else is withheld.
  if (![marks.open, marks.close, marks.ellipsis].every(isOneScalar)) return null;
  const deleted = [marks.open, marks.close].every((mark) => deleteFrom(mark, deletion) === "");
  const ellipsisKept = deleteFrom(marks.ellipsis, deletion) !== "";
  if (!deleted || !ellipsisKept || marks.ellipsis.length !== 1) return null;
  const ellipsis = marks.ellipsis.charCodeAt(0);
  let core = deleteFrom(excerpt, deletion);
  const leading = core.length > 0 && core.charCodeAt(0) === ellipsis;
  if (leading) core = core.slice(1);
  const trailing = core.length > 0 && core.charCodeAt(core.length - 1) === ellipsis;
  if (trailing) core = core.slice(0, -1);
  if (core.length === 0) return null;

  // Every place the excerpt is found that agrees with its ellipses: its source and where it starts there.
  const places = [];
  for (const source of sources) {
    const units = prepared.sent[source];
    for (const start of occurrences(core, units)) {
      if ((leading || start === 0) && (trailing || start + core.length === units.length)) places.push({ source, start });
    }
  }
  if (places.length === 0) return null;

  // The protected ranges of every place, in the excerpt's coordinates.
  const outside = new Map();
  const add = (start, end) => outside.set(`${start},${end}`, { start, end });
  for (const { source, start } of places) {
    const ranges = protectedRanges.ranges[source];
    const end = start + core.length;
    const first = firstIndex(start, protectedRanges.starts[source]);
    // Ranges that begin before the excerpt and reach into it cover its start up to the farthest end.
    if (first > 0 && protectedRanges.reach[source][first - 1] > start) add(-1, protectedRanges.reach[source][first - 1] - start);
    for (let i = first; i < ranges.length; i++) {
      const range = ranges[i];
      if (range.start >= end) break;
      if (range.end > range.start) add(range.start - start, range.end - start);
    }
  }

  const kept = inward(core, [...outside.values()]);
  if (kept === null) return null;
  // An edge with no ellipsis is its source's edge, inside no range, so only an edge that had one moves.
  return (leading ? marks.ellipsis : "") + core.slice(kept.start, kept.end) + (trailing ? marks.ellipsis : "");
}

/** The start of every occurrence of `pattern` (not empty) in `text`, overlapping ones included (Knuth-Morris-Pratt),
 * compared by UTF-16 unit. */
function occurrences(pattern, text) {
  const failure = new Int32Array(pattern.length);
  let matched = 0;
  for (let index = 1; index < pattern.length; index++) {
    while (matched > 0 && pattern.charCodeAt(index) !== pattern.charCodeAt(matched)) matched = failure[matched - 1];
    if (pattern.charCodeAt(index) === pattern.charCodeAt(matched)) matched += 1;
    failure[index] = matched;
  }
  const starts = [];
  matched = 0;
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index);
    while (matched > 0 && unit !== pattern.charCodeAt(matched)) matched = failure[matched - 1];
    if (unit === pattern.charCodeAt(matched)) matched += 1;
    if (matched === pattern.length) {
      starts.push(index + 1 - matched);
      matched = failure[matched - 1];
    }
  }
  return starts;
}

/** The part of `text` left when its start moves forward and its end back, each to a character boundary and out of every
 * range in `outside` it falls in, until both are outside; null when nothing is left. */
function inward(text, outside) {
  const boundaries = characterBoundaries(text);
  let start = 0, end = text.length;
  while (start < end) {
    start = boundaries[firstIndex(start, boundaries)];
    end = boundaries[firstIndex(end + 1, boundaries) - 1];
    if (!(start < end)) break;
    const atStart = outside.find((range) => range.start < start && start < range.end);
    if (atStart !== undefined) {
      start = atStart.end;
      continue;
    }
    const atEnd = outside.find((range) => range.start < end && end < range.end);
    if (atEnd === undefined) return { start, end };
    end = atEnd.start;
  }
  return null;
}
