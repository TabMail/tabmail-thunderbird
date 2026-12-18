/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// restore.js - gives a flagged request's answer its real values back. Only the placeholders the request chain carried
// are filled, each with the one spelling of the original it replaced; an answer holding anything placeholder-like besides
// them is unresolved and throws, so its caller shows, stores and writes nothing from it. The check always reads the
// model form, never restored text, and a restored value is never read again.
// Follows iOS Shared/AI/PrivacyFilter/PrivacyRestore.swift.

import { PrivacyAnswerCheck } from "./answerCheck.js";
import { PrivacyFilterError } from "./config.js";
import { isJSONObject } from "./jsonValues.js";
import { hiddenList } from "./hiddenValue.js";
import { PrivacyOccurrenceIndex } from "./occurrenceIndex.js";
import { fillableSpellings, placeholderKey } from "./placeholder.js";

// Swift's `CharacterSet.whitespacesAndNewlines`: space separators, tab, U+000A to U+000D, U+0085, U+2028 and U+2029.
const BLANK = /^[\p{Zs}\t\n\v\f\r\u0085\u2028\u2029]*$/u;

/** The scope's originals and issued tags for one answer, read from the context once. */
export class PrivacyCarried {
  /** `placeholders` (any iterable) are the ones the filter wrote into the texts the chain sent. Each has exactly one
   * original in the context (a new original draws a new tag; another spelling of a value reuses its holder's placeholder
   * with no entry of its own), so the map is inverted over them. One with no original did not come from this context,
   * so nothing can be restored and the answer is refused. */
  constructor(placeholders, context) {
    const wanted = new Map();
    for (const placeholder of placeholders) wanted.set(placeholderKey(placeholder), placeholder);
    const map = context.snapshot;
    const originals = new Map();
    for (const [original, placeholder] of map.byOriginal) {
      const key = placeholderKey(placeholder);
      if (wanted.has(key)) originals.set(key, original);
    }
    if (originals.size !== wanted.size) throw new PrivacyFilterError("unresolvedAnswer");
    this.placeholders = [...wanted.values()];
    this.issuedTags = map.tags;
    this.originals = originals;
  }
}

export class PrivacyRestore {
  constructor(config) {
    this.check = new PrivacyAnswerCheck(config);
    /** The kind of a placeholder-shaped literal: not a value, never listed by `hiddenValues`. */
    this.literalKind = config.literalKind;
  }

  /** The values the chain hid (`carried`) whose original stands whole in `stored`, the texts a caller stores from the
   * restored answer after its own reshaping, as the second pass's occurrence search finds a value: the list stored beside
   * them, so a later request that sends them hides the values again. A literal is not a value and is left out; a value
   * that stood only in what the request sent (the email a summary was written from) is not in `stored` and is left out
   * too. Empty when the chain carried nothing. */
  hiddenValues(stored, carried) {
    const candidates = carried.placeholders.filter((placeholder) => placeholder.kind !== this.literalKind)
      .filter((placeholder) => carried.originals.has(placeholderKey(placeholder)))
      .map((placeholder) => ({ kind: placeholder.kind, value: carried.originals.get(placeholderKey(placeholder)) }));
    if (candidates.length === 0) return [];
    const index = new PrivacyOccurrenceIndex(candidates.map((candidate) => candidate.value));
    const found = new Set();
    for (const text of stored) {
      for (const occurrence of index.wholeOccurrences(text)) found.add(occurrence.value);
    }
    return hiddenList([...found].map((position) => candidates[position]));
  }

  /** A text answer: the end trim of a cut answer, the check on the trimmed model form and on the caller's `projection`
   * of that trimmed form (its normalizer, say), then one left-to-right fill. The caller's normalizer and renderer run on
   * the result, as they do on an answer today. */
  restoreText(answer, carried, projection = null) {
    const trimmed = this.trimCutToken(answer, carried.placeholders);
    // A trim that leaves no text is an error, never an empty answer an empty-answer retry would resend. An answer that
    // was empty before any trim keeps today's empty-answer path.
    if (trimmed !== answer && BLANK.test(trimmed)) throw new PrivacyFilterError("unresolvedAnswer");
    this.requireResolved(projection ? [trimmed, projection(trimmed)] : [trimmed], carried);
    return this.fill(trimmed, carried);
  }

