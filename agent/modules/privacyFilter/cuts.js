/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// cuts.js - cuts that never leave part of a hidden value.
// Follows iOS Shared/AI/PrivacyFilter/PrivacyRequestFilter+Cuts.swift. `safeCut` takes the request filter
// (`PrivacyRequestFilter`) first.

import { markdownLinkRanges } from "../markdownLinks.js";
import { PrivacyAnswerCheck } from "./answerCheck.js";
import { copyMap } from "./context.js";
import { placeholderKey } from "./placeholder.js";
import { deleteFrom } from "./textDeletion.js";

// Character boundaries are extended grapheme cluster edges, as a Swift String's indices are.
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** `text` cut to at most `limit` UTF-16 units so that no value the filter hides is cut to a fragment, as `{ text,
 * scanOnly }`: the cut text and the scan-only texts its filter call takes (the caller's, plus the uncut text when it was
 * cut, so a value whose cue was cut away is still known when the cut text is filtered). The cut never lands inside a
 * detection's evidence (a value and the cue that makes it one) or inside a span the filter would replace (a whole
 * occurrence of a value the context or `scanOnly` holds, a link holding one). It lands on a character boundary and moves
 * out of each such range: back to the range's start when the start of the text is kept, forward to its end when the end
 * is kept. The cut text is a prefix or suffix of the text after deletion, which the filter makes anyway.
 *
 * The cut protects the values the context holds now; the context is read, never changed. A seam never calls this:
 * `filterParts` cuts a cut piece and filters it in one context transaction. This is the step that call composes, tested
 * on its own by the shared vectors. */
export function safeCut(filter, text, limit, context, { keepingEnd = false, scanOnly = [] } = {}) {
  const sent = deleteFrom(text, filter.config.deletion);
  if (sent.length <= limit) return { text: sent, scanOnly };
  const protectedRanges = protectedRangesOf(filter, filter.prepare([text], filter.scanned(scanOnly)), context.snapshot)[0];
  const kept = cut(sent, limit, keepingEnd, protectedRanges);
  return { text: sent.slice(kept.start, kept.end), scanOnly: [...scanOnly, text] };
}

/** Filtered `text` cut to at most `limit` UTF-16 units so that no placeholder among `written` is cut through, as
 * `{ text, kept }`: the cut text and the placeholders of `written`, in their order, that it still holds whole. Its edge
 * moves out of each exact spelling as `safeCut`'s does out of a value, so a placeholder is kept or dropped whole. */
export function placeholderSafeCut(text, limit, { keepingEnd = false, written }) {
  const matches = PrivacyAnswerCheck.exactMatches(text, written);
  const window = cut(text, limit, keepingEnd, matches.map((match) => match.range));
  const inside = new Set(matches.filter((match) => window.start <= match.range.start && match.range.end <= window.end)
    .map((match) => placeholderKey(match.placeholder)));
  return { text: text.slice(window.start, window.end), kept: written.filter((placeholder) => inside.has(placeholderKey(placeholder))) };
}

/** Per prepared text, the ranges of its sent text a cut keeps whole or drops whole: every span the filter would replace
 * (a rewrite on a copy of `map`, which is not changed), every detection's evidence, and every Markdown link's whole
 * source. */
export function protectedRangesOf(filter, prepared, map) {
  // The copy is kept nowhere; the bound it is held to limits its search, as for every call. A source is not sent, so
  // its random-looking values stay out of the copy (as from a scan-only text) and cannot fill the bound; their evidence
  // below still keeps the cut out of them.
  const unsent = { ...prepared, detections: prepared.detections.map((detections) => filter.scanOnlyKept(detections)) };
  const { replaced } = filter.rewrite(unsent, copyMap(map));
  // A Markdown link is kept or dropped whole: its destination read without its `[label](` reads differently.
  return prepared.views.map((view, i) => [
    ...replaced[i], ...prepared.detections[i].map((detection) => detection.evidence), ...markdownSources(view),
  ]);
}

/** The `[label](destination)` source of every Markdown link in `view`, as ranges of the sent text. */
function markdownSources(view) {
  const scalars = Array.from(view.text);
  const unitOffset = [0];
  for (const scalar of scalars) unitOffset.push(unitOffset[unitOffset.length - 1] + scalar.length);
  return markdownLinkRanges(scalars).map((link) => view.sentRange(unitOffset[link.source.start], unitOffset[link.source.end]));
}

/** The UTF-16 range of the longest prefix (or, keeping the end, suffix) of `text` within `limit` units whose edge is a
 * character boundary outside every range in `outside`. The whole text when it is within the limit. */
export function cut(text, limit, keepingEnd, outside) {
  const count = text.length;
  if (count <= limit) return { start: 0, end: count };
  // A range past the text's ends would never let the edge out: keep only its part inside the text.
  const clamp = (offset) => Math.min(Math.max(offset, 0), count);
  const ranges = outside.map((range) => ({ start: clamp(range.start), end: clamp(range.end) }));
  const boundaries = characterBoundaries(text);
  const inside = (edge) => ranges.find((range) => range.start < edge && edge < range.end);
  if (keepingEnd) {
    // The suffix starts at `edge`; an edge inside a range moves to its end, then up to a boundary.
    let edge = count - Math.max(limit, 0);
    for (;;) {
      edge = boundaries[firstIndex(edge, boundaries)];
      const range = inside(edge);
      if (range === undefined) break;
      edge = range.end;
    }
    return { start: edge, end: count };
  }
  // The prefix ends at `edge`; an edge inside a range moves to its start, then down to a boundary.
  let edge = Math.max(limit, 0);
  for (;;) {
    edge = boundaries[firstIndex(edge + 1, boundaries) - 1];
    const range = inside(edge);
    if (range === undefined) break;
    edge = range.start;
  }
  return { start: 0, end: edge };
}

/** The character boundaries (extended grapheme cluster edges) of `text` as UTF-16 offsets, ascending, both ends
 * included. */
export function characterBoundaries(text) {
  const boundaries = [];
  for (const segment of graphemes.segment(text)) boundaries.push(segment.index);
  boundaries.push(text.length);
  return boundaries;
}

/** The position in `values` (ascending) of the first value not below `offset`. */
export function firstIndex(offset, values) {
  let low = 0, high = values.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (values[middle] < offset) low = middle + 1;
    else high = middle;
  }
  return low;
}
