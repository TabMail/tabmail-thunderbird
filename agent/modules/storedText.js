/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// storedText.js - stored AI text, read back and (for a line the user types) written. Stored AI text (summaries, cached replies, the active precompose, chat
// turns) is kept encoded, each hidden value as its keyed id, with its own entries in the record's `values` field
// (privacyFilter/encoded.js). Its accessors return it as stored, so a missed screen shows an id (visible, never a leak):
// - a screen or an action (a draft, a banner, a tooltip) decodes it here, from the record's own `values`;
// - a request sends it as an `EncodedText` (`encodedText`), so its own ids are carried and a bare value is hidden again.
// The readers fence (test/storedTextReaders.test.js) holds every reader to one of the two. `values` hold real values:
// a decoded copy never keeps them, and neither is logged.

import { bundledEngine, decodeStored, storedDecoder, storedIdPattern } from "./privacyLoop.js";
import { keyedId } from "./privacyFilter/keyedId.js";
import { EncodedText, readValues } from "./privacyFilter/encoded.js";
import { PrivacyFilterError } from "./privacyFilter/config.js";
import { idKey, placeholderText } from "./privacyFilter/placeholder.js";
import { exactAddresses } from "./markdownLinks.js";

/** A stored text, with the record's `values`, as a request sends it: its own ids carried. */
export function encodedText(text, values) {
  return new EncodedText(typeof text === "string" ? text : "", values);
}

/** A line the user typed into a stored AI text (the knowledge base, the rules), as it is stored: { text, values }. `held`
 * are the field's entries and `heldText` its stored text, whose tokens give each held id's spelling (a link's site).
 * The request filter reads the line as a send would, with the field beside it, so it hides each held value whole (a
 * held link only when its own rules hide it again: the filter does not search for known links) as well as what it
 * detects, under this account's key. Then a value the field holds takes the id it has there, even one issued under
 * another key. A value with no cue that the field does not hold stays as typed and is found when sent.
 * `values`: the entries of the ids the stored line holds. Signed out (no key) the line is stored as typed: no request
 * reads it, and a later send detects it again. */
export async function encodedTyped(line, heldText, held) {
  let engine;
  try {
    engine = await bundledEngine();
  } catch (e) {
    if (e?.code === "noKey") return { text: line, values: [] };
    throw e;
  }
  const spelling = new Map(engine.patterns.tokens(heldText).map((token) => [idKey(token.kind, token.id), placeholderText(token)]));
  const heldKey = (entry) => idKey(entry.kind, entry.id.toLowerCase());
  // Only entries whose id the field text shows can lend it: the others have no spelling to write.
  const byValue = new Map();
  for (const entry of readValues(held)) if (spelling.has(heldKey(entry)) && !byValue.has(entry.value)) byValue.set(entry.value, entry);
  const context = engine.newContext();
  const filtered = engine.filter.filterTexts([line, encodedText(heldText, held)], context).texts[0];
  const found = new Map(engine.contextValues([filtered], context).map((entry) => [idKey(entry.kind, entry.id), entry]));
  const values = new Map();
  const text = filtered.replace(engine.patterns.token, (token, kind, id) => {
    const entry = found.get(idKey(kind, id.toLowerCase()));
    if (entry === undefined) return token;
    const holder = byValue.get(entry.value);
    if (holder === undefined) {
      values.set(idKey(entry.kind, entry.id), entry);
      return token;
    }
    values.set(heldKey(holder), holder);
    return spelling.get(heldKey(holder));
  });
  return { text, values: [...values.values()] };
}

/** A stored text, with the record's `values`, as a tool writes it into its result: through the round's privacy recorder
 * (`recorder`, `options.privacyRound.recorder`), which returns the handle to write in its place, so its own ids are
 * carried. A text with no entries is fresh text, written as it is. One with entries and no recorder fails closed. */
export function storedPiece(recorder, text, values) {
  if (typeof text !== "string" || text === "" || readValues(values).length === 0) return text;
  if (!recorder) throw new PrivacyFilterError("noRecorder");
  return recorder.encoded(text, values);
}

/** A stored text as a screen shows it or an action uses it. A non-string, or a text with no entries, is returned as it
 * is. */
export async function decodedText(text, values) {
  if (typeof text !== "string" || readValues(values).length === 0) return text;
  return decodeStored(text, values);
}

/** `text` with the brackets of each stored id as `_`, at the same length: for the link reader, which takes no brackets
 * in a link's words. An id with `(` right after it is itself a link's words and keeps them. */
