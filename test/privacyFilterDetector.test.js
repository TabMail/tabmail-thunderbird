/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// privacyFilterDetector.test.js - the pieces under detection: the reading view's map back to the sent text, the URL
// splitter, results that are ordered, disjoint and exact, and time linear in the text on hostile input. What is hidden
// is pinned by the shared vectors (privacyFilterVectors.test.js), HTML through Thunderbird's converter included.
// Follows iOS TabMailTests/PrivacyFilter/PrivacyLinkDetectorTests.swift.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { decodeConfig } from "../agent/modules/privacyFilter/config.js";
import { PrivacyDetector } from "../agent/modules/privacyFilter/detector.js";
import { PrivacyReadingView } from "../agent/modules/privacyFilter/readingView.js";
import { parseURL, percentDecoded, percentDecodedLeniently } from "../agent/modules/privacyFilter/urlParts.js";
import { BOUND_TEST_TIMEOUT_MS, BUDGET_MS, timed } from "./helpers/privacyFilter.js";

// The bounds here are on CPU time (`timed`); a busy machine only takes longer on the clock.
vi.setConfig({ testTimeout: BOUND_TEST_TIMEOUT_MS });

const HERE = path.dirname(fileURLToPath(import.meta.url));
const config = decodeConfig(fs.readFileSync(path.join(HERE, "../agent/modules/privacyFilter/privacy-filter-config.json"), "utf8")).config;
const detector = new PrivacyDetector(config);
const WEB = ["http", "https"];
const parse = (url) => parseURL(url, WEB, "mailto");
const written = (url, piece) => url.slice(piece.range.start, piece.range.end);

describe("the reading view", () => {
  // The view leaves the read-through characters out, and a view range maps to the sent units from its first unit to
  // its last, the left-out ones between included.
  it("maps back over left-out characters", () => {
    const sent = "a​b�c\u{1F600}d\u{E0001}e";
    const view = new PrivacyReadingView(sent, config.detection.readThroughRanges);
    expect(view.text).toBe("abc\u{1F600}de");
    expect(view.sentRange(0, 2)).toEqual({ start: 0, end: 3 });
    expect(view.sentRange(1, 3)).toEqual({ start: 2, end: 5 });
    expect(view.sentRange(3, 5)).toEqual({ start: 5, end: 7 });
    expect(view.sentRange(5, 7)).toEqual({ start: 7, end: 11 });
  });
});

describe("the URL splitter", () => {
  it("reads every component", () => {
    const url = "https://user:pw@a.example.com:8443/p/q%20r?x=1&y&token=a%40b#f=2";
    const parts = parse(url);
    expect(written(url, parts.userinfo)).toBe("user:pw");
    expect(written(url, parts.host)).toBe("a.example.com");
    expect(parts.pathSegments.map((s) => s.decoded)).toEqual(["p", "q r"]);
    expect(written(url, parts.query)).toBe("x=1&y&token=a%40b");
    expect(parts.parameters.map((p) => p.name.decoded)).toEqual(["x", "y", "token", "f"]);
    expect(parts.parameters.map((p) => p.value.decoded)).toEqual(["1", "", "a@b", "2"]);
    expect(parts.fragment.decoded).toBe("f=2");
    expect(parts.fragmentPath).toBeNull();
  });

  // A hash route: its path before `?` is judged on its own and split into segments, its query read as parameters.
  it("splits a hash route's path and query", () => {
    const parts = parse("https://example.com/#/invite/a1b2?ref=mail");
    expect(parts.fragmentPath.decoded).toBe("/invite/a1b2");
    expect(parts.routeSegments.map((s) => s.decoded)).toEqual(["invite", "a1b2"]);
    expect(parts.routeQuery.decoded).toBe("ref=mail");
    expect(parts.parameters.map((p) => p.name.decoded)).toEqual(["ref"]);
  });

  // A fragment that is not a route is read as parameters whole, before a later `?` too, and after that `?`.
  it("reads a fragment as parameters before a later question mark", () => {
    const parts = parse("https://example.com/#token=abc&next=/s?tab=x");
    expect(parts.parameters.map((p) => p.name.decoded)).toEqual(["tab", "token", "next"]);
    expect(parts.routeQuery).toBeNull();
  });

  it("gives a plain anchor no route segments", () => {
    const parts = parse("https://example.com/docs/login#troubleshooting");
    expect(parts.fragmentPath.decoded).toBe("troubleshooting");
    expect(parts.routeSegments).toEqual([]);
    expect(parts.routeQuery).toBeNull();
  });

  it("splits a mailto into its address and headers", () => {
    const parts = parse("MAILTO:reply+7f3a@example.com?subject=Hi&body=x");
    expect(parts.mailtoAddress.decoded).toBe("reply+7f3a@example.com");
    expect(parts.parameters.map((p) => p.name.decoded)).toEqual(["subject", "body"]);
    expect(parts.host).toBeNull();
  });

  it.each(["%", "%4", "%zz", "%C3", "%C3%28", "a%2"])("decodes the malformed percent-encoding %s to nothing", (text) => {
    expect(percentDecoded(text)).toBeNull();
  });

  // iOS decodes strictly with `String(bytes:encoding: .utf8)`, which drops a byte-order mark at the start and keeps one
  // anywhere else.
  it("drops a byte-order mark only at the start of a decoded component", () => {
    expect(percentDecoded("%EF%BB%BFtoken")).toBe("token");
    expect(percentDecoded("a%EF%BB%BF")).toBe("a\uFEFF");
  });

  // iOS reads a link whatever it holds with `String(decoding:as: UTF8.self)`: every byte-order mark is kept, a `%` not
  // followed by two hex digits stays as written, and bytes that are not UTF-8 read as U+FFFD.
  it("decodes leniently as iOS does", () => {
    expect(percentDecodedLeniently("%EF%BB%BFtoken")).toBe("\uFEFFtoken");
    expect(percentDecodedLeniently("50% off %zz")).toBe("50% off %zz");
    expect(percentDecodedLeniently("%C3%28")).toBe("\uFFFD(");
    expect(percentDecodedLeniently("caf%C3%A9")).toBe("caf\u00E9");
  });

  it("reads a parameter name with an encoded byte-order mark first as iOS does", () => {
    const kinds = (text) => detector.detectInSentText(text).map((d) => [d.kind, d.original]);
    const link = "https://example.com/?%EF%BB%BFtoken=4821";
    expect(kinds(`Open ${link} now`)).toEqual([[config.siteKind, link]]);
    // Control: a name that is not a listed one, with the same value, keeps the link.
    expect(kinds("Open https://example.com/?xtoken=4821 now")).toEqual([]);
  });

  it.each(["ftp://example.com/x?token=1", "example.com/x?token=1", "https:example.com", "javascript:x"])(
    "does not split %s",
    (url) => {
      expect(parse(url)).toBeNull();
    },
  );
});

