/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The website's side of the sign-in handoff, written independently of agent/modules/signinEnvelope.js: seals a session
// to the one-time key the sign-in window's address carries, the way the website's callback does.

import { webcrypto } from 'node:crypto';

const P256 = { name: 'ECDH', namedCurve: 'P-256' };
export const SIGNIN_INFO = 'tabmail-thunderbird-signin-v1';
/** Stands in a test's done-page address for the envelope sealed to the window's key. */
export const ENVELOPE = 'SEALED-ENVELOPE';

/** The envelope of `session` for `publicKey` (base64url point); `info` defaults to the add-on's. */
export async function seal(session, publicKey, info = SIGNIN_INFO) {
  const subtle = webcrypto.subtle;
  const point = Buffer.from(publicKey, 'base64url');
  const theirs = await subtle.importKey('raw', point, P256, false, []);
  const page = await subtle.generateKey(P256, true, ['deriveBits']);
  const shared = await subtle.deriveBits({ name: 'ECDH', public: theirs }, page.privateKey, 256);
  const secret = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const key = await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new TextEncoder().encode(info) },
    secret, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const sealed = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: point }, key, new TextEncoder().encode(JSON.stringify(session)));
  const pagePoint = Buffer.from(await subtle.exportKey('raw', page.publicKey));
  return Buffer.concat([pagePoint, Buffer.from(iv), Buffer.from(sealed)]).toString('base64url');
}

/** The key the sign-in window was opened with (`signinUrl` is the address given to windows.create). */
export function windowKey(signinUrl) {
  return new URL(signinUrl).searchParams.get('key');
}

/** `url` with ENVELOPE replaced by `session` sealed to the sign-in window's key. */
export async function sealInto(url, signinUrl, session) {
  return url.includes(ENVELOPE) ? url.replace(ENVELOPE, await seal(session, windowKey(signinUrl))) : url;
}

// Captured before any test fakes the timers: a real turn of the event loop, so crypto work (which runs off the
// JavaScript thread) can finish between fake-timer steps.
const realImmediate = setImmediate;

/** Drives a sign-in under fake timers (`vi`) to its end: the window's key and envelope are real crypto work. */
export async function settleSignIn(vi, signIn) {
  let done = false;
  signIn.then(() => { done = true; }, () => { done = true; });
  while (!done) {
    await new Promise((resolve) => realImmediate(resolve));
    await vi.advanceTimersByTimeAsync(1000);
  }
  return signIn;
}
