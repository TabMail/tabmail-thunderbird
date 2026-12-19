/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// toolCall.js - prepares a tool call of a flagged request for dispatch. The model wrote the call with the request's
// placeholders; the call runs with every string argument restored, on a copy, while the call as written stays the one
// replayed to the model. A call is refused instead, with a fixed result that never repeats the argument, when:
// - its arguments are not a JSON object (never run with empty arguments in their place);
// - a link it would open on the device holds a placeholder of any kind (a hidden link is never fetched);
// - an argument that names one thing it sends to a third party holds a placeholder;
// - any argument holds a placeholder the request did not carry, or an altered one (the restore's check).
// A refusal stops only this call; the round goes on.
// Follows iOS Shared/AI/PrivacyFilter/PrivacyToolCall.swift.

import { isJSONObject, jsonStrings } from "./jsonValues.js";
import { PrivacyRestore } from "./restore.js";

/** The refusals, each named as its result in the config's `toolCalls.results`. */
export const TOOL_CALL_REFUSALS = Object.freeze(["undecodable", "privateLink", "privateName", "unavailable"]);

/** `rule[tool]` when the rule lists the tool: an own key only, so a tool named like an object property lists nothing. */
function listed(rule, tool) {
  return Object.hasOwn(rule, tool) ? rule[tool] : [];
}

export class PrivacyToolCall {
  constructor(config) {
    this.restore = new PrivacyRestore(config);
    this.rules = config.toolCalls;
  }

  /** Prepares `tool`'s call, whose arguments the model wrote as the JSON text `argumentsText`, against the placeholders
   * the request chain carried (a `PrivacyCarried`). Gives `{ run: { arguments, forwarded } }`, where `arguments` holds
   * every argument with its string values restored (what the tool uses on the device) and `forwarded` this tool's
   * model-form arguments (the config's `modelFormArguments`: free text a third party gets, a text the tool stores, a
   * search's ids), as the model wrote them; or `{ refused }`, one of
   * `TOOL_CALL_REFUSALS`. */
  prepare(tool, argumentsText, carried) {
    let modelForm;
    try {
      modelForm = JSON.parse(argumentsText);
    } catch {
      return { refused: "undecodable" };
    }
    if (!isJSONObject(modelForm)) return { refused: "undecodable" };
    // Before any restore: a refused argument is never filled.
    if (this.holdsPlaceholder(modelForm, listed(this.rules.deviceURLArguments, tool), carried)) return { refused: "privateLink" };
    if (this.holdsPlaceholder(modelForm, listed(this.rules.nameArguments, tool), carried)) return { refused: "privateName" };
    let restored;
    try {
      restored = this.restore.restoreJSON(modelForm, argumentsText, carried);
    } catch {
      return { refused: "unavailable" };
    }
    const forwardedKeys = new Set(listed(this.rules.modelFormArguments, tool));
    const forwarded = Object.fromEntries(Object.keys(modelForm).filter((key) => forwardedKeys.has(key)).map((key) => [key, modelForm[key]]));
    return { run: { arguments: restored, forwarded } };
  }

  /** The tool result a refused call returns to the model. */
  result(refusal) {
    return this.rules.results[refusal];
  }

  /** Whether any string inside one of `keys`' values holds a placeholder of any kind: a carried one, an issued id in any
   * form, a token-shaped run or an id-dropped link. */
  holdsPlaceholder(argumentsObject, keys, carried) {
    return keys.some((key) => Object.hasOwn(argumentsObject, key)
      && jsonStrings(argumentsObject[key], new Set()).some((string) => this.restore.check.isUnresolved(string, [], carried.issuedIds)));
  }
}
