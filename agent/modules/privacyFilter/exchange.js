/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// exchange.js - one request's privacy filter and restore, made fresh by the operation that sends the request and reads
// its answer (a summary, an action vote, a knowledge base refine, a rule update). It owns a fresh context, so it is never
// shared between requests: each vote of a multi-vote action makes its own.
// Follows iOS Shared/AI/PrivacyFilter/PrivacyExchange.swift. Loading the bundled config, and filtering a request's
// variables by Thunderbird's own field names, come with the seams that send requests.

import { PrivacyFilterContext } from "./context.js";
import { isJSONObject } from "./jsonValues.js";
import { PrivacyRequestFilter } from "./requestFilter.js";
import { PrivacyCarried, PrivacyRestore } from "./restore.js";
import { PrivacyToolCall } from "./toolCall.js";

/** How a caller reads the answer: as text, or by its own decode of the answer text into a JSON object or array (null
 * when it is not one). A JSON answer's decoded strings are each restored, so a value holding `"` or `\` keeps its exact
 * characters. */
export const TEXT_READER = Object.freeze({ kind: "text" });
export const jsonReader = (read) => Object.freeze({ kind: "json", read });

/** The filter and restore built once from a config, shared by every exchange. */
export class PrivacyEngine {
  constructor(config) {
    this.config = config;
    this.filter = new PrivacyRequestFilter(config);
    this.restore = new PrivacyRestore(config);
    this.toolCalls = new PrivacyToolCall(config);
  }
}

/** What a request sent, which its answer is restored against. `flagged`: the request carries a placeholder this exchange
 * issued (one request is flagged only when it carries one). */
export function makeSent(carried) {
  return Object.freeze({ carried, flagged: carried.placeholders.length > 0 });
}

export class PrivacyExchange {
  /** `scanOnly`: texts the request does not send but whose cued values it hides wherever the request repeats them (the
   * email a request's stored summary was written from, when the summary repeats a value without its label). `seeded`: the
   * values stored beside a text the request sends, which it hides wherever they stand whole
   * (`PrivacyRequestFilter.seeding`). */
  constructor(reader, engine, scanOnly = [], seeded = []) {
    this.reader = reader;
    this.engine = engine;
    this.scanOnly = scanOnly;
    this.seeded = seeded;
    this.context = new PrivacyFilterContext(engine.config);
  }

  /** Filters a request's texts, every one in a single filter call so that a value cued in one is hidden in all, with
   * this exchange's scan-only texts as further cue sources: `{ texts, sent }`. */
  filter(texts) {
    const filtered = this.filtered(texts);
    return { texts: filtered.texts, sent: this.sent(filtered.written) };
  }

  /** `filter` for a request that marks and cuts its filtered texts before it sends them: the filter's whole result, with
   * each text's offset map and every placeholder written. `sent` then gives what the request carries once cut. */
  filtered(texts) {
    return this.engine.filter.filterTexts(texts, this.context, { scanOnly: this.scanOnly, seeded: this.seeded });
  }

  /** The values `sent` hid that stand whole in `stored`, the texts the caller stores from the restored answer: the list
   * stored beside them (`PrivacyRestore.hiddenValues`). */
  hiddenValues(stored, sent) {
    return this.engine.restore.hiddenValues(stored, sent.carried);
  }

  /** What a request sent that carries exactly `placeholders`, each one this exchange's filter wrote. */
  sent(placeholders) {
    return makeSent(new PrivacyCarried(placeholders, this.context));
  }

  /** Every original this exchange's context holds, and every value its scan-only texts' detections find, each as written
   * and as read: what a request leaves out rather than sends where the filter cannot hide it. Reads the context and never
   * changes it. */
  originals() {
    const map = this.context.snapshot;
    const originals = new Set([...map.byOriginal.keys(), ...map.bySpread.keys()]);
    for (const detection of this.engine.filter.scanned(this.scanOnly)) {
      originals.add(detection.original);
      if (detection.spread !== null) originals.add(detection.spread);
    }
    return originals;
  }

  /** A text answer restored, or `unresolvedAnswer`. */
  restoreText(answer, sent) {
    return this.engine.restore.restoreText(answer, sent.carried);
  }

  /** The answer as the caller's reader reads it, restored. A JSON answer comes back encoded again for the caller's
   * parser; one the caller's own reader cannot decode comes back null (no answer), so its placeholders never reach the
   * caller. */
  restoreAnswer(answer, sent) {
    return PrivacyExchange.restoreAnswer(answer, this.reader, this.engine, sent.carried);
  }

  /** `restoreAnswer` for `reader` on `engine`: also a tool loop's answer, whose chain holds its own context. */
  static restoreAnswer(answer, reader, engine, carried) {
    if (reader.kind === "text") return engine.restore.restoreText(answer, carried);
    const tree = reader.read(answer);
    if (!Array.isArray(tree) && !isJSONObject(tree)) return null;
    // Slashes stay as written, as `JSON.stringify` writes them: a caller may send this text again (a compose edit's
    // history), and a link the filter must find again reads `https://`, not `https:\/\/`.
    return JSON.stringify(engine.restore.restoreJSON(tree, answer, carried));
  }
}
