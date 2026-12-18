/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

const PREFIXED_KEY = "sk" + "-" + "proj" + "Xk7mQ2pL9rTz4Wb8Nc3VaB6d";
const BEARER = "Xk7mQ2pL9rTz4Wb8" + "Nc3VaB6dEf1Gh5Jk";
const WEB_TOKEN = "eyJ" + "hbGciOiJIUzI1NiJ9." + "eyJ" + "zdWIiOiIxMjM0NTY3ODkwIn0." + "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
const PRIVATE_KEY = ["-----BEGIN " + "PRIVATE KEY-----", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC" + "BKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj",
  "MZx3Xk7mQ2pL9rTz4Wb8Nc3VaB6dEf1Gh5Jk", "-----END " + "PRIVATE KEY-----"].join("\n");

/** Every kind a detector or the literal rule writes, with a text it detects and the exact value it hides there. The
 * round-trip tests run every row; a new kind, or a new shape of one, is one more row. */
export const ROUND_TRIP_KINDS = Object.freeze([
  { kind: "CODE", text: "Your verification code is 482193.", original: "482193" },
  { kind: "LINK", text: "Sign in: https://login.example.com/magic?token=7f3a9c2e11. Thanks", original: "https://login.example.com/magic?token=7f3a9c2e11" },
  // A quote and a backslash: a JSON answer read as plain text would break or change it.
  { kind: "PASSWORD", text: 'Password: Xk7"mQ2\\p', original: 'Xk7"mQ2\\p' },
  { kind: "CARD", text: "Card 4111 1111 1111 1111 was charged.", original: "4111 1111 1111 1111" },
  // Text already shaped like a placeholder travels as its own placeholder and comes back as written.
  { kind: "TEXT", text: "Quoted: [TEXT_a1b2c] here", original: "[TEXT_a1b2c]" },
  // Credentials found by their shape with no label, and a recovery code after its cue (D2 9). Key-shaped strings are
  // built from pieces so no scanner reads a whole one in this file.
  { kind: "PASSWORD", shape: "prefixed key", text: `Use ${PREFIXED_KEY} in your app.`, original: PREFIXED_KEY },
  { kind: "PASSWORD", shape: "bearer token", text: `Authorization: Bearer ${BEARER}`, original: BEARER },
  { kind: "PASSWORD", shape: "JSON web token", text: `Session ${WEB_TOKEN} for you.`, original: WEB_TOKEN },
  { kind: "PASSWORD", shape: "private key", text: `Your key:\n${PRIVATE_KEY}\nKeep it safe.`, original: PRIVATE_KEY },
  { kind: "PASSWORD", shape: "connection string", text: "DATABASE_URL=postgres://app:Xk7mQ2pL9r@db.example.com/app", original: "Xk7mQ2pL9r" },
  { kind: "CODE", shape: "recovery code", text: "Your recovery codes:\n1f3a2-7b9cd\nae41b-90c3f", original: "1f3a2-7b9cd" },
].map((row) => Object.freeze({ ...row, name: row.shape ? `${row.kind} (${row.shape})` : row.kind })));

/** The first placeholder in `text`, any kind, with a link's site. */
export const PLACEHOLDER = /\[[A-Z]+_[a-z0-9]+(?: [^\]"]+)?\]/;
