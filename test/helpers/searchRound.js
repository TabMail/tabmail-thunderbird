/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// searchRound.js - a search tool run on a tool round's privacy recorder, as the chat loops run it.

import { PrivacyToolRound } from "../../agent/modules/privacyFilter/toolRound.js";
import { config } from "./privacyFilter.js";

/** `value` with each of `round`'s handles replaced by the excerpt (or cut text) it recorded: what the model reads when
 * the filter changes nothing. Strings in arrays and objects are replaced too. */
export function shownThrough(round, value) {
  if (typeof value === "string") {
    const handle = new RegExp(`${round.format.handleOpen}${round.nonce}(\\d+)${round.format.handleClose}`, "gu");
    return value.replace(handle, (_, index) => {
      const piece = round.pieces.get(Number(index));
      return piece.excerpt ?? piece.cut;
    });
  }
  if (Array.isArray(value)) return value.map((item) => shownThrough(round, item));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shownThrough(round, item)]));
  }
  return value;
}

/** `run(args, options)` on a fresh round's recorder (in the round's scope, `privacyRound.recorder`); returns the result as `shownThrough` gives it, and the round. */
export async function runOnRound(run, args, options = {}) {
  const round = new PrivacyToolRound(config);
  const result = await run(args, { ...options, privacyRound: { recorder: round } });
  return { result: shownThrough(round, result), round };
}
