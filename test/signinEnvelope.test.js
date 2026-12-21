/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// signinEnvelope.test.js — the sign-in window's sealed handoff: the add-on opens exactly the envelope the website
// seals (the shared vector, fixtures/tb-signin-vector.json, which the website's tests seal too), and nothing else.

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import { newSigninKey, openSigninEnvelope } from '../agent/modules/signinEnvelope.js';
import { seal } from './helpers/signinSeal.js';

const vector = JSON.parse(readFileSync(new URL('./fixtures/tb-signin-vector.json', import.meta.url), 'utf8'));
const P256 = { name: 'ECDH', namedCurve: 'P-256' };
const vectorKey = async () => ({
  privateKey: await webcrypto.subtle.importKey('jwk', vector.appPrivateKeyJwk, P256, false, ['deriveBits']),
  publicKey: vector.appPublicKey,
});

describe('the sealed sign-in handoff', () => {
  it("opens the shared vector to the website's session", async () => {
    expect(vector.info).toBe('tabmail-thunderbird-signin-v1');
    expect(await openSigninEnvelope(vector.envelope, await vectorKey())).toEqual(vector.session);
  });

  it('makes a one-time key whose private half cannot leave, and opens what is sealed to it', async () => {
    const key = await newSigninKey();
    expect(key.publicKey).toMatch(/^[A-Za-z0-9_-]{87}$/);
    expect(Buffer.from(key.publicKey, 'base64url')[0]).toBe(4);
    expect(key.privateKey.extractable).toBe(false);
    expect((await newSigninKey()).publicKey).not.toBe(key.publicKey);
    const session = { access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', expires_at: 1, user: { id: 'u', email: 'user@example.com' } };
    expect(await openSigninEnvelope(await seal(session, key.publicKey), key)).toEqual(session);
  });

  it('opens nothing sealed to another key, under another info string, altered, or cut short', async () => {
    const key = await vectorKey();
    const other = await newSigninKey();
    await expect(openSigninEnvelope(await seal(vector.session, other.publicKey), key)).rejects.toThrow();
    await expect(openSigninEnvelope(await seal(vector.session, vector.appPublicKey, 'tabmail-voice-signin-v1'), key)).rejects.toThrow();
    // The key's public half is the additional data: the right private key with another public key named does not open.
    await expect(openSigninEnvelope(vector.envelope, { ...key, publicKey: other.publicKey })).rejects.toThrow();
    const bytes = Buffer.from(vector.envelope, 'base64url');
    for (const at of [0 + 10, 65 + 3, 77 + 5, bytes.length - 1]) {
      const altered = Buffer.from(bytes);
      altered[at] ^= 1;
      await expect(openSigninEnvelope(altered.toString('base64url'), key)).rejects.toThrow();
    }
    await expect(openSigninEnvelope(bytes.subarray(0, 77).toString('base64url'), key)).rejects.toThrow('too short');
  });
});
