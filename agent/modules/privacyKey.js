/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// privacyKey.js - the TabMail account's privacy key: 256 random bits the filter issues keyed ids with
// (privacyFilter/keyedId.js), the same on every device of the account, so a hidden value keeps one id everywhere.
// Stored in storage.local beside the session, under the account id (the session's `sub`), as `{ key, created }`: the key
// in standard base64, `created` in milliseconds since the epoch. Made in one place, the background page, when a signed-in
// account has none; every other page only reads it. Shared over Device Sync (`privacy_key`): the oldest key wins (the
// earlier `created`, then the smaller SHA-256 of the key bytes), an adopting device keeps the winner's `created` and
// sends nothing back, and a device answers once with its own key only when its own wins, so the exchange always ends.
// Never logged, and never sent in anything but its own `privacy_key` message.

import { PrivacyFilterError } from "./privacyFilter/config.js";
import { KEY_BYTES } from "./privacyFilter/context.js";
import { sha256 } from "./privacyFilter/keyedId.js";

/** The storage.local key of the accounts' keys: `{ [accountId]: { key, created } }`. */
export const PRIVACY_KEYS = "privacy_keys";
/** The Device Sync message type that carries a key. */
export const PRIVACY_KEY_MESSAGE = "privacy_key";

/** `text` (standard base64, padded) as the key's bytes, or null when it is not exactly `KEY_BYTES` bytes or not the one
 * spelling of them: `atob` also takes unpadded text, which the other apps refuse (the shared Device Sync vectors). */
function keyBytes(text) {
  if (typeof text !== "string") return null;
  let binary;
  try {
    binary = atob(text);
  } catch (_) {
    return null;
  }
  if (binary.length !== KEY_BYTES || btoa(binary) !== text) return null;
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

function base64(bytes) {
  return btoa(String.fromCharCode(...bytes));
}

/** A stored or received record read as `{ key, created, bytes }`, or null when its key is not 32 bytes in padded standard
 * base64 or `created` is not a whole number of milliseconds above 0. */
export function readKeyRecord(record) {
  if (record === null || typeof record !== "object") return null;
  const bytes = keyBytes(record.key);
  if (bytes === null || !Number.isSafeInteger(record.created) || record.created <= 0) return null;
  return { key: base64(bytes), created: record.created, bytes };
}

/** Whether key record `a` wins over a different key `b`: the earlier `created`, and on equal times the smaller SHA-256 of
 * the key bytes, compared byte by byte. */
export function keyWins(a, b) {
  if (a.created !== b.created) return a.created < b.created;
  const left = sha256(a.bytes), right = sha256(b.bytes);
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return left[i] < right[i];
  return false;
}

async function storedRecord(accountId) {
  const stored = (await browser.storage.local.get(PRIVACY_KEYS))[PRIVACY_KEYS];
  if (stored === null || typeof stored !== "object" || !Object.hasOwn(stored, accountId)) return null;
  return readKeyRecord(stored[accountId]);
}

async function storeRecord(accountId, record) {
  const stored = (await browser.storage.local.get(PRIVACY_KEYS))[PRIVACY_KEYS];
  const keys = stored !== null && typeof stored === "object" ? { ...stored } : {};
  keys[accountId] = { key: record.key, created: record.created };
  await browser.storage.local.set({ [PRIVACY_KEYS]: keys });
}

// The background's key writes, one after another, so each reads the record the one before it wrote.
let writes = Promise.resolve();
function serialized(write) {
  const result = writes.then(write);
  writes = result.catch(() => {});
  return result;
}

/** The signed-in account's id, or null when signed out or the session cannot be read. */
export async function currentAccountId() {
  // Read when used: the auth module registers listeners as it loads, which a page that only filters never needs.
  const { accountOf, getSession } = await import("./supabaseAuth.js");
  const session = await getSession();
  return session ? accountOf(session) : null;
}

/** The signed-in account's key bytes. Throws `noKey` when signed out or the account has no key yet: a request is not sent
 * without one. */
export async function privacyKey() {
  const account = await currentAccountId();
  const record = account === null ? null : await storedRecord(account);
  if (record === null) throw new PrivacyFilterError("noKey");
  return record.bytes;
}

/** Background only: makes the signed-in account's key when it has none (256 random bits, `created` now). */
export function ensurePrivacyKey() {
  return serialized(async () => {
    const account = await currentAccountId();
    if (account === null || (await storedRecord(account)) !== null) return;
    const bytes = crypto.getRandomValues(new Uint8Array(KEY_BYTES));
    await storeRecord(account, { key: base64(bytes), created: Date.now() });
  });
}

/** The `privacy_key` message for `accountId`'s key, or null when it has none. */
export async function privacyKeyMessage(accountId) {
  const record = await storedRecord(accountId);
  return record === null ? null : { type: PRIVACY_KEY_MESSAGE, key: record.key, created: record.created };
}

/** Background only: a received `privacy_key` for `accountId`. Adopts it (keeping its `created`) when the account has no
 * key or the received key wins, and gives null; gives this device's own message when its own key wins, the one answer;
 * null for an equal key or a message that does not read as a key. `outcome` says which, for the log. */
export function receivePrivacyKey(accountId, message) {
  return serialized(async () => {
    const received = readKeyRecord(message);
    if (received === null) return { outcome: "ignored", answer: null };
    const own = await storedRecord(accountId);
    if (own !== null && own.key === received.key) return { outcome: "same", answer: null };
    if (own !== null && keyWins(own, received)) {
      return { outcome: "answered", answer: { type: PRIVACY_KEY_MESSAGE, key: own.key, created: own.created } };
    }
    await storeRecord(accountId, received);
    return { outcome: "adopted", answer: null };
  });
}
