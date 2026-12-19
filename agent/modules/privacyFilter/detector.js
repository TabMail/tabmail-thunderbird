/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// detector.js - every value a sent text carries that is hidden from the AI.
// Follows iOS Shared/AI/PrivacyFilter/PrivacyDetector.swift.

import { PrivacyCardDetector } from "./cardDetector.js";
import { PrivacyCodeDetector } from "./codeDetector.js";
import { PrivacyCredentialDetector } from "./credentialDetector.js";
import { PrivacyCues, scalarText } from "./cues.js";
import { makeDetection } from "./detection.js";
import { PrivacyLinkDetector } from "./linkDetector.js";
import { PrivacyPasswordDetector } from "./passwordDetector.js";
import { PrivacyLiteralProjection, PrivacyPlaceholderPatterns } from "./placeholder.js";
import { PrivacyRandomDetector } from "./randomDetector.js";
import { PrivacyReadingView } from "./readingView.js";

const SPACE = " ";
const CLOSE_BRACKET = "]";

/** Finds the values a sent text carries that are hidden from the AI: links that carry personal data (with the label
 * words hidden with them), one-time codes, recovery codes, passwords and other credentials (after a label or by their
 * shape), and full card numbers. Links come first and own their text:
 * nothing inside a link, hidden or kept, is another kind's. Among the other kinds the longest span wins, and on equal
 * spans the config's kind order. No detection starts inside text shaped like a placeholder. */
export class PrivacyDetector {
  /** Throws `PrivacyFilterError` (`invalidConfig`) where the placeholder patterns cannot be built. */
  constructor(config) {
    this.config = config;
    this.patterns = new PrivacyPlaceholderPatterns(config);
    // The token-shaped pattern, global, to read every match left to right (non-overlapping, as NSRegularExpression's).
    this.tokenShapedAll = new RegExp(this.patterns.tokenShaped.source, "gu");
    this.links = new PrivacyLinkDetector(config);
    this.codes = new PrivacyCodeDetector(config);
    this.passwords = new PrivacyPasswordDetector(config);
    this.cards = new PrivacyCardDetector(config);
    this.credentials = new PrivacyCredentialDetector(config);
    this.randoms = new PrivacyRandomDetector(config);
    this.codeCues = new PrivacyCues(config.detection.code.cues);
    this.nonCues = new PrivacyCues(config.detection.code.nonCues);
  }

  /** `cues` (ranges `{ start, end }`) less each one inside a non-cue phrase (`postal code`). */
  withoutNonCues(cues, text, count) {
    // reach[i]: the furthest end of a non-cue starting at or before i.
    const reach = new Array(count + 1).fill(-1);
    for (const phrase of this.nonCues.matches(text)) reach[phrase.start] = Math.max(reach[phrase.start], phrase.end);
    for (let index = 1; index <= count; index++) reach[index] = Math.max(reach[index], reach[index - 1]);
    return cues.filter((cue) => reach[cue.start] < cue.end);
  }

  /** The detections of `sentText` (a text already through the deletion), with spans in `sentText`, left to right. No
   * two overlap. */
  detectInSentText(sentText) {
    return this.detect(new PrivacyReadingView(sentText, this.config.detection.readThroughRanges), sentText).detections;
  }

  /** The same on the reading view of `sentText`, with what detection read on the way, in view units: the extent of every
   * link found (kept links included) and the placeholder-shaped ranges, as `{ detections, linkExtents, placeholders }`. */
  detect(view, sentText) {
    const units = view.text;
    const count = units.length;
    const placeholders = this.placeholderRanges(units);
    const found = this.links.find(view);
    const linkFindings = clippedAtPlaceholders(found.links.map((link) => ({
      kind: this.config.siteKind, span: link.span, evidence: link.evidence, site: link.site, spreads: link.spreads,
    })), placeholders, count);

    // Text no other kind may take: every link, the app's structures, and placeholder-shaped text.
    const blocked = new Uint8Array(count);
    const blockedRanges = [
      ...found.extents, ...linkFindings.map((finding) => finding.span), ...placeholders,
      ...this.codes.structureRanges(units, (unit) => this.links.isEnd(unit)),
    ];
    for (const range of blockedRanges) for (let i = range.start; i < range.end; i++) blocked[i] = 1;
    const text = scalarText(units);
    const cues = this.withoutNonCues(this.codeCues.matches(text).map((match) => ({ start: match.start, end: match.end })), text, count);
    const candidates = [
      ...this.codes.find(units, cues, blocked).map((code) => ({
        kind: this.config.detection.code.kind, span: code.span, evidence: code.evidence, site: null, spreads: true,
      })),
      ...this.passwords.find(units, text, cues, blocked).map((password) => ({
        kind: this.config.detection.password.kind, span: password.span, evidence: password.evidence, site: null, spreads: true,
      })),
      ...this.cards.find(units, blocked).map((span) => ({
        kind: this.config.detection.card.kind, span, evidence: span, site: null, spreads: true,
      })),
      ...this.credentials.credentials(units, blocked).map((credential) => ({
        kind: this.config.detection.credential.kind, span: credential.span, evidence: credential.evidence, site: null, spreads: true,
      })),
      ...this.credentials.recoveryCodes(units, text, blocked).map((code) => ({
        kind: this.config.detection.recovery.kind, span: code.span, evidence: code.evidence, site: null, spreads: true,
      })),
      ...this.randoms.find(units, blocked).map((span) => ({
        kind: this.config.detection.random.kind, span, evidence: span, site: null, spreads: true,
      })),
    ];

    const findings = [...linkFindings, ...this.resolved(candidates, count)].sort((left, right) => left.span.start - right.span.start);
    const detections = findings.map((finding) => {
      const span = view.sentRange(finding.span.start, finding.span.end);
      // A link's value is read with its writer's escapes undone; any other value as written (a password may hold a
      // backslash).
      const value = finding.kind === this.config.siteKind
        ? this.links.decoded(units, finding.span, true).units : units.slice(finding.span.start, finding.span.end);
      return makeDetection({
        kind: finding.kind,
        span,
        evidence: view.sentRange(finding.evidence.start, finding.evidence.end),
        original: sentText.slice(span.start, span.end),
        site: finding.site,
        spread: finding.spreads ? value : null,
      });
    });
    return { detections, linkExtents: found.extents, placeholders };
  }

