/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// toolRound.js - one tool round's recorder: cuts and excerpts recorded behind handles, split back out after the round.
// Follows iOS Shared/AI/PrivacyFilter/PrivacyToolRound.swift.
//
// A tool that cuts a text or sends a search excerpt records it here instead of writing the raw text, and writes the handle
// it gets back where the text goes. Tools keep returning strings or plain objects, so the ID translator and the JSON
// encoders pass a handle through unchanged. After the round, `parts(outputs)` splits the outputs at their handles into
// the parts of the round's one filter call, so every cut and excerpt is resolved in the same transaction that filters
// the round.
//
// A handle is exactly: the opening delimiter, the round's nonce, the piece's index in decimal digits, and the closing
// delimiter (the config's `toolRound`). It is found by an exact search, on Unicode scalars, for the opening delimiter
// followed by this round's nonce; a lone delimiter in content, or a scalar that clusters with one, never forms or hides
// a handle, and content cannot form one without the nonce, which is random per round.
//
// A recorder lives for one round and is never stored or logged: it holds the user's text in memory only.

import { PrivacyFilterError } from "./config.js";
import { hiddenList } from "./hiddenValue.js";
import { isJSONObject, sortedKeys } from "./jsonValues.js";
import { partForToolOutput, Pieces } from "./parts.js";

// The longest index a handle may spell, as iOS reads it (an `Int` holds every 18-digit number).
const MAX_INDEX_DIGITS = 18;

/** A nonce of the config's length drawn uniformly from its alphabet with the platform's secure generator. */
function drawNonce(format) {
  const alphabet = [...format.nonceAlphabet];
  // Values at or past the largest multiple of the alphabet's size are drawn again, so every letter is equally likely.
  const bound = Math.floor(2 ** 32 / alphabet.length) * alphabet.length;
  const word = new Uint32Array(1);
  let nonce = "";
  while (nonce.length < format.nonceLength) {
    crypto.getRandomValues(word);
    if (word[0] < bound) nonce += alphabet[word[0] % alphabet.length];
  }
  return nonce;
}

export class PrivacyToolRound {
  /** A recorder with `nonce`, or one drawn with the secure generator; tests inject one, as they inject the tag drawer. */
  constructor(config, nonce = drawNonce(config.toolRound)) {
    const format = config.toolRound;
    if (nonce.length !== format.nonceLength || ![...nonce].every((letter) => format.nonceAlphabet.includes(letter))) {
      throw new Error("a nonce of the config's length and alphabet");
    }
    // The config the round's tools read their limits and notes from (`toolSources`).
    this.config = config;
    this.format = format;
    this.nonce = nonce;
    this.opening = [format.handleOpen, ...nonce];
    this.closing = format.handleClose;
    // The recorded pieces of calls that returned, by index. Indices are never reused, so a handle a dropped call wrote
    // can never name a later call's piece.
    this.pieces = new Map();
    // The values each call that returned seeded, by the index it drew, so a dropped call's go with its pieces.
    this.seeds = new Map();
    this.next = 0;
  }

  /** Records the values stored beside a text the call returns (a summary's list), which the round seeds
   * (`PrivacyRequestFilter.seeding`). Writes nothing into the output. */
  seed(values) {
    if (values.length === 0) return;
    this.seeds.set(this.next, values);
    this.next += 1;
  }

  /** Every value the round's calls that returned seeded, in `hiddenList` form. */
  get seeded() {
    return hiddenList([...this.seeds.values()].flat());
  }

  /** Records `text` to be cut as a cut piece is, and returns the handle to write in its place. */
  cut(text, limit, { keepingEnd = false, unheldEnd = false } = {}) {
    return this.record({ cut: text, limit, keepingEnd, unheldEnd });
  }

  /** Records a search excerpt and its sources, aligned as an excerpt piece is (`withheld` is sent in its place when it
   * is withheld), and returns the handle to write in its place. */
  excerpt(snippet, sources, marks, withheld) {
    return this.record({ excerpt: snippet, sources, marks, withheld });
  }

