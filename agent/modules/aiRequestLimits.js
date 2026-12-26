/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The limits the add-on's automatic AI requests obey, wherever they are sent from (#552; the iPhone app's
// AIRequestLimits). An automatic request is one the message queue sends; every other request is one the user started,
// which is always sent and shows its own error.
//
// - The user's own key was rejected by its provider: no automatic request that runs on it is sent, until the key or the
//   model changes, a good answer comes with it, or a connectivity test passes. The other key's requests go on (#653).
// - The user's own key is limited by its provider, or out of credit: no automatic request is sent with it before the wait
//   the provider named has passed, or, when it named none, a wait that doubles. Then one goes first; the others follow
//   once the provider has answered with that key. The wait belongs to the provider, model and key, so another one is
//   never held. The backend picks the tier, and so the key, by the prompt.
// - The backend answered 429: no automatic request is sent before the time it asked for has passed.
// - An answer came but could not be read (#658): no automatic request asks for that part of that email again, until the next
//   start, another provider, model or key for it, AI turned on again, or the user's own request for it.
//
// Kept in storage.session: in memory only, shared by the add-on's pages, and kept while the background sleeps. A
// key is kept as a digest, never as the key.

import { TIERS } from "./byokStorage.js";
import { PRIVACY_STORAGE_KEYS } from "../../chat/modules/privacySettings.js";
import { SETTINGS } from "./config.js";
import { log } from "./utils.js";

/** The backend's code for a key its provider refused. */
export const KEY_REJECTED = "byok_key_rejected";
/** The backend's code for a key its provider limits, or that is out of credit. */
export const KEY_LIMITED = "byok_rate_limited";

const REJECTED_PREFIX = "aiRequestLimits.rejected.";
/** `{ until, since, unnamedWaits }` per key: when its wait ends, when the newest one began, how many in a row had no time. */
const LIMITED_PREFIX = "aiRequestLimits.limited.";
const UNREADABLE_PREFIX = "aiRequestLimits.unreadable.";
const RATE_LIMITED_UNTIL = "aiRequestLimits.rateLimitedUntil";

/** The tier the backend runs an automatic prompt on (`byok_tier` in its systemPromptTiers.json): this one, else background. */
const INTERACTIVE_PROMPT = "system_prompt_compose";

/** The keys whose one request that goes first after a wait is out. Only the background page sends automatic requests, and
 * with that page both the request and its mark end. */
const trying = new Set();

/** Whether a `storage.session` change touches the rejected keys. */
export const touchesRejectedKeys = (changes) => Object.keys(changes).some((k) => k.startsWith(REJECTED_PREFIX));

/** A tier's provider, model and key as a digest: one storage key each, so two pages never overwrite each other's. */
async function digestOf({ provider, model, api_key }) {
  const bytes = new TextEncoder().encode([provider, model, api_key].join("\0"));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}
const rejectedKeyName = async (tier) => REJECTED_PREFIX + (await digestOf(tier));
const limitedKeyName = async (tier) => LIMITED_PREFIX + (await digestOf(tier));
const stored = async (name) => (await browser.storage.session.get(name))[name];

/** The tier whose key an automatic request for `prompt` runs on. */
export const tierOf = (prompt) => (prompt === INTERACTIVE_PROMPT ? "interactive" : "background");

const tiersOf = (byok) => TIERS.map(({ wire }) => byok?.[wire]).filter(Boolean);

/**
 * Records the answer to a request that carried `byok` and was sent at `sentAt`. A rejection or a limit marks the tier the
 * answer names, or every tier carried when it names none; an answer without an error clears the marks of the tier it
 * names, a limit's only when it was sent after the wait began.
 */
export async function noteAnswer(answer, byok, sentAt) {
  const named = byok?.[answer?.byok_tier];
  if (answer?.error_code === KEY_REJECTED) {
    const names = await Promise.all((named ? [named] : tiersOf(byok)).map(rejectedKeyName));
    await browser.storage.session.set(Object.fromEntries(names.map((name) => [name, true])));
    log("[AILimits] The user's own key was rejected: the automatic AI requests that run on it are held");
  } else if (answer?.error_code === KEY_LIMITED) {
    for (const tier of named ? [named] : tiersOf(byok)) await noteKeyLimited(await limitedKeyName(tier), answer.retry_after_seconds);
  } else if (named && !answer.error && !answer.error_code) {
    await browser.storage.session.remove(await rejectedKeyName(named));
    const name = await limitedKeyName(named);
    if ((await stored(name))?.since <= sentAt) await browser.storage.session.remove(name);
  }
}

/** The provider limits a key and asked for `seconds`, or named no time. */
async function noteKeyLimited(name, seconds) {
  const { ownKeyFirstWaitSeconds, ownKeyMaxWaitSeconds } = SETTINGS.aiRequestLimits;
  const limit = (await stored(name)) ?? { until: 0, unnamedWaits: 0 };
  const now = Date.now();
  if (seconds > 0) {
    limit.until = Math.max(limit.until, now + seconds * 1000);
  } else if (limit.until <= now) { // answers that come during a wait belong to requests sent before it: together one refusal
    limit.until = now + Math.min(ownKeyFirstWaitSeconds * 2 ** limit.unnamedWaits, ownKeyMaxWaitSeconds) * 1000;
    limit.unnamedWaits++;
  }
  await browser.storage.session.set({ [name]: { ...limit, since: now } });
  log(`[AILimits] The user's own key is limited by its provider: automatic AI requests wait ${Math.round((limit.until - now) / 1000)}s`);
}