  /** One string a caller's JSON reader decoded from the answer. `answer` is the raw answer as received: the check reads
   * it and the decoded string, so an escape that decodes into a placeholder-shaped run is caught too. No trim: a cut JSON
   * answer fails its reader as it does today. */
  restoreDecoded(string, answer, carried) {
    this.requireResolved([answer, string], carried);
    return this.fill(string, carried);
  }

  /** A JSON tree decoded from `answer`: the raw answer and every string value are checked, and every string value is
   * filled, in a new tree (the given one is not changed). Keys are the reader's structure and are never filled, so a key
   * holding anything placeholder-like, a carried placeholder included, refuses the answer. The caller encodes the result
   * again. */
  restoreJSON(tree, answer, carried) {
    this.requireResolved([answer], carried);
    const walk = (value) => {
      if (typeof value === "string") {
        this.requireResolved([value], carried);
        return this.fill(value, carried);
      }
      if (Array.isArray(value)) return value.map(walk);
      if (isJSONObject(value)) {
        // `fromEntries` defines each key as its own property, so a `__proto__` key stays a key.
        return Object.fromEntries(Object.keys(value).map((key) => {
          if (this.check.isUnresolved(key, [], carried.issuedTags)) throw new PrivacyFilterError("unresolvedAnswer");
          return [key, walk(value[key])];
        }));
      }
      return value;
    };
    return walk(tree);
  }

  /** Drops an unclosed `[` run at the very end when it is the start of a carried token's fillable spelling: the provider
   * cut the answer inside a token. A request that carried nothing trims nothing (no spelling to start), and a complete
   * token is never touched (a proper prefix of a spelling holds no `]`). */
  trimCutToken(answer, carried) {
    const start = answer.lastIndexOf("[");
    if (start === -1) return answer;
    const tail = answer.slice(start);
    const cut = carried.some((placeholder) => fillableSpellings(placeholder)
      .some((spelling) => tail.length < spelling.length && spelling.startsWith(tail)));
    return cut ? answer.slice(0, start) : answer;
  }

  /** A resolved text answer's masked form, for a request a later context sends (`restoreText` has checked it): the same
   * end trim, then every exact match of a carried spelling written as its bare kind (`[CODE]`, `[LINK]`). A bare kind is
   * ordinary text to every context, so a model that repeats it never fails an answer, and it carries no value. */
  maskText(answer, carried) {
    const trimmed = this.trimCutToken(answer, carried.placeholders);
    let masked = "";
    let copied = 0;
    for (const match of PrivacyAnswerCheck.exactMatches(trimmed, carried.placeholders)) {
      masked += `${trimmed.slice(copied, match.range.start)}[${match.placeholder.kind}]`;
      copied = match.range.end;
    }
    return masked + trimmed.slice(copied);
  }

  /** Throws when any of `texts`, each a model-form reading of one answer, is unresolved. */
  requireResolved(texts, carried) {
    for (const text of texts) {
      if (this.check.isUnresolved(text, carried.placeholders, carried.issuedTags)) throw new PrivacyFilterError("unresolvedAnswer");
    }
  }

  /** Every exact match of a carried spelling, replaced with its original in one left-to-right pass. `PrivacyCarried`
   * holds an original for every carried placeholder, so the refusal never runs; it keeps a placeholder from ever staying
   * in an answer called resolved. */
  fill(answer, carried) {
    let filled = "";
    let copied = 0;
    for (const match of PrivacyAnswerCheck.exactMatches(answer, carried.placeholders)) {
      const original = carried.originals.get(placeholderKey(match.placeholder));
      if (original === undefined) throw new PrivacyFilterError("unresolvedAnswer");
      filled += answer.slice(copied, match.range.start) + original;
      copied = match.range.end;
    }
    return filled + answer.slice(copied);
  }
}
