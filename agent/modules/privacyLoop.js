/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// privacyLoop.js - one request chain's privacy filter and restore in the add-on's one send function
// (`sendChatCompletions`). Follows iOS TabMail/Services/AI/PrivacyToolLoop.swift (`PrivacyLoopScope`,
// `PrivacyToolLoop`) and the request-field lists of Shared/AI/PrivacyFilter/PrivacyExchange.swift
// (`PrivacyRequestFields`) and PrivacyJSONValues.swift (`PrivacyPackedFields`), with this add-on's own field names.
// The context lives in memory only: never stored, logged or sent.

import { PRIVACY_STORAGE_KEYS } from "../../chat/modules/privacySettings.js";
import { CONFIG_RESOURCE, decodeConfig, PrivacyFilterError } from "./privacyFilter/config.js";
import { PrivacyFilterChain } from "./privacyFilter/chain.js";
import { PrivacyFilterContext } from "./privacyFilter/context.js";
import { PrivacyEngine, PrivacyExchange } from "./privacyFilter/exchange.js";
import { isJSONObject } from "./privacyFilter/jsonValues.js";
import { PrivacyAnswerCheck } from "./privacyFilter/answerCheck.js";
import { encodedSorted, partStrings } from "./privacyFilter/parts.js";
import { placeholderKey } from "./privacyFilter/placeholder.js";
import { PrivacyCarried } from "./privacyFilter/restore.js";
import { PrivacyToolRound } from "./privacyFilter/toolRound.js";

/** The request flag's key: the request carries placeholders the backend's instruction explains. */
export const FLAG_KEY = "redacted_placeholders";

/** Message keys whose values are structure, never text: sent as given. `role` and `content` are read apart (a
 * `content` is text unless it names a prompt, `isPromptAlias`). The iOS names this add-on sends, then its own: a tool
 * round's ids and model-form calls (replayed as the model wrote them), and fixed words, numbers and flags. Every other
 * key is text. A test pins this set. */
export const STRUCTURAL_KEYS = new Set([
  "mode", "email_date", "email_day_of_week", "is_noreply_address", "has_unsubscribe_link", "recipient_status",
  "time_stamp", "current_time", "related_date",
  "tool_call_id", "tool_calls", "use_selection", "reminder_retention_days", "max_bullets", "action_compact_threshold",
  "action_compact_threshold_chars", "action_compact_only", "original_agent_action", "user_manual_tag", "prev_state",
]);

/** The user turns' prompt aliases; every `system_prompt_` name is one too. */
const USER_PROMPT_ALIASES = new Set(["chat_converse"]);
const SYSTEM_PROMPT_PREFIX = "system_prompt_";

/** Whether a message's `content` names a prompt the backend fills (structure, never touched). Any other content is
 * text, an earlier answer a chat resends, and is filtered. */
export function isPromptAlias(content) {
  return content.startsWith(SYSTEM_PROMPT_PREFIX) || USER_PROMPT_ALIASES.has(content);
}

/** Packed fields: a message key whose value is JSON text, with the keys inside it that are structure. Its other
 * string values are filtered where they sit and the JSON is encoded again (sorted keys). A reminder's structural keys are
 * the ones the backend's `formatRemindersJson` reads (`source`, `uniqueId`, `messageId`, `dueDate`) and the builders'
 * other fixed words, times, ids and flags; its texts (`content`, `instruction`, `rawLine`, `subject`, `from`,
 * `rfc822MessageId`, `labels`) are filtered. A recipient's `name` and `email` are both text. */
export const PACKED_FIELDS = Object.freeze({
  user_reminders_json: Object.freeze([
    "dueDate", "dueTime", "type", "source", "uniqueId", "messageId", "action", "kind", "hash", "enabled", "timezone",
    "scheduleDays", "scheduleDate", "scheduleTime",
  ]),
  recipients_json: Object.freeze([]),
});

/** Corrected texts (autocomplete, Thunderbird only): a message key whose text the answer gives back corrected, with the
 * key of its caret offset (UTF-16 units into the text). The caret is moved into the filtered text (the offset of the
 * same character, or the end of the placeholder covering it), and an answer whose placeholders, read in order, are not
 * exactly those of the sent text is refused (`correctionChanged`): a lost, repeated or swapped placeholder would
 * delete, repeat or move the user's value. */
export const CORRECTED_FIELDS = Object.freeze({ text_to_correct: "cursor_position" });

/** The marker on a send's `{ err }` when the privacy filter stopped it: a filter failure before any `fetch`, or an
 * answer holding a placeholder the request did not carry. It is returned, never thrown, so no retry resends it. */
export const PRIVACY_REFUSED = "privacy_refused";

