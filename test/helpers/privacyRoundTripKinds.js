/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/** Every kind a detector or the literal rule writes, with a text it detects and the exact value it hides there. The
 * round-trip tests run every row; a new kind is one more row. */
export const ROUND_TRIP_KINDS = Object.freeze([
  { kind: "CODE", text: "Your verification code is 482193.", original: "482193" },
  { kind: "LINK", text: "Sign in: https://login.example.com/magic?token=7f3a9c2e11. Thanks", original: "https://login.example.com/magic?token=7f3a9c2e11" },
  // A quote and a backslash: a JSON answer read as plain text would break or change it.
  { kind: "PASSWORD", text: 'Password: Xk7"mQ2\\p', original: 'Xk7"mQ2\\p' },
  { kind: "CARD", text: "Card 4111 1111 1111 1111 was charged.", original: "4111 1111 1111 1111" },
  // Text already shaped like a placeholder travels as its own placeholder and comes back as written.
  { kind: "TEXT", text: "Quoted: [TEXT_a1b2c] here", original: "[TEXT_a1b2c]" },
]);

/** The first placeholder in `text`, any kind, with a link's site. */
export const PLACEHOLDER = /\[[A-Z]+_[a-z0-9]+(?: [^\]"]+)?\]/;
