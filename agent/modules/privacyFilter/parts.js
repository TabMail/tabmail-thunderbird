/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// parts.js - a request's parts, filtered in one call: texts, JSON values and texts assembled from pieces.
// Follows iOS Shared/AI/PrivacyFilter/PrivacyRequestFilter+Parts.swift. Each function takes the request filter
// (`PrivacyRequestFilter`) first.
//
// A part is one piece of a request:
// - `{ text }`: a plain text;
// - `{ json, structural }`: a JSON value (a `JSON.parse` tree or a builder's objects and arrays) whose string values are
//   filtered where they sit (a packed field before its builder serializes it, a tool output that is JSON), with the keys
//   whose values are never touched (`structural`, a Set or an array; `jsonValues.js`). A string value may be a `Pieces`
//   value, assembled and filtered as a pieces part is;
// - `{ pieces }`: a text assembled from its pieces in order: what is sent is the filtered text.
// A piece is a whole field, label or text, never part of a value split across two pieces:
// - `{ text }`;
// - `{ cut, limit, keepingEnd, unheldEnd }`: the text `cut` cut to at most `limit` UTF-16 units, as `safeCut` cuts it.
//   `unheldEnd` (default false) says the text's end is not the end of its source (a read stopped at its cap, so the rest
//   is unread): the kept prefix then also ends at least `unheldEndLookAhead` units before the end of the text after
//   deletion, so a value or a cue running past the end never reaches a sent text. Only a prefix has an unheld end;
// - `{ excerpt, sources, marks, withheld }`: an excerpt its producer cut from one of `sources` and marked with `marks`,
//   aligned as `alignedExcerpt` aligns it; `withheld` is sent in its place when it is withheld.

import { EncodedText, plainText } from "./encoded.js";
import { unheldEndLookAhead } from "./config.js";
import { cut, protectedRangesOf } from "./cuts.js";
import { aligned, ProtectedRanges } from "./excerpts.js";
import { isJSONObject, jsonReplacing, jsonStrings, sortedKeys } from "./jsonValues.js";
import { deleteFrom } from "./textDeletion.js";

/** A JSON string value assembled from pieces (a tool output's field holding cut text). Only `filterParts` reads it: any
 * other walker (`jsonStrings`, `partStrings`) skips it, and it is not JSON. Under a structural key it is assembled plainly
 * and never read, as no structural value is: its cuts are cut at their limit with no range kept whole, its excerpts are
 * withheld, and nothing in it reaches the context. */
export class Pieces {
  constructor(pieces) {
    this.pieces = pieces;
  }
}

function partKind(part) {
  // A text part or a text piece may be an encoded text (stored text read back with its entries).
  if (typeof part.text === "string" || part.text instanceof EncodedText) return "text";
  if (Array.isArray(part.pieces)) return "pieces";
  if ("json" in part) return "json";
  throw new Error("a part is a text, a JSON value or pieces");
}

function pieceKind(piece) {
  if (typeof piece.text === "string" || piece.text instanceof EncodedText) return "text";
  if (typeof piece.cut === "string") return "cut";
  if (typeof piece.excerpt === "string") return "excerpt";
  throw new Error("a piece is a text, a cut or an excerpt");
}

/** A piece's text as given: a text, a cut's whole text, or an excerpt as its producer wrote it. */
const pieceText = (piece) => plainText(piece.text ?? piece.cut ?? piece.excerpt);

const structuralSet = (part) => new Set(part.structural ?? []);

/** The texts a part holds once its pieces are assembled: a text part's text, or a JSON part's string values in
 * `jsonStrings` order. */
export function partStrings(part) {
  switch (partKind(part)) {
    case "text": return [part.text];
    case "json": return jsonStrings(part.json, structuralSet(part));
    default: throw new Error("a part's pieces are assembled before its texts are read");
  }
}

