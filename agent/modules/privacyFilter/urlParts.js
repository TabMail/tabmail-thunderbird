/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// urlParts.js - a link split into the components the filter judges.
// Follows iOS Shared/AI/PrivacyFilter/PrivacyURLParts.swift. Plain string rules every app writes the same way, never a
// platform URL parser, whose leniency differs between apps. Ranges are UTF-16 offsets `{ start, end }` in the link as
// given; each part also carries its percent-decoded text (`decoded`, null when the percent-encoding is malformed).

const COLON = 0x3a, SLASH = 0x2f, QUESTION = 0x3f, HASH = 0x23, AT = 0x40, AMP = 0x26, EQUALS = 0x3d;
const OPEN_BRACKET = 0x5b, CLOSE_BRACKET = 0x5d;

/** The set of UTF-16 units of `text` (a config character set, all in the BMP). */
export function unitSet(text) {
  const set = new Set();
  for (let i = 0; i < text.length; i++) set.add(text.charCodeAt(i));
  return set;
}

/** ASCII letters lower-cased, every other unit kept. */
export function asciiLowercased(text) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    out += String.fromCharCode(unit >= 0x41 && unit <= 0x5a ? unit + 0x20 : unit);
  }
  return out;
}

const indexOfUnit = (url, unit, from, to = url.length) => {
  for (let i = from; i < to; i++) if (url.charCodeAt(i) === unit) return i;
  return -1;
};
const indexOfAny = (url, units, from, to = url.length) => {
  for (let i = from; i < to; i++) if (units.includes(url.charCodeAt(i))) return i;
  return -1;
};

/** Splits `url` when its scheme is one of `webSchemes` (followed by `//`) or `mailtoScheme`; null otherwise. */
export function parseURL(url, webSchemes, mailtoScheme) {
  const colonIndex = indexOfUnit(url, COLON, 0);
  if (colonIndex < 0) return null;
  const scheme = asciiLowercased(url.slice(0, colonIndex));
  if (scheme === mailtoScheme) {
    const start = colonIndex + 1;
    let end = indexOfAny(url, [QUESTION, HASH], start);
    if (end < 0) end = url.length;
    const headers = queryAndFragment(url, end);
    return { userinfo: null, host: null, pathSegments: [], ...headers, mailtoAddress: part(url, start, end) };
  }
  if (!webSchemes.includes(scheme) || colonIndex + 2 >= url.length || url.charCodeAt(colonIndex + 1) !== SLASH || url.charCodeAt(colonIndex + 2) !== SLASH) {
    return null;
  }
  const authorityStart = colonIndex + 3;
  let authorityEnd = indexOfAny(url, [SLASH, QUESTION, HASH], authorityStart);
  if (authorityEnd < 0) authorityEnd = url.length;
  let userinfo = null;
  let hostStart = authorityStart;
  let lastAt = -1;
  for (let i = authorityEnd - 1; i >= authorityStart; i--) {
    if (url.charCodeAt(i) === AT) { lastAt = i; break; }
  }
  if (lastAt >= 0) {
    userinfo = part(url, authorityStart, lastAt);
    hostStart = lastAt + 1;
  }
  let hostEnd = authorityEnd;
  if (hostStart < authorityEnd && url.charCodeAt(hostStart) === OPEN_BRACKET) {
    const close = indexOfUnit(url, CLOSE_BRACKET, hostStart, authorityEnd);
    if (close >= 0) hostEnd = close + 1;
  } else {
    const portColon = indexOfUnit(url, COLON, hostStart, authorityEnd);
    if (portColon >= 0) hostEnd = portColon;
  }
  let pathEnd = indexOfAny(url, [QUESTION, HASH], authorityEnd);
  if (pathEnd < 0) pathEnd = url.length;
  const pathSegments = segments(url, authorityEnd, pathEnd);
  const rest = queryAndFragment(url, pathEnd);
  return { userinfo, host: hostStart < hostEnd ? part(url, hostStart, hostEnd) : null, pathSegments, ...rest, mailtoAddress: null };
}

/** The non-empty pieces of [start, end) between `/`. */
function segments(url, start, end) {
  const out = [];
  let segmentStart = start;
  for (let index = start; index <= end; index++) {
    if (index !== end && url.charCodeAt(index) !== SLASH) continue;
    if (index > segmentStart) out.push(part(url, segmentStart, index));
    segmentStart = index + 1;
  }
  return out;
}

/** The query (after `?`, up to `#`) and the fragment (after `#`) of `url` from `start`, the index of the `?` or `#` (or
 * the end). The parameters are the query's, then the fragment's: those after the fragment's first `?` when that part
 * holds `=`, and, for a fragment that is not a hash route, the whole fragment's when it holds `=` before a `?`. */