export async function withPlainIds(text) {
  const pattern = await storedIdPattern();
  return text.replace(pattern, (id, ...match) => (text[match.at(-2) + id.length] === "(" ? id : `_${id.slice(1, -1)}_`));
}

/** A summary (as `getSummary` returns it, with its `values`) as a screen shows it: blurb, detailed summary, todos and
 * reminder text decoded, each address as the email has it (`exactAddresses`), and no `values`. Null stays null. */
export async function decodedSummary(summary) {
  if (!summary) return summary;
  const { values, ...shown } = summary;
  const read = async (text) => exactAddresses(await decodedText(text, values), { inMarkdownLinks: false });
  for (const field of ["blurb", "detailed", "todos"]) shown[field] = await read(summary[field]);
  if (summary.reminder && typeof summary.reminder === "object") {
    shown.reminder = { ...summary.reminder, content: await read(summary.reminder.content) };
  }
  return shown;
}

/** A tool's argument `name` as it stores it, { text, values }: on a flagged call (`options.forwardedArguments` set), the
 * model's own form, its ids in place, with the round context's entries for them (`options.privacyRound.values`); on an
 * unflagged call, `restored` (the call as written: nothing in it was hidden), with no entries. A flagged call without
 * the model form or its round fails closed (PrivacyFilterError). */
export function storedArgument(options, name, restored) {
  const forwarded = options?.forwardedArguments;
  if (forwarded === undefined) return { text: restored, values: [] };
  const text = forwarded[name];
  if (typeof text !== "string") throw new PrivacyFilterError("noModelForm");
  if (!options.privacyRound) throw new PrivacyFilterError("noRecorder");
  return { text, values: options.privacyRound.values([text]) };
}

// Characters nobody sees: the marks that turn the reading direction of the text after them, and the tag characters. The
// joiners and the marks inside a right-to-left word stay.
const UNSEEN = /[\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}]/gu;
const LINE_BREAK = /\r\n|[\p{Cc}\p{Zl}\p{Zp}]/gu;

/** A chat tool's text as one line: each line break or other control character one space, unseen characters gone. */
export function oneLine(text) {
  return text.replace(UNSEEN, "").replace(LINE_BREAK, " ").trim();
}

/** A tool's finished knowledge-base entry as it is stored, { text, values }: one line, also once its ids are decoded. A
 * hidden value that spans lines is written out on the line in place of its id; the request filter hides it again when
 * the entry is sent. */
export async function entryLine(text, values) {
  const spansLines = ({ value }) => value.search(LINE_BREAK) !== -1;
  const spanning = values.filter(spansLines);
  return { text: oneLine(await decodedText(text, spanning)), values: values.filter((entry) => !spansLines(entry)) };
}

/** `decodedText` as a function, for a caller that matches many lines at once (an action patch against the stored rules):
 * `(text) => text as a person reads it`, each id with an entry in `values` decoded. With no entries a text reads as it is. */
export async function decoderFor(values) {
  if (readValues(values).length === 0) return (text) => text;
  return storedDecoder(values);
}

/** `lines` of a stored text, each decoded with the text's `values`, in order: what a lookup by the user's or the
 * model's restored words matches, on lines stored before or after encoding alike. */
export function decodedLines(lines, values) {
  return Promise.all(lines.map((line) => decodedText(line, values)));
}

/** The ids standing in a model's search `query` as written (its model form, `options.forwardedArguments`), lower case,
 * each once: a search ORs them into its words (the search helper's `ids`), as it does a user's `searchIds`, so it finds
 * the stored texts that hold a value as its id and the ones that hold it plain. */
export async function modelFormIds(query) {
  return [...new Set((await bundledEngine()).patterns.tokens(query).map(({ id }) => id))];
}

/** The keyed ids a user's search `query` may stand under in stored AI text: the whole query's and each word's, under every
 * kind, so a search of a value also finds the stored texts that hold it as an id (the search helper ORs them into its
 * keyword search). Signed out (no key) there are none: the search runs on its words alone. */
export async function searchIds(query) {
  let engine;
  try {
    engine = await bundledEngine();
  } catch (e) {
    if (e?.code === "noKey") return [];
    throw e;
  }
  const whole = query.trim();
  const values = new Set([whole, ...whole.split(/\s+/)].filter((value) => value !== ""));
  return [...new Set([...values].flatMap((value) => engine.config.kinds.map((kind) => keyedId(engine.key, kind, value, engine.config.id))))];
}