  /** The candidates left when overlaps are resolved: longest first, then by the config's kind order, then the earlier; a
   * candidate overlapping one already kept is dropped. Two equal findings are one. */
  resolved(candidates, count) {
    const order = this.config.detection.overlapOrder;
    const rank = (kind) => (order.includes(kind) ? order.indexOf(kind) : order.length);
    const length = (range) => range.end - range.start;
    const ranked = [...candidates].sort((left, right) => {
      if (length(left.span) !== length(right.span)) return length(right.span) - length(left.span);
      if (rank(left.kind) !== rank(right.kind)) return rank(left.kind) - rank(right.kind);
      if (left.span.start !== right.span.start) return left.span.start - right.span.start;
      // The widest evidence for one span (a value found from two labels).
      return length(right.evidence) - length(left.evidence);
    });
    const taken = new Uint8Array(count);
    const kept = [];
    for (const candidate of ranked) {
      let free = true;
      for (let i = candidate.span.start; i < candidate.span.end; i++) if (taken[i]) { free = false; break; }
      if (!free) continue;
      for (let i = candidate.span.start; i < candidate.span.end; i++) taken[i] = 1;
      kept.push(candidate);
    }
    return kept;
  }

  /** The view ranges of text shaped like a placeholder (`[KIND_id]`, `[LINK_id site]`), issued or not, in any spelling
   * the placeholder grammar accepts once the answer normalizer has read it (`PrivacyLiteralProjection`): each range is the
   * text as written. */
  placeholderRanges(source) {
    const projection = new PrivacyLiteralProjection(source);
    const units = projection.units;
    const ranges = [];
    for (const match of units.matchAll(this.tokenShapedAll)) {
      let end = match.index + match[0].length;
      if (units[end - 1] === SPACE) {
        let cursor = end;
        while (cursor < units.length && this.patterns.hostCharacters.has(units[cursor])) cursor += 1;
        if (cursor < units.length && units[cursor] === CLOSE_BRACKET) end = cursor + 1;
      }
      ranges.push(projection.sourceRange(match.index, end));
    }
    return ranges;
  }
}

/** The links without any that start inside text shaped like a placeholder; one that ends inside it ends where it
 * starts, and one holding it whole is kept. */
function clippedAtPlaceholders(findings, placeholders, count) {
  // placeholderStart[i]: where the placeholder-shaped text holding offset i strictly inside it starts.
  const placeholderStart = new Array(count + 1).fill(null);
  for (const range of placeholders) {
    if (range.end - range.start <= 1) continue;
    for (let index = range.start + 1; index < range.end; index++) placeholderStart[index] = range.start;
  }
  const clipped = [];
  for (const finding of findings) {
    if (placeholderStart[finding.span.start] !== null) continue;
    const start = placeholderStart[finding.span.end];
    if (start === null) {
      if (finding.span.end > finding.span.start) clipped.push(finding);
      continue;
    }
    const spanEnd = Math.max(finding.span.start, start);
    const span = { start: finding.span.start, end: spanEnd };
    const evidence = { start: finding.evidence.start, end: Math.max(spanEnd, Math.min(finding.evidence.end, start)) };
    if (span.end > span.start) clipped.push({ ...finding, span, evidence });
  }
  return clipped;
}
