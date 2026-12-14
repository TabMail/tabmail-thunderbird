/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// site.js - the site a link placeholder shows.
// Follows iOS Shared/AI/PrivacyFilter/PrivacySite.swift. The host's last two labels, or its last three when the last two
// are a configured country second-level form (`co.uk`): a configured rule, not the Public Suffix List, so every app gets
// the same site. Written in ASCII: an internationalized label NFC-normalized, lower-cased and encoded with RFC 3492
// punycode (`xn--`), with no UTS #46 mapping. An IPv4 address written as four decimal numbers (each 0-255, no leading
// zero) is its own site. No site for any other host whose last label is a number, an IPv6 address, a single label, a
// site label holding a character outside the configured set, or a label longer than DNS allows.

/** Label separators: the full stop and the ideographic and full-width forms a URL parser treats as one. */
const SEPARATORS = new Set([".", "。", "．", "｡"]);

/** Per code point, as Swift lower-cases a scalar view: no final-sigma rule. */
const lowerPerCodePoint = (text) => Array.from(text, (c) => c.toLowerCase()).join("");

export function siteForHost(host, config) {
  const name = Array.from(lowerPerCodePoint(host.normalize("NFC")));
  if (name[0] === "[" || name.includes(":")) return null; // IPv6, or a host with a port
  if (name.length > 0 && SEPARATORS.has(name[name.length - 1])) name.pop();
  // Split on code points: a separator followed by a combining mark still separates, as in every other app.
  const labels = [[]];
  for (const c of name) {
    if (SEPARATORS.has(c)) labels.push([]);
    else labels[labels.length - 1].push(c);
  }
  if (labels.length < 2 || labels.some((label) => label.length === 0 || label.length > config.maximumLabelLength)) return null;
  const texts = labels.map((label) => label.join(""));
  if (isNumeric(texts[texts.length - 1])) return ipv4Site(texts);
  const ascii = texts.map(asciiLabel);
  if (ascii.some((label) => label.length > config.maximumLabelLength)) return null;
  const lastTwo = ascii.slice(-2).join(".");
  const count = ascii.length >= 3 && config.countrySecondLevel.includes(lastTwo) ? 3 : 2;
  const siteLabels = ascii.slice(-count);
  const allowed = new Set(Array.from(config.characters));
  if (!siteLabels.every((label) => Array.from(label).every((c) => allowed.has(c)))) return null;
  return siteLabels.join(".");
}

const isAsciiDigit = (c) => c >= "0" && c <= "9";
const isAsciiHex = (c) => isAsciiDigit(c) || (c >= "a" && c <= "f") || (c >= "A" && c <= "F");

/** Whether a label is a number as a URL parser reads an address's last label: digits, or `0x` and hex digits. */
function isNumeric(label) {
  if (label !== "" && Array.from(label).every(isAsciiDigit)) return true;
  return label.startsWith("0x") && Array.from(label.slice(2)).every(isAsciiHex);
}

/** The site of a numeric host: the address itself when it is four decimal numbers, each 0-255 with no leading zero. */
function ipv4Site(labels) {
  const octets = labels.every((label) => label.length <= 3 && label !== "" && Array.from(label).every(isAsciiDigit)
    && (label === "0" || label[0] !== "0") && Number(label) <= 255);
  return labels.length === 4 && octets ? labels.join(".") : null;
}

/** A label in ASCII form: unchanged when it is ASCII, else `xn--` and its punycode. */
function asciiLabel(label) {
  if (/^[\x00-\x7f]*$/.test(label)) return label;
  return "xn--" + punycode(Array.from(label, (c) => c.codePointAt(0)));
}

const BASE = 36, T_MIN = 1, T_MAX = 26, SKEW = 38, DAMP = 700;

/** RFC 3492 punycode encoding of one label's code points (at most 63 of them, so every step stays small). The numbers are
 * the RFC's own parameters, not tunables. */
function punycode(input) {
  let output = input.filter((c) => c < 0x80).map((c) => String.fromCharCode(c)).join("");
  const basicCount = output.length;
  let handled = basicCount;
  if (basicCount > 0) output += "-";
  let n = 0x80, delta = 0, bias = 72;
  while (handled < input.length) {
    const m = Math.min(...input.filter((c) => c >= n));
    delta += (m - n) * (handled + 1);
    n = m;
    for (const c of input) {
      if (c < n) delta += 1;
      if (c === n) {
        let q = delta;
        for (let k = BASE; ; k += BASE) {
          const t = k <= bias ? T_MIN : (k >= bias + T_MAX ? T_MAX : k - bias);
          if (q < t) break;
          output += digit(t + ((q - t) % (BASE - t)));
          q = Math.floor((q - t) / (BASE - t));
        }
        output += digit(q);
        bias = adapt(delta, handled + 1, handled === basicCount);
        delta = 0;
        handled += 1;
      }
    }
    delta += 1;
    n += 1;
  }
  return output;
}

const digit = (value) => String.fromCharCode(value < 26 ? value + 97 : value - 26 + 48);

function adapt(delta, points, first) {
  delta = first ? Math.floor(delta / DAMP) : Math.floor(delta / 2);
  delta += Math.floor(delta / points);
  let k = 0;
  while (delta > Math.floor(((BASE - T_MIN) * T_MAX) / 2)) {
    delta = Math.floor(delta / (BASE - T_MIN));
    k += BASE;
  }
  return k + Math.floor(((BASE - T_MIN + 1) * delta) / (delta + SKEW));
}