/** Filters every part in one call, so a value cued in one part is hidden in all of them: `{ parts, filtered, cuts,
 * withheld }`. `parts` are the parts in the order given, each filtered (a pieces part is a text part, and a `Pieces`
 * value a string); `filtered` is every part's strings filtered (as `filterTexts` returns them); `cuts` holds per cut
 * piece, in the order the parts hold them, the range kept of its text after deletion (UTF-16 offsets into the deleted
 * text, not the caller's: a caller keeping the end maps its offsets through the deletion, then moves them by the start);
 * `withheld` holds per excerpt piece, in the same order, whether it was withheld.
 *
 * The pieces are resolved in the same context transaction that filters the assembled texts:
 * - every cut text and excerpt source is read with every other text of the call as scan-only, and each assembled text
 *   holding a cut also uncut (its cuts whole), so a cue next to a cut protects the value the cut would split;
 * - the assembled texts are filtered with the sources and those uncut texts as scan-only, so a value whose cue was cut
 *   away is still hidden.
 * A call whose read pieces are all texts reads its texts before the transaction, as `filterTexts` does. Any failure
 * throws and leaves the context as it was. `sentBefore` is what a request chain sent in earlier rounds: a value found only
 * in this call's scan-only texts stays in the context when it stands bare there (`rewrite`). */
export function filterParts(filter, parts, context, { scanOnly = [], sentBefore = [] } = {}) {
  // Each assembled text's pieces, in the order the parts hold them, and whether the filter reads it: a `Pieces` value
  // under a structural key is assembled plainly and never read, as no structural value is.
  const groups = parts.flatMap((part) => {
    switch (partKind(part)) {
      case "text": return [];
      case "json": return pieceGroups(part.json, structuralSet(part), false);
      default: return [{ pieces: part.pieces, read: true }];
    }
  });
  // The sources: every read cut's text and excerpt's sources, an excerpt of stored AI text's with its entries. The other
  // texts: everything else the call sends, a stored text part or text piece (`stored`) apart, so the cuts know its values
  // by its entries, not only by its cues.
  const sources = [];
  const others = [];
  const stored = [];
  const replacements = [];
  const other = (text) => (text instanceof EncodedText ? stored.push(text) : others.push(text));
  for (const part of parts) {
    const kind = partKind(part);
    if (kind === "text") other(part.text);
    else if (kind === "json") others.push(...jsonStrings(part.json, structuralSet(part)));
  }
  for (const group of groups) {
    if (!group.read) continue;
    for (const piece of group.pieces) {
      switch (pieceKind(piece)) {
        case "text": other(piece.text); break;
        case "cut": sources.push(piece.cut); break;
        default:
          sources.push(...(piece.values?.length ? piece.sources.map((source) => new EncodedText(source, piece.values)) : piece.sources));
          replacements.push(piece.withheld);
      }
    }
  }
  const callerScanned = filter.scanned(scanOnly);

  // Detection reads no map, so a call whose read pieces are all texts reads its texts before the transaction. An
  // excerpt with no source takes the other path, where it is withheld.
  if (!groups.some(resolvesAgainstTheMap)) {
    const { texts: assembled, cuts, withheld } = resolving(filter, groups, () => {
      throw new Error("a call whose read pieces are all texts resolves nothing against the map");
    });
    const resolved = assembling(parts, assembled);
    const prepared = filter.prepare(resolved.flatMap(partStrings), callerScanned);
    const filtered = context.transaction((map) => filter.rewrite(prepared, map, { sentBefore }).filtered);
    return rebuilding(resolved, filtered, cuts, withheld);
  }

  // Each read assembled text holding a cut, read uncut: a cue in a neighbouring piece makes a value the cut would split
  // known. An excerpt stands as its text: it has no uncut form.
  const uncut = groups
    .filter((group) => group.read && group.pieces.some((piece) => pieceKind(piece) === "cut"))
    .map((group) => group.pieces.map(pieceText).join(""));
  const uncutScanned = filter.scanned(uncut);
  // The stored texts are prepared after the sources, so `protectedRangesOf` carries their entries (each value searched
  // for like a detection's) and the sources keep their indices.
  const preparedSources = filter.prepare([...sources, ...stored],
    [...callerScanned, ...filter.scanned([...others, ...replacements]), ...uncutScanned]);
  // The sources and stored texts were read once as texts; the final filter takes those detections as its scan-only ones.
  const sourceScanned = filter.scanOnlyKept(preparedSources.detections.flat());
  const result = context.transaction((map) => {
    const protectedRanges = protectedRangesOf(filter, preparedSources, map);
    const sorted = new ProtectedRanges(protectedRanges);
    let source = 0;
    const { texts: assembled, cuts, withheld } = resolving(filter, groups, (piece) => {
      switch (pieceKind(piece)) {
        case "text":
          return { text: piece.text, cut: null, withheld: null };
        case "cut": {
          const sent = preparedSources.sent[source];
          const kept = cut(sent, cutLimit(filter, piece, sent), piece.keepingEnd, protectedRanges[source]);
          source += 1;
          return { text: sent.slice(kept.start, kept.end), cut: kept, withheld: null };
        }
        default: {
          const indices = piece.sources.map((_, i) => source + i);
          source += piece.sources.length;
          const text = aligned(filter, piece.excerpt, indices, preparedSources, sorted, piece.marks);
          // An excerpt of stored AI text keeps its entries (its ids carried); a withheld one is the plain note. Its sources
          // were read with the same entries: each token in them is a protected range, so no id is sent half-cut.
          if (text === null) return { text: piece.withheld, cut: null, withheld: true };
          return { text: piece.values?.length ? new EncodedText(text, piece.values) : text, cut: null, withheld: false };
        }
      }
    });
    const texts = assembling(parts, assembled).flatMap(partStrings);
    const prepared = filter.prepare(texts, [...callerScanned, ...sourceScanned, ...uncutScanned]);
    const filtered = filter.rewrite(prepared, map, { sentBefore }).filtered;
    return { assembled, cuts, withheld, filtered };
  });
  return rebuilding(assembling(parts, result.assembled), result.filtered, result.cuts, result.withheld);
}