  /** The handle of the piece at `index`. */
  handle(index) {
    return this.format.handleOpen + this.nonce + String(index) + this.format.handleClose;
  }

  /** The index the next recorded piece gets. A loop reads it before each tool call and, when the call does not return
   * normally, passes it to `dropFrom`, so the round judges only calls that returned. */
  get registrationCount() {
    return this.next;
  }

  /** Drops every piece and seed recorded from `count` on: a call that threw or returned an error made them. */
  dropFrom(count) {
    for (const index of [...this.pieces.keys()]) if (index >= count) this.pieces.delete(index);
    for (const index of [...this.seeds.keys()]) if (index >= count) this.seeds.delete(index);
  }

  /** The round's outputs as the parts of its one filter call, split at this round's handles: an output with no handle is
   * the part `partForToolOutput` makes of it; a text output with handles is a pieces part, and in a JSON output each
   * string value holding a handle is a `Pieces` value. Text between handles is a text piece. Throws `toolRoundHandles`,
   * before anything is filtered or sent, when a recorded piece's handle is missing from the outputs or found twice, or a
   * handle of this round names no recorded piece (a dropped call's, or none), or sits in a JSON key, or is malformed. */
  parts(outputs) {
    const found = [];
    const parts = outputs.map((output) => {
      const part = partForToolOutput(output);
      if (typeof part.text === "string") {
        const split = this.split(part.text, found);
        return split === null ? part : { pieces: split };
      }
      return { json: this.splitting(part.json, found), structural: part.structural };
    });
    const unique = new Set(found);
    if (unique.size !== found.length || unique.size !== this.pieces.size || ![...unique].every((index) => this.pieces.has(index))) {
      throw new PrivacyFilterError("toolRoundHandles");
    }
    return parts;
  }

  record(piece) {
    const index = this.next;
    this.pieces.set(index, piece);
    this.next += 1;
    return this.handle(index);
  }

  /** `tree` with each string value that holds a handle replaced by its `Pieces` value. A handle in a key throws: a key
   * is never filtered. */
  splitting(tree, found) {
    if (typeof tree === "string") {
      const split = this.split(tree, found);
      return split === null ? tree : new Pieces(split);
    }
    if (Array.isArray(tree)) return tree.map((value) => this.splitting(value, found));
    if (isJSONObject(tree)) {
      const rebuilt = {};
      for (const key of sortedKeys(tree)) {
        if (this.split(key, found) !== null) throw new PrivacyFilterError("toolRoundHandles");
        rebuilt[key] = this.splitting(tree[key], found);
      }
      return rebuilt;
    }
    return tree;
  }

  /** `text` split at this round's handles into text pieces and the recorded pieces the handles name, each handle's index
   * added to `found`; null when `text` holds no handle of this round. */
  split(text, found) {
    const scalars = [...text];
    const result = [];
    let textStart = 0;
    let position = 0;
    while (position + this.opening.length <= scalars.length) {
      if (!this.opening.every((scalar, i) => scalars[position + i] === scalar)) {
        position += 1;
        continue;
      }
      // This round's nonce follows the delimiter: only a whole handle naming a recorded piece may be here.
      let end = position + this.opening.length;
      let digits = "";
      while (end < scalars.length && scalars[end] >= "0" && scalars[end] <= "9") {
        digits += scalars[end];
        end += 1;
      }
      const index = indexOf(digits);
      if (end >= scalars.length || scalars[end] !== this.closing || index === null || !this.pieces.has(index)) {
        throw new PrivacyFilterError("toolRoundHandles");
      }
      if (textStart < position) result.push({ text: scalars.slice(textStart, position).join("") });
      result.push(this.pieces.get(index));
      found.push(index);
      position = end + 1;
      textStart = position;
    }
    if (result.length === 0) return null;
    if (textStart < scalars.length) result.push({ text: scalars.slice(textStart).join("") });
    return result;
  }
}

/** The index `digits` spells as a handle writes it (no leading zero, at most 18 digits), or null. */
function indexOf(digits) {
  if (digits === "" || digits.length > MAX_INDEX_DIGITS || (digits !== "0" && digits.startsWith("0"))) return null;
  return Number(digits);
}
