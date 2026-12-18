/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// chain.js - one request chain's filtering: a turn's tool rounds, with their retries and resume.
// Follows iOS Shared/AI/PrivacyFilter/PrivacyFilterChain.swift.

import { PrivacyFilterError } from "./config.js";
import { filterParts, filterToolParts, partForToolOutput } from "./parts.js";

/** The request's own parts are filtered once, in the first round, and resent exactly as they were; each later round
 * filters only its new tool outputs. Before a later round is sent, every text the chain sent before is checked against
 * every value the context holds by then, since a value found in a later tool output may stand bare in an earlier text. A
 * bare one fails the round closed: nothing of it is sent. The values found stay in the context, so the next request in
 * the scope hides them from its first round. The check only reads; a text already sent is never rewritten. */
export class PrivacyFilterChain {
  /** Filters the first round: the request's parts and its scan-only texts, in one call. `outer` is what an enclosing
   * chain has sent, for a request made inside one of its tools: a value cued only in this chain's scan-only texts that
   * stands bare in one of them stays in the shared context, so the outer chain's check fails its round. `seeded` are the
   * values stored beside a text the parts hold (`PrivacyRequestFilter.seeding`). */
  constructor(filter, context, parts, { scanOnly = [], seeded = [], outer = [] } = {}) {
    this.filter = filter;
    this.context = context;
    this.outer = outer;
    /** The first round's parts, filtered (`filterParts`'s result). */
    this.first = filterParts(filter, parts, context, { scanOnly, seeded, sentBefore: outer });
    /** Every text the chain has sent: the first round's texts and string values, then each later round's filtered tool
     * outputs as read (a JSON output's string values). Replaced, never changed in place. */
    this.sent = this.first.filtered.texts;
  }

  /** Filters a later round's tool outputs with the round's scan-only texts (the full source of an excerpt a tool
   * returned), then checks every text of the chain, these included, and throws `frozenPrefix` when one holds a known
   * value bare. A value cued only in the round's scan-only texts stays in the context when an earlier text holds it bare,
   * so the round fails and a retry hides it. The outputs join the chain's texts only when the round passes. Returns `{
   * outputs, filtered }`. */
  round(toolOutputs, { scanOnly = [], seeded = [] } = {}) {
    return this.roundParts(toolOutputs.map(partForToolOutput), { scanOnly, seeded });
  }

  /** `round` for outputs given as parts: a tool round's outputs split at its recorder's handles, so its cuts and
   * excerpts are resolved in the round's one call. `seeded` are the values stored beside a text the outputs hold (a
   * summary a tool read): one the chain already sent bare is dropped, so a seed never fails the round. */
  roundParts(toolParts, { scanOnly = [], seeded = [] } = {}) {
    const result = filterToolParts(this.filter, toolParts, this.context, {
      scanOnly, seeded, sentBefore: [...this.outer, ...this.sent],
    });
    const texts = [...this.sent, ...result.filtered.texts];
    if (this.filter.holdsKnownValue(texts, this.context)) throw new PrivacyFilterError("frozenPrefix");
    this.sent = texts;
    return result;
  }

  /** The check alone, before a round is sent again (a retry, a resume): another request on a shared context may have
   * added values since the round passed. */
  check() {
    if (this.filter.holdsKnownValue(this.sent, this.context)) throw new PrivacyFilterError("frozenPrefix");
  }
}
