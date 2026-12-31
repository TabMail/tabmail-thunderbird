/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Import this for its effect. WebCrypto hashes on the thread pool, so a digest lands when that pool gets to it: on a
// busy machine a test's virtual clock, or its short real wait, runs out first (#674). The same hash, answered in the
// same turn.
import { createHash } from 'node:crypto';

Object.defineProperty(globalThis.crypto.subtle, 'digest', {
  configurable: true,
  writable: true,
  value: async (algorithm, data) => {
    if (algorithm !== 'SHA-256') throw new Error(`Unexpected digest ${algorithm}`);
    return Uint8Array.from(createHash('sha256').update(data).digest()).buffer;
  },
});