/**
 * Lets an automatic request for `prompt` go out with `byok`, or returns null while its key is a rejected one or waits for
 * the provider. Else returns what the request calls when it is over, however it ends: it may be the one that goes first.
 */
export async function takeKeyTurn(prompt, byok) {
  const tier = byok?.[tierOf(prompt)];
  if (tier && (await isRejected(tier))) return null;
  const name = tier && (await limitedKeyName(tier));
  const limit = name && (await stored(name));
  if (!limit) return () => {};
  if (limit.until > Date.now() || trying.has(name)) return null;
  trying.add(name);
  return () => trying.delete(name);
}

const isRejected = async (tier) => !!(await stored(await rejectedKeyName(tier)));

/** The tiers whose key in `byok` its provider rejected. */
export async function rejectedTiers(byok) {
  const rejected = await Promise.all(TIERS.map(async ({ wire }) => byok?.[wire] && isRejected(byok[wire])));
  return TIERS.filter((_, i) => rejected[i]).map(({ wire }) => wire);
}

/** The tiers no automatic request is sent on with `byok`: their key was rejected, or waits for its provider. */
export async function heldTiers(byok) {
  const rejected = await rejectedTiers(byok);
  const limits = await Promise.all(TIERS.map(async ({ wire }) => byok?.[wire] && stored(await limitedKeyName(byok[wire]))));
  return TIERS.filter(({ wire }, i) => rejected.includes(wire) || limits[i]?.until > Date.now()).map(({ wire }) => wire);
}

/** A connectivity test passed: every key is tried again. */
export async function clearRejectedKeys() {
  await clearMarks(REJECTED_PREFIX);
}

/** One part of one email, as asked for by `prompt` with `byok`; `key` is the email's own (`getUniqueMessageKey`), as in the caches. */
async function unreadableName({ prompt, key, byok }) {
  const tier = byok?.[tierOf(prompt)];
  return `${UNREADABLE_PREFIX}${prompt}.${tier ? await digestOf(tier) : ""}.${key}`;
}

/** The parts that stay ended while `byok` is used, each as `<prompt>.<the email's key>`. */
export async function endedParts(byok) {
  const digests = Object.fromEntries(await Promise.all(TIERS.map(async ({ wire }) => [wire, byok?.[wire] ? await digestOf(byok[wire]) : ""])));
  return Object.keys(await browser.storage.session.get(null)).filter((name) => name.startsWith(UNREADABLE_PREFIX)).flatMap((name) => {
    const [prompt, digest] = name.slice(UNREADABLE_PREFIX.length).split(".", 2);
    return digest === digests[tierOf(prompt)] ? [`${prompt}.${name.slice(UNREADABLE_PREFIX.length + prompt.length + digest.length + 2)}`] : [];
  });
}

/** The user asks for the email with this key anew: what ended its parts is forgotten. */
export async function forgetUnreadable(key) {
  await clearMarks(UNREADABLE_PREFIX, `.${key}`);
}

/**
 * Whether an answer that could not be read ended the part `ask` is about, so its `job` sends nothing for it. A request the
 * user started forgets that, and its job then sends one.
 * @param {{prompt: string, key: string, byok: Object|null, job: Object|null}} ask
 */
export async function endedUnreadable(ask) {
  const { prompt, job } = ask;
  if (job?.unreadable.has(prompt)) return true;
  const name = await unreadableName(ask);
  if (!job?.automatic) {
    await browser.storage.session.remove(name);
    return false;
  }
  if (!(await stored(name))) return false;
  job.unreadable.add(prompt);
  return true;
}

/** None of `answers` to `ask` could be read. It ends the part only when they all came: an error, a limit, a rejected key, a
 * lost connection or a privacy stop is no answer, and keeps its own wait. */
export async function noteUnreadable(ask, ...answers) {
  if (!answers.every((answer) => answer && !answer.err && !answer.error_code)) return;
  ask.job?.unreadable.add(ask.prompt);
  await browser.storage.session.set({ [await unreadableName(ask)]: true });
  log(`[AILimits] An answer to ${ask.prompt} could not be read: no automatic request asks for it again`);
}

/** A `storage.onChanged` listener: turning AI on again forgets every answer that could not be read. */
export async function forgetUnreadableOnAiReenabled(changes, area) {
  const change = changes?.[PRIVACY_STORAGE_KEYS.optOutAllAi];
  if (area === "local" && change?.oldValue === true && change.newValue !== true) await clearMarks(UNREADABLE_PREFIX);
}

async function clearMarks(prefix, end = "") {
  const names = Object.keys(await browser.storage.session.get(null)).filter((k) => k.startsWith(prefix) && k.endsWith(end));
  if (names.length > 0) await browser.storage.session.remove(names);
}

async function rateLimitedUntil() {
  return (await browser.storage.session.get(RATE_LIMITED_UNTIL))[RATE_LIMITED_UNTIL] ?? 0;
}

/** The backend answered 429 and asked for `seconds`. */
export async function noteRateLimited(seconds) {
  const until = Math.max(await rateLimitedUntil(), Date.now() + seconds * 1000);
  await browser.storage.session.set({ [RATE_LIMITED_UNTIL]: until });
}

/** How long an automatic request must still wait for the backend's rate limit, in ms; 0 when it may be sent. */
export async function rateLimitWaitMs() {
  return Math.max(0, (await rateLimitedUntil()) - Date.now());
}
