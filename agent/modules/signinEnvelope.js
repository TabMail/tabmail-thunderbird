/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The sign-in window's session handoff. Each sign-in makes a one-time ECDH P-256 key pair; the website seals the
// session to its public key and sends the window to /auth/tb-done#c=<envelope>, so the window's address never holds
// the session in the clear. Envelope (the website seals exactly this; test/fixtures/tb-signin-vector.json pins it):
// ECDH between the page's fresh key pair and ours, HKDF-SHA256 (empty salt, info "tabmail-thunderbird-signin-v1") to
// an AES-256-GCM key, our 65-byte public key as additional data; base64url (no padding) of
// page public key (65, uncompressed) || IV (12) || ciphertext || tag (16).

const INFO = "tabmail-thunderbird-signin-v1";
const P256 = { name: "ECDH", namedCurve: "P-256" };
const POINT_BYTES = 65;
const IV_BYTES = 12;

function decode(text) {
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4);
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}

function encode(bytes) {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A key pair for one sign-in: the private key never leaves this process; `publicKey` goes on the sign-in address. */
export async function newSigninKey() {
  const pair = await crypto.subtle.generateKey(P256, false, ["deriveBits"]);
  const publicKey = encode(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  return { privateKey: pair.privateKey, publicKey };
}

/** The session sealed in `envelope` to `key` (from newSigninKey). Throws on anything that does not open. */
export async function openSigninEnvelope(envelope, key) {
  const subtle = crypto.subtle;
  const bytes = decode(envelope);
  if (bytes.length <= POINT_BYTES + IV_BYTES) throw new Error("sign-in envelope too short");
  const pageKey = await subtle.importKey("raw", bytes.slice(0, POINT_BYTES), P256, false, []);
  const shared = await subtle.deriveBits({ name: "ECDH", public: pageKey }, key.privateKey, 256);
  const secret = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  const aesKey = await subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: new TextEncoder().encode(INFO) },
    secret, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
  const plaintext = await subtle.decrypt(
    { name: "AES-GCM", iv: bytes.slice(POINT_BYTES, POINT_BYTES + IV_BYTES), additionalData: decode(key.publicKey), tagLength: 128 },
    aesKey, bytes.slice(POINT_BYTES + IV_BYTES));
  return JSON.parse(new TextDecoder().decode(plaintext));
}
