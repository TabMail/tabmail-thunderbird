/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// occurrenceIndex.js - the whole occurrences of a set of values in a text.
// Follows PrivacyOccurrenceIndex in iOS Shared/AI/PrivacyFilter/PrivacyRequestFilter.swift.
//
// Why an automaton (Aho-Corasick) and not a plain comparison of every value at every start: a call may search thousands
// of values (up to the config's bound), and a hostile mail can make them all share a first character. A plain comparison
// then costs the text's length times 4096, past the 5 s budget the hostile-input tests hold every scan to; this is one
// pass. Every app that ports the filter has the same budget, so it ports the automaton too. The tests keep the plain
// comparison as the oracle this must agree with.

import { isASCIIWordCharacter } from "./cues.js";

// An edge's key: the node times 2^16 plus the unit (multiplied, not shifted, so a large node never overflows 32 bits).
const edge = (node, unit) => node * 0x10000 + unit;

/** Finds the whole occurrences of `values` (strings, read by UTF-16 unit) in a text: an occurrence is whole when no ASCII
 * letter or digit touches it on either side, the same boundary cues use. At each start the longest value wins, and
 * occurrences never overlap. */
export class PrivacyOccurrenceIndex {
  constructor(values) {
    /** Each value's length, by its position in `values`. */
    this.lengths = values.map((value) => value.length);
    this.next = new Map();
    this.fail = [0];
    /** The value that ends at a node, or -1. */
    this.ending = [-1];
    /** The nearest node on the failure chain where a value ends, or -1. */
    this.endingLink = [-1];
    const edges = [[]];
    values.forEach((value, number) => {
      if (value.length === 0) return;
      let node = 0;
      for (let i = 0; i < value.length; i++) {
        const unit = value.charCodeAt(i);
        const child = this.next.get(edge(node, unit));
        if (child !== undefined) {
          node = child;
        } else {
          const created = this.fail.length;
          this.next.set(edge(node, unit), created);
          edges[node].push({ unit, child: created });
          edges.push([]);
          this.fail.push(0);
          this.ending.push(-1);
          this.endingLink.push(-1);
          node = created;
        }
      }
      this.ending[node] = number;
    });
    // Failure links breadth first, so a node's failure target is final before its children need it.
    const queue = edges[0].map((e) => e.child);
    for (let head = 0; head < queue.length; head++) {
      const node = queue[head];
      for (const { unit, child } of edges[node]) {
        let target = this.fail[node];
        while (target !== 0 && !this.next.has(edge(target, unit))) target = this.fail[target];
        const found = this.next.get(edge(target, unit));
        if (node !== 0 && found !== undefined && found !== child) this.fail[child] = found;
        const failure = this.fail[child];
        this.endingLink[child] = this.ending[failure] >= 0 ? failure : this.endingLink[failure];
        queue.push(child);
      }
    }
  }

  /** Each occurrence in `units` (a string) as `{ range: { start, end }, value }`, `value` being the position of its value
   * in the values given, left to right. */
  wholeOccurrences(units) {
    if (this.fail.length <= 1) return [];
    const count = units.length;
    // For each start, the end and value of its longest whole occurrence.
    const longestEnd = new Int32Array(count).fill(-1);
    const longestValue = new Int32Array(count);
    let node = 0;
    for (let index = 0; index < count; index++) {
      const unit = units.charCodeAt(index);
      while (node !== 0 && !this.next.has(edge(node, unit))) node = this.fail[node];
      node = this.next.get(edge(node, unit)) ?? 0;
      const end = index + 1;
      if (end !== count && isASCIIWordCharacter(units.charCodeAt(end))) continue;
      let match = this.ending[node] >= 0 ? node : this.endingLink[node];
      while (match >= 0) {
        const value = this.ending[match];
        const start = end - this.lengths[value];
        // Ends come in rising order, so a later match at the same start is the longer one.
        if (start === 0 || !isASCIIWordCharacter(units.charCodeAt(start - 1))) {
          longestEnd[start] = end;
          longestValue[start] = value;
        }
        match = this.endingLink[match];
      }
    }
    const found = [];
    let start = 0;
    while (start < count) {
      if (longestEnd[start] >= 0) {
        found.push({ range: { start, end: longestEnd[start] }, value: longestValue[start] });
        start = longestEnd[start];
      } else {
        start += 1;
      }
    }
    return found;
  }
}