/** Whether a group's pieces need the protected ranges: a read cut or excerpt. */
function resolvesAgainstTheMap(group) {
  return group.read && group.pieces.some((piece) => pieceKind(piece) !== "text");
}

/** Each piece's text, every cut's kept range and every excerpt's withheld flag, in order. A read group's cut or excerpt
 * is resolved by `resolve` (its text, and its kept range or withheld flag); a structural group's plainly: a cut at its
 * limit with no range kept whole, an excerpt withheld. */
function resolving(filter, groups, resolve) {
  const texts = [];
  const cuts = [];
  const withheld = [];
  for (const group of groups) {
    for (const piece of group.pieces) {
      const kind = pieceKind(piece);
      let resolved;
      if (kind === "text") {
        resolved = { text: piece.text, cut: null, withheld: null };
      } else if (group.read) {
        resolved = resolve(piece);
      } else if (kind === "cut") {
        const sent = deleteFrom(piece.cut, filter.config.deletion);
        const kept = cut(sent, cutLimit(filter, piece, sent), piece.keepingEnd, []);
        resolved = { text: sent.slice(kept.start, kept.end), cut: kept, withheld: null };
      } else {
        resolved = { text: piece.withheld, cut: null, withheld: true };
      }
      texts.push(resolved.text);
      if (resolved.cut !== null) cuts.push(resolved.cut);
      if (resolved.withheld !== null) withheld.push(resolved.withheld);
    }
  }
  return { texts, cuts, withheld };
}

/** The limit a cut piece is cut at, in UTF-16 units of `sent` (its text after deletion): its own, and for an unheld end
 * also the look-ahead back from that end, measured after deletion so deleted characters cannot cancel it. */
function cutLimit(filter, piece, sent) {
  if (!piece.unheldEnd) return piece.limit;
  if (piece.keepingEnd) throw new Error("only a prefix has an unheld end");
  return Math.min(piece.limit, Math.max(0, sent.length - unheldEndLookAhead(filter.config)));
}

/** The assembled parts with their strings replaced by `filtered`'s texts, in order. */
function rebuilding(resolved, filtered, cuts, withheld) {
  let start = 0;
  const parts = resolved.map((part) => {
    const count = partStrings(part).length;
    const written = filtered.texts.slice(start, start + count);
    start += count;
    if (partKind(part) === "text") return { text: written[0] };
    const structural = structuralSet(part);
    return { json: jsonReplacing(part.json, structural, written), structural };
  });
  return { parts, filtered, cuts, withheld };
}