/** The add-on's error result for a privacy stop. */
export function privacyRefusal(error) {
  return { err: `The privacy filter stopped this request (${error?.code ?? "failed"}).`, [PRIVACY_REFUSED]: true };
}

/** The queue jobs (a summary, an action vote) a privacy stop ended, for this process: each is sent at most once per
 * process, not again at every queue pass (as iOS `ActiveAIQueue.privacyRefusedJobs`). Keyed by the job's kind and
 * the queue item's key. Memory only. */
const refusedJobs = new Set();

export const privacyRefusedJobs = Object.freeze({
  has: (kind, key) => refusedJobs.has(`${kind}\n${key}`),
  add: (kind, key) => refusedJobs.add(`${kind}\n${key}`),
});

/** A `storage.onChanged` listener: turning AI back on forgets every refused job, so a summary or vote a privacy stop
 * ended is sent again (as iOS clears its set when AI is re-enabled). */
export function forgetPrivacyStopsOnAiReenabled(changes, area) {
  const change = changes?.[PRIVACY_STORAGE_KEYS.optOutAllAi];
  if (area === "local" && change && change.oldValue === true && change.newValue !== true) refusedJobs.clear();
}

/** Test-only: forget every refused job, as a new process does. */
export function _resetPrivacyRefusedJobs() {
  refusedJobs.clear();
}

let bundled = null;

/** The engine on the bundled config, read once. A config that cannot be read fails every request. */
export function bundledEngine() {
  bundled ??= (async () => {
    const response = await fetch(browser.runtime.getURL(`agent/modules/privacyFilter/${CONFIG_RESOURCE}`));
    const decoded = decodeConfig(await response.text());
    if (!decoded.ok) throw decoded.error;
    return new PrivacyEngine(decoded.config);
  })();
  return bundled;
}

/** Where a chain's context comes from, and how its requests are flagged. A single request (a summary, an action vote,
 * the BYOK check) owns a fresh context and is flagged only when it carries a placeholder. */
export const PrivacyLoopScope = Object.freeze({
  single: (engine) => Object.freeze({ engine, context: new PrivacyFilterContext(engine.config), flagsEveryRequest: false }),
});

/** A single request's loop on the bundled engine: a fresh context, flagged only when it carries a placeholder. */
export async function singleLoop(reader, options = {}) {
  return new PrivacyToolLoop(reader, PrivacyLoopScope.single(await bundledEngine()), options);
}

/** One request chain's filter and restore. The request's own texts are filtered once, in the first round; every
 * re-entry of the send (a retry, a 429 or re-auth resend, a later tool round) sends the held first round in their
 * place, after the chain's check. The answer and the texts the UI shows from the stream are restored against every
 * placeholder the chain carried. `projection` is the caller's own step on a text answer (`sendChat`'s normalize), whose
 * result is checked too. */
export class PrivacyToolLoop {
  constructor(reader, scope, { projection = null } = {}) {
    this.reader = reader;
    this.scope = scope;
    this.projection = projection;
    this.context = scope.context;
    this.chain = null;
    this.held = null;
    this.written = new Map();
    this.carried = new PrivacyCarried([], this.context);
    // The placeholders of the sent corrected text, in order, when the request has one.
    this.corrected = null;
  }

  /** Whether the first round was filtered: a request this loop is given again is a resent one. */
  get started() {
    return this.chain !== null;
  }

  /** Whether the chain's requests carry the flag: every one of a continuing scope, else one with a placeholder. */
  get flagged() {
    return this.scope.flagsEveryRequest || this.written.size > 0;
  }

  /** The payload to send: the first round filtered, or, once started, the held first round after the chain's check.
   * A started chain given messages other than round one's fails closed. Never changes `payload`. Throws a
   * `PrivacyFilterError`, and nothing is sent. */
  prepare(payload) {
    if (this.started) {
      if (JSON.stringify(payload.messages) !== this.held.input) throw new PrivacyFilterError("startedChainChanged");
      this.chain.check();
      return { ...payload, messages: this.held.messages };
    }
    const { slots, parts } = slotsOf(payload.messages);
    const chain = new PrivacyFilterChain(this.scope.engine.filter, this.context, parts);
    const messages = messagesWith(payload.messages, slots, chain.first.parts);
    this.corrected = correctedField(payload.messages, messages, slots, parts, chain.first.filtered);
    this.chain = chain;
    this.held = { input: JSON.stringify(payload.messages), messages };
    this.record(chain.first.filtered.written);
    return { ...payload, messages };
  }