describe("detection results", () => {
  // Detections come left to right, never overlap, and each one's original is the sent text at its span.
  it("are ordered, disjoint and exact", () => {
    const sent = "[https://example.com/x?token=1](https://example.com/x?token=1) and <https://example.com/u/a@example.com> "
      + "then https://example.com/reset/abc.";
    const found = detector.detectInSentText(sent);
    expect(found.length).toBe(4);
    for (let i = 1; i < found.length; i++) expect(found[i - 1].span.end).toBeLessThanOrEqual(found[i].span.start);
    for (const detection of found) {
      expect(sent.slice(detection.span.start, detection.span.end)).toBe(detection.original);
      expect(detection.evidence.start).toBeLessThanOrEqual(detection.span.start);
      expect(detection.evidence.end).toBeGreaterThan(detection.span.start);
      expect(detection.evidence.end).toBeGreaterThanOrEqual(detection.span.end);
      expect(Object.isFrozen(detection)).toBe(true);
    }
  });

  it.each(["", "​﻿�"])("are none for a view with nothing to read (%j)", (sent) => {
    expect(detector.detectInSentText(sent)).toEqual([]);
  });

  // The longest candidate wins, and on equal spans the config's kind order; a candidate overlapping a kept one is
  // dropped, and two equal findings are one.
  it("resolve overlaps longest first, then by kind order, then the earlier", () => {
    const [first, second] = config.detection.overlapOrder;
    const at = (kind, start, end, evidenceEnd = end) => ({ kind, span: { start, end }, evidence: { start, end: evidenceEnd }, site: null, spreads: true });
    expect(detector.resolved([at(second, 0, 4), at(first, 2, 9)], 10).map((c) => c.kind)).toEqual([first]);
    expect(detector.resolved([at(second, 0, 4), at(first, 2, 6)], 10).map((c) => c.kind)).toEqual([first]);
    expect(detector.resolved([at(first, 4, 8), at(first, 0, 4)], 10).map((c) => c.span.start)).toEqual([0, 4]);
    expect(detector.resolved([at(first, 0, 4), at(first, 2, 6)], 10).map((c) => c.span.start)).toEqual([0]);
    const kept = detector.resolved([at(first, 0, 4, 5), at(first, 0, 4, 9)], 10);
    expect(kept.length).toBe(1);
    expect(kept[0].evidence.end).toBe(9);
  });

  // No detection starts inside text shaped like a placeholder; a link that ends inside one ends where it starts.
  it("start nowhere inside placeholder-shaped text", () => {
    const kind = config.detection.code.kind;
    const shaped = `[${kind}_${config.id.shapedAlphabet.slice(0, 4)}]`;
    const found = detector.detectInSentText(`Your code is ${shaped} and the code 482193.`);
    const start = `Your code is `.length;
    for (const detection of found) {
      expect(detection.span.start >= start + shaped.length || detection.span.end <= start).toBe(true);
    }
  });

  it("reads an id-shaped link placeholder through its closing bracket", () => {
    const text = `[${config.siteKind}_${config.id.shapedAlphabet.slice(0, 4)} example.com] rest`;
    const ranges = detector.placeholderRanges(text);
    expect(ranges).toEqual([{ start: 0, end: text.indexOf("]") + 1 }]);
  });
});

