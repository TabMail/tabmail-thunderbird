/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// kbEntry.js: an entry a chat tool adds to the knowledge base, told from one that is already there.

import { applyKBPatch } from "../../agent/modules/patchApplier.js";
import { readValues } from "../../agent/modules/privacyFilter/encoded.js";
import { decoderFor, oneLine } from "../../agent/modules/storedText.js";
import { normalizeUnicode } from "../../agent/modules/utils.js";

/** The knowledge base (`text` with its `values`) with a tool's finished `entry` in it: { isNew, edit }, `edit` as `editText`
 * takes it. An entry already there, written the same or reading the same, makes no new line: its line stays as it is
 * and takes the hidden values it lacks (one that reached this computer without them), and `edit` is null when it lacks
 * none. Read, letter case counts, and a hidden value is compared exactly: a corrected password is another one. Null when the entry can't be added. */
export async function withEntry(entry, text, values) {
  const updated = applyKBPatch(text, `ADD\n${entry.text}`);
  if (updated === null) return null;
  const all = [...values, ...entry.values];
  const decode = await decoderFor(all);
  const read = (line) => oneLine(decode(normalizeUnicode(line))).replace(/\.$/, "");
  const wanted = read(updated.split("\n").at(-1));
  const isThere = updated === text || text.split("\n").some((line) => read(line) === wanted);
  if (!isThere) return { isNew: true, edit: { save: updated, values: all } };
  const held = readValues(values);
  const lacks = readValues(entry.values).some(({ kind, id }) => text.toLowerCase().includes(id)
    && !held.some((value) => value.kind === kind && value.id === id));
  return { isNew: false, edit: lacks ? { save: text, values: all } : null };
}
