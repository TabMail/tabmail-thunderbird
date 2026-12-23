/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The limits the add-on's automatic AI requests obey, wherever they are sent from (#552; the iPhone app's
// AIRequestLimits). An automatic request is one the message queue sends; every other request is one the user started,
// which is always sent and shows its own error.
//
// - The user's own key was rejected by its provider: automatic requests that would carry it are not sent, until the key
//   or the model changes, a good answer comes with them, or a connectivity test passes.
// - The backend answered 429: no automatic request is sent before the time it asked for has passed.
//
// Kept in storage.session: in memory only, shared by the add-on's pages, and kept while the background sleeps. A
// rejected key is kept as a digest, never as the key.

import { TIERS } from "./byokStorage.js";
import { log } from "./utils.js";

/** The backend's code for a key its provider refused. */
export const KEY_REJECTED = "byok_key_rejected";

const REJECTED_PREFIX = "aiRequestLimits.rejected.";
const RATE_LIMITED_UNTIL = "aiRequestLimits.rateLimitedUntil";

/** Whether a `storage.session` change touches the rejected keys. */
export const touchesRejectedKeys = (changes) => Object.keys(changes).some((k) => k.startsWith(REJECTED_PREFIX));

/** One storage key per tier's provider, model and key, so two pages never overwrite each other's. */
async function rejectedKeyName({ provider, model, api_key }) {
  const bytes = new TextEncoder().encode([provider, model, api_key].join("\0"));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return REJECTED_PREFIX + Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

const tiersOf = (byok) => TIERS.map(({ wire }) => byok?.[wire]).filter(Boolean);

/**
 * Records the answer to a request that carried `byok`. A rejection marks the tier the answer names, or every tier
 * carried when it names none; an answer without an error clears the mark of the tier it names.
 */
export async function noteAnswer(answer, byok) {
  const named = byok?.[answer?.byok_tier];
  if (answer?.error_code === KEY_REJECTED) {
    const names = await Promise.all((named ? [named] : tiersOf(byok)).map(rejectedKeyName));
    await browser.storage.session.set(Object.fromEntries(names.map((name) => [name, true])));
    log("[AILimits] The user's own key was rejected: automatic AI requests are held");
  } else if (named && !answer.error_code) {
    await browser.storage.session.remove(await rejectedKeyName(named));
  }
}

/** Whether `byok` carries a key its provider rejected. */
export async function carriesRejectedKey(byok) {
  const names = await Promise.all(tiersOf(byok).map(rejectedKeyName));
  return names.length > 0 && Object.keys(await browser.storage.session.get(names)).length > 0;
}

/** A connectivity test passed: every key is tried again. */
export async function clearRejectedKeys() {
  const names = Object.keys(await browser.storage.session.get(null)).filter((k) => k.startsWith(REJECTED_PREFIX));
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