/** `parts` with every piece replaced by its text in `assembled` (one text per piece, in order): a pieces part is a text
 * part, and a `Pieces` value a string. */
function assembling(parts, assembled) {
  let next = 0;
  // Pieces joined keep an encoded piece's entries on its region (`EncodedText.joined`).
  const joined = (count) => {
    const segments = [];
    for (let i = 0; i < count && next < assembled.length; i++) segments.push(assembled[next++]);
    return EncodedText.joined(segments);
  };
  return parts.map((part) => {
    switch (partKind(part)) {
      case "text": return part;
      case "json": return { json: replacingPieces(part.json, (pieces) => joined(pieces.pieces.length)), structural: part.structural };
      default: return { text: joined(part.pieces.length) };
    }
  });
}

/** The `Pieces` values of a JSON tree, at any key, in `jsonStrings` order, each read unless it sits under a structural
 * key at any depth. */
function pieceGroups(tree, structural, under) {
  if (tree instanceof Pieces) return [{ pieces: tree.pieces, read: !under }];
  if (Array.isArray(tree)) return tree.flatMap((item) => pieceGroups(item, structural, under));
  if (isJSONObject(tree)) {
    return sortedKeys(tree).flatMap((key) => pieceGroups(tree[key], structural, under || structural.has(key)));
  }
  return [];
}

/** A new tree: `tree` with each `Pieces` value, in `pieceGroups` order, replaced by the string `assemble` gives it. */
function replacingPieces(tree, assemble) {
  if (tree instanceof Pieces) return assemble(tree);
  if (Array.isArray(tree)) return tree.map((item) => replacingPieces(item, assemble));
  if (isJSONObject(tree)) {
    const rebuilt = { ...tree };
    for (const key of sortedKeys(tree)) rebuilt[key] = replacingPieces(tree[key], assemble);
    return rebuilt;
  }
  return tree;
}

/** A tool output as a request part: an output that parses as a JSON object or array is read in its decoded string
 * values; any other output (`482193` alone included, which JSON would read as a number) is a text. */
export function partForToolOutput(output) {
  let tree;
  try {
    tree = JSON.parse(output);
  } catch {
    return { text: output };
  }
  return Array.isArray(tree) || isJSONObject(tree) ? { json: tree, structural: new Set() } : { text: output };
}

/** Filters one round's tool outputs in one call, with the round's scan-only texts: `{ outputs, filtered }`. A JSON output
 * is encoded again from the values the filter read (sorted keys), so the model reads exactly what was filtered. */
export function filterToolOutputs(filter, toolOutputs, context, options = {}) {
  return filterToolParts(filter, toolOutputs.map(partForToolOutput), context, options);
}

/** Filters one round's tool outputs given as parts (a recorder's split of the outputs) in one call, each returned as the
 * string the model reads: a JSON output encoded again from its filtered values (sorted keys), every other key keeping
 * its value and type. */
export function filterToolParts(filter, toolParts, context, options = {}) {
  const result = filterParts(filter, toolParts, context, options);
  const outputs = result.parts.map((part) => (partKind(part) === "text" ? part.text : encodedSorted(part.json)));
  return { outputs, filtered: result.filtered };
}

/** `value` as JSON text with every object's keys sorted by their UTF-16 code units (written here, since a JS object
 * enumerates integer-like keys first whatever their order). Throws on a value JSON cannot hold, as iOS
 * `JSONSerialization` does. */
export function encodedSorted(value) {
  if (Array.isArray(value)) return `[${value.map(encodedSorted).join(",")}]`;
  if (isJSONObject(value)) {
    return `{${sortedKeys(value).map((key) => `${JSON.stringify(key)}:${encodedSorted(value[key])}`).join(",")}}`;
  }
  if (typeof value === "string" || typeof value === "boolean" || value === null) return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  throw new Error("not a JSON value");
}