  /** The chain's final answer with its real values back, when the chain was flagged; an unflagged answer is read as
   * today. `assistant` read as text and `refined_kb` must resolve, or this throws `unresolvedAnswer`; an answer a JSON
   * reader reads is only checked here and restored after the reader's own decode (`restoredAnswer`). The texts no
   * caller relies on (`thinking`, `error`, `error_detail`) are restored for display and dropped when unresolved. */
  restored(data) {
    if (!this.flagged) return data;
    const restore = this.scope.engine.restore;
    const out = { ...data };
    if (typeof data.assistant === "string") {
      // A JSON answer is checked with a token its end cuts dropped, as a text answer is: one the reader cannot decode is
      // restored as text after `sendChat`'s own step, so a cut answer keeps what the reader reads today.
      if (this.reader.kind === "json") restore.requireResolved([restore.trimCutToken(data.assistant, this.carried.placeholders)], this.carried);
      else {
        if (this.corrected !== null && !samePlaceholders(data.assistant, this.corrected, this.carried.placeholders)) {
          throw new PrivacyFilterError("correctionChanged");
        }
        out.assistant = restore.restoreText(data.assistant, this.carried, this.projection);
      }
    }
    if (typeof data.refined_kb === "string") out.refined_kb = restore.restoreText(data.refined_kb, this.carried);
    for (const key of ["thinking", "error", "error_detail"]) {
      if (typeof data[key] !== "string") continue;
      const shown = this.shown(data[key]);
      if (shown === null) delete out[key];
      else out[key] = shown;
    }
    return out;
  }

  /** A new recorder for a tool round, on the scope's config: each call of the round gets it on its `options`
   * (`privacyRound`), and a tool that cuts a text records it there and writes the handle it gets back. */
  recorder() {
    return new PrivacyToolRound(this.scope.engine.config);
  }

  /** A tool call ready to run: `{ call }`, the call with its arguments as the tool uses them, or `{ refused }`, the result
   * the model gets in its place (the call is not run). A flagged chain's call goes through `PrivacyToolCall`: every
   * string argument restored on a copy, and the arguments a tool sends on to a third party kept as the model wrote them;
   * empty argument text is the empty object, as the backend reads it. An unflagged chain's call runs as written. The
   * call as written stays in the conversation state the backend replays. */
  preparedCall(call) {
    if (!this.flagged) return { call };
    const name = call?.function?.name;
    const text = typeof call?.function?.arguments === "string" ? call.function.arguments : "";
    const toolCalls = this.scope.engine.toolCalls;
    const prepared = toolCalls.prepare(name, text.trim() === "" ? "{}" : text, this.carried);
    if (prepared.refused) return { refused: toolCalls.result(prepared.refused) };
    // The run copy carries both forms: the restored arguments for the device's uses (matching the user's own data, the
    // activity label), and beside them the model form of each argument the tool forwards to a third party.
    const run = { ...call, function: { ...call.function, arguments: JSON.stringify(prepared.run.arguments) } };
    return { call: { ...run, forwardedArguments: prepared.run.forwarded } };
  }

  /** One later round: the round's outputs, after the ID translator, split at `recorder`'s handles and filtered in one
   * call, then the chain's check. Returns each output as the model reads it. An output that is a JSON string (the
   * headless executor encodes a tool's text result as one) is read as its text and encoded again. Throws, and nothing of
   * the round is sent, on a handle that is missing, repeated or names no piece (`toolRoundHandles`), or a bare earlier
   * value (`frozenPrefix`). */
  round(outputs, recorder) {
    const quoted = outputs.map(isJSONString);
    const parts = recorder.parts(outputs.map((output, i) => (quoted[i] ? JSON.parse(output) : output)));
    const result = this.chain.roundParts(parts);
    this.record(result.filtered.written);
    return result.outputs.map((output, i) => (quoted[i] ? JSON.stringify(output) : output));
  }

  /** A JSON reader's answer, as `sendChat` hands it over after its own step: each decoded string restored and the tree
   * encoded again; an answer the reader cannot decode is restored as text. Unflagged, the answer as given. Throws
   * `unresolvedAnswer`. */
  restoredAnswer(answer) {
    if (!this.flagged) return answer;
    const { engine } = this.scope;
    return PrivacyExchange.restoreAnswer(answer, this.reader, engine, this.carried)
      ?? engine.restore.restoreText(answer, this.carried);
  }

  /** A text the UI shows from the stream restored, or null when it holds an unresolved match: it is dropped, not
   * shown. Unflagged, or not a string, it is shown as given. */
  shown(text) {
    if (typeof text !== "string" || !this.flagged) return text;
    try {
      return this.scope.engine.restore.restoreText(text, this.carried);
    } catch {
      return null;
    }
  }