function queryAndFragment(url, start) {
  let query = null, fragment = null, fragmentPath = null, routeQuery = null;
  let parameters = [], routeSegments = [];
  let fragmentStart = null;
  if (start < url.length && url.charCodeAt(start) === QUESTION) {
    let queryEnd = indexOfUnit(url, HASH, start + 1);
    if (queryEnd < 0) queryEnd = url.length;
    if (queryEnd > start + 1) {
      query = part(url, start + 1, queryEnd);
      parameters = parameters.concat(splitParameters(url, start + 1, queryEnd));
    }
    if (queryEnd < url.length) fragmentStart = queryEnd + 1;
  } else if (start < url.length && url.charCodeAt(start) === HASH) {
    fragmentStart = start + 1;
  }
  if (fragmentStart !== null && fragmentStart < url.length) {
    fragment = part(url, fragmentStart, url.length);
    const routeQuestionIndex = indexOfUnit(url, QUESTION, fragmentStart);
    const routeQuestion = routeQuestionIndex < 0 ? null : routeQuestionIndex;
    const parametersStart = routeQuestion !== null ? routeQuestion + 1 : fragmentStart;
    const readsParameters = parametersStart < url.length && indexOfUnit(url, EQUALS, parametersStart) >= 0;
    if (readsParameters) parameters = parameters.concat(splitParameters(url, parametersStart, url.length));
    // A fragment that is not a route is also read whole, so parameters before a later `?` count.
    if (url.charCodeAt(fragmentStart) !== SLASH && routeQuestion !== null && indexOfUnit(url, EQUALS, fragmentStart, routeQuestion) >= 0) {
      parameters = parameters.concat(splitParameters(url, fragmentStart, url.length));
    }
    const pathEnd = readsParameters ? (routeQuestion ?? fragmentStart) : url.length;
    if (pathEnd > fragmentStart) fragmentPath = part(url, fragmentStart, pathEnd);
    if (url.charCodeAt(fragmentStart) === SLASH) {
      routeSegments = segments(url, fragmentStart, routeQuestion ?? url.length);
      if (routeQuestion !== null && routeQuestion + 1 < url.length) routeQuery = part(url, routeQuestion + 1, url.length);
    }
  }
  return { query, parameters, fragment, fragmentPath, routeSegments, routeQuery };
}

function splitParameters(url, start, end) {
  const out = [];
  let pairStart = start;
  for (let index = start; index <= end; index++) {
    if (index !== end && url.charCodeAt(index) !== AMP) continue;
    if (index > pairStart) {
      let equalsIndex = indexOfUnit(url, EQUALS, pairStart, index);
      if (equalsIndex < 0) equalsIndex = index;
      const valueStart = Math.min(equalsIndex + 1, index);
      out.push({ name: part(url, pairStart, equalsIndex), value: part(url, valueStart, index) });
    }
    pairStart = index + 1;
  }
  return out;
}

function part(url, start, end) {
  return { range: { start, end }, decoded: percentDecoded(url.slice(start, end)) };
}

// Swift's `String(bytes:encoding: .utf8)` drops a byte-order mark at the start and keeps one anywhere else, as a
// decoder does by default; `String(decoding:as: UTF8.self)` keeps every one.
const strict = new TextDecoder("utf-8", { fatal: true });
const lenient = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

/** `text` with each `%XX` read as a byte and the bytes read as UTF-8; null when an escape is malformed or the bytes are
 * not UTF-8. */
export function percentDecoded(text) {
  const read = percentBytes(text);
  if (read.malformed) return null;
  try {
    return strict.decode(read.bytes);
  } catch {
    return null;
  }
}

/** `text` percent-decoded whatever it holds: a `%` not followed by two hex digits stays as written, and bytes that are
 * not UTF-8 read as U+FFFD. */
export function percentDecodedLeniently(text) {
  return lenient.decode(percentBytes(text).bytes);
}

const encoder = new TextEncoder();

/** The UTF-8 bytes of `text` with each `%XX` read as its byte; a `%` not followed by two hex digits stays as written,
 * and `malformed` says whether one did. */
function percentBytes(text) {
  const bytes = [];
  let malformed = false;
  const scalars = Array.from(text);
  for (let i = 0; i < scalars.length; i++) {
    const scalar = scalars[i];
    if (scalar === "%" && i + 2 < scalars.length) {
      const high = hexValue(scalars[i + 1]), low = hexValue(scalars[i + 2]);
      if (high !== null && low !== null) {
        bytes.push((high << 4) | low);
        i += 2;
        continue;
      }
    }
    if (scalar === "%") malformed = true;
    for (const byte of encoder.encode(scalar)) bytes.push(byte);
  }
  return { bytes: Uint8Array.from(bytes), malformed };
}

function hexValue(scalar) {
  const value = scalar.codePointAt(0);
  if (value >= 0x30 && value <= 0x39) return value - 0x30;
  if (value >= 0x41 && value <= 0x46) return value - 0x41 + 10;
  if (value >= 0x61 && value <= 0x66) return value - 0x61 + 10;
  return null;
}