describe("time", () => {
  // Every scan is one pass: each hostile text, about 100,000 units, finishes well inside the limit (a quadratic path at
  // this size takes minutes).
  const repeated = (piece, count) => piece.repeat(count);
  const hostile = [
    repeated("[", 100_000),
    repeated("](", 50_000),
    repeated("http://", 14_000),
    "http://a" + repeated(")", 100_000),
    "https://example.com/" + repeated("%", 100_000),
    "https://" + repeated("@", 100_000),
    "https://example.com/" + repeated("?a=", 33_000),
    "https://example.com/#" + repeated("?a=", 33_000),
    repeated("<https://", 11_000),
    repeated("href=\"", 16_000),
    repeated("[CODE_a", 14_000),
    "https://" + repeated("a.", 50_000),
    "https://example.com/" + repeated("login/", 16_000),
    "[a](https://example.com/" + repeated("login/", 16_000) + ")",
    "https://example.com/?" + repeated("u=https%3A%2F%2Fx.example%2F%3Ft%3D1&", 2_500),
    "https://example.com/?" + repeated("r=https%3A%2F%2Fx.example%2F%3Ft%3D1&", 2_500),
    "https://example.com/?url=" + repeated("https://a.example/?url=", 4_300),
    "https://example.com/?url=" + repeated("https%3A%2F%2Fa.example%2F%3Furl%3D", 2_800),
    "[" + repeated("a/b… ", 20_000) + "](https://example.com/?t=1)",
    "[" + repeated("example.com/… ", 7_000) + "](https://example.com/?" + repeated("t=1&", 25_000) + ")",
    "[" + repeated("7f3a9c2e11 ", 9_000) + "](https://example.com/?t=" + repeated("7f3a9c2e11-", 9_000) + ")",
    "[" + repeated("https://a.example/?t=1 ", 4_300) + "](https://example.com/x?token=1)",
    "https://example.com/?r=" + repeated("a@b.", 25_000),
    "[" + repeated("https://a.example/?t=1 ", 4_300) + "](https://example.com/x)",
    repeated("1 ", 50_000),
    repeated("1-", 50_000),
    repeated("4111 ", 20_000),
    repeated("123 ", 25_000),
    repeated("code 482193 ", 8_300),
    repeated("pin ", 25_000),
    repeated("unique_id", 11_000),
    repeated("password:", 11_000),
    repeated("password ", 11_000),
    "(" + repeated("password: Xk7mQ2) ", 5_500),
    repeated("| password | ", 8_300),
    repeated("password: \"", 9_000),
    repeated("password:\n", 10_000),
    "password: " + repeated("a1", 50_000),
    repeated("token: AbcdefghijkLmn ", 4_500),
    repeated("password\n", 11_000),
    repeated("A-", 50_000),
    repeated("パスワードは：", 14_000),
    repeated("FY2024 Q4-2024 ", 6_700),
    repeated("password: «", 10_000),
    repeated("password: „", 10_000),
    repeated("password: “", 10_000),
    repeated("password: 「", 10_000),
    repeated("【パスワード】", 14_000),
    repeated("pwd:1", 20_000),
    repeated("postal code ", 9_000),
    repeated("password\n \n", 10_000),
    repeated("password:\r\n\r\n", 8_000),
    repeated("new_series_event_id", 5_000),
    repeated("a://b:", 16_000),
    repeated("Bearer sk-Ab9 ", 7_000),
  ];
  it.each(hostile.map((text, index) => [index, text]))("finishes hostile text %i in linear time", (_index, text) => {
    expect(timed(() => detector.detectInSentText(text)).elapsed).toBeLessThan(BUDGET_MS);
  });
  // One long run a credential rule keeps measuring: a key prefix whose body runs on through every later prefix,
  // recovery cues whose windows overlap, key headers with one end line after them all, and token starts back to back.
  // Each is found, so the run is measured, not skipped.
  const credentialRuns = [
    repeated("sk-", 33_000),
    repeated("backup codes a1b2c3 ", 5_000),
    repeated("-----BEGIN " + "PRIVATE KEY-----\nAAAA\n", 3_000) + "-----END " + "PRIVATE KEY-----",
    repeated("ey" + "Ja.", 20_000),
  ];
  it.each(credentialRuns.map((text, index) => [index, text]))("finds credential run %i in linear time", (_index, text) => {
    const { result: found, elapsed } = timed(() => detector.detectInSentText(text));
    // About 0.1 s here; a lost run memo makes the first run quadratic (about 6 s), so the bound is tighter than above.
    expect(elapsed).toBeLessThan(1000);
    expect(found.length).toBeGreaterThan(0);
  });
});