  /** A stream event's data with the texts the UI shows restored (`shown`); one that does not resolve is left out. */
  shownEvent(data) {
    if (!isJSONObject(data)) return data;
    const out = { ...data };
    for (const key of ["display_label", "error"]) {
      if (!(key in data)) continue;
      const shown = this.shown(data[key]);
      if (shown === null) delete out[key];
      else out[key] = shown;
    }
    return out;
  }

  record(written) {
    for (const placeholder of written) this.written.set(placeholderKey(placeholder), placeholder);
    this.carried = new PrivacyCarried([...this.written.values()], this.context);
  }
}

/** Whether `output` is JSON text holding one string. */
function isJSONString(output) {
  try {
    return typeof JSON.parse(output) === "string";
  } catch {
    return false;
  }
}

/** Where each filtered text of `messages` sits (`{ message, key }`, a null key for `content`), and the texts as the
 * first round's parts: each `content` that is not a prompt alias, each string value under a key that is not
 * structural, and each packed field's values outside its structural keys (an empty one passes unchanged; one that is
 * not a JSON array or object throws `packedField`), and each array or object value's strings (a compose edit's
 * `related_to` list), kept in its shape. Keys are read in sorted order, so tags are drawn in iOS's order. Numbers,
 * booleans, null and undefined pass unchanged; any other value could hold text no slot reads: it throws
 * `unfilteredField`. */
function slotsOf(messages) {
  const slots = [];
  const parts = [];
  messages.forEach((message, index) => {
    const { role, content } = message;
    if (typeof content !== "string") throw new PrivacyFilterError("unfilteredField");
    // An earlier answer the request resends is text whatever it starts with; only another role names a prompt.
    if (role === "assistant" || !isPromptAlias(content)) {
      slots.push({ message: index, key: null });
      parts.push({ text: content });
    }
    for (const key of Object.keys(message).sort()) {
      if (key === "role" || key === "content" || STRUCTURAL_KEYS.has(key)) continue;
      const value = message[key];
      if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean") continue;
      if (Array.isArray(value) || isJSONObject(value)) {
        slots.push({ message: index, key, tree: true });
        parts.push({ json: value, structural: [] });
        continue;
      }
      if (typeof value !== "string") throw new PrivacyFilterError("unfilteredField");
      if (Object.hasOwn(PACKED_FIELDS, key)) {
        if (value === "") continue;
        let tree;
        try {
          tree = JSON.parse(value);
        } catch {
          throw new PrivacyFilterError("packedField");
        }
        if (!Array.isArray(tree) && !isJSONObject(tree)) throw new PrivacyFilterError("packedField");
        slots.push({ message: index, key });
        parts.push({ json: tree, structural: PACKED_FIELDS[key] });
      } else {
        slots.push({ message: index, key });
        parts.push({ text: value });
      }
    }
  });
  return { slots, parts };
}

/** The sent corrected text's placeholders in order (`CORRECTED_FIELDS`), with its caret moved into the filtered text in
 * `sent` (the request's new message objects), or null when the request has no corrected text. */
function correctedField(given, sent, slots, parts, filtered) {
  let corrected = null;
  let index = 0;
  slots.forEach((slot, i) => {
    const caretKey = slot.key === null ? undefined : CORRECTED_FIELDS[slot.key];
    if (caretKey !== undefined) {
      const caret = given[slot.message][caretKey];
      if (typeof caret === "number") sent[slot.message][caretKey] = filtered.offsets[index].filteredOffset(caret);
      corrected = placeholdersIn(filtered.texts[index], filtered.written);
    }
    index += partStrings(parts[i]).length;
  });
  return corrected;
}

/** The keys of the carried placeholders `text` holds, in order. */
function placeholdersIn(text, carried) {
  return PrivacyAnswerCheck.exactMatches(text, carried).map((match) => placeholderKey(match.placeholder));
}

/** Whether `answer` holds exactly the `expected` placeholders, in order. */
function samePlaceholders(answer, expected, carried) {
  const found = placeholdersIn(answer, carried);
  return found.length === expected.length && found.every((key, i) => key === expected[i]);
}

/** New message objects with each slot's value replaced by its filtered part: a text, a tree kept as a tree, or a packed
 * field encoded again (sorted keys). The given messages are not changed. */
function messagesWith(messages, slots, filtered) {
  const out = messages.map((message) => ({ ...message }));
  slots.forEach((slot, i) => {
    const part = filtered[i];
    let value;
    if (typeof part.text === "string") value = part.text;
    else value = slot.tree ? part.json : encodedSorted(part.json);
    out[slot.message][slot.key ?? "content"] = value;
  });
  return out;
}
