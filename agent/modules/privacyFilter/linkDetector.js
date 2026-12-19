/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// linkDetector.js - the links in a sent text that carry personal data.
// Follows iOS Shared/AI/PrivacyFilter/PrivacyLinkDetector.swift, PrivacyLinkDetector+Judging.swift and
// PrivacyLinkDetector+LabelWords.swift. Judged on what each link carries, never on its words. Forms read, in this order,
// a later one never inside an earlier one: Markdown `[label](url)` (through the one scanner of that grammar,
// `markdownLinkRanges`; a link written in the label is read with the label's escapes undone), then bare `http(s)://` and
// `mailto:` links, which also covers a `<url>` and an HTML `href` value (a link ends at `<`, `>` and `"`). Every scan is
// one pass over the text. Texts are read by UTF-16 unit; ranges are `{ start, end }`.

import { markdownLinkRanges, markdownUnescaped } from "../markdownLinks.js";
import { inRanges } from "./config.js";
import { PrivacyRandomDetector } from "./randomDetector.js";
import { siteForHost } from "./site.js";
import { asciiLowercased, parseURL, unitSet } from "./urlParts.js";

const DOT = 0x2e, AT = 0x40, SLASH = 0x2f, LESS_THAN = 0x3c, GREATER_THAN = 0x3e, BACKSLASH = 0x5c, AMPERSAND = 0x26;

const isLead = (unit) => unit >= 0xd800 && unit <= 0xdbff;
const isTrail = (unit) => unit >= 0xdc00 && unit <= 0xdfff;
const isASCIIDigit = (unit) => unit >= 0x30 && unit <= 0x39;
const isASCIIUpper = (unit) => unit >= 0x41 && unit <= 0x5a;
const isASCIILetter = (unit) => isASCIIUpper(unit) || (unit >= 0x61 && unit <= 0x7a);
// Letters and marks of any script, and punctuation, from the runtime's Unicode tables (iOS reads the general category).
const LETTER = /^[\p{L}\p{M}]$/u;
const PUNCTUATION = /^\p{P}$/u;
const span = (start, end) => ({ start, end });
const isEmpty = (range) => range.end <= range.start;

/** Text with its writer's escapes undone (`\x` pairs in a Markdown label, `&` entities), and for each decoded unit the
 * view range of what was written for it. */
class DecodedText {
  constructor() {
    this.units = "";
    this.writtenStart = [];
    this.writtenEnd = [];
  }

  /** The written view range of a non-empty decoded range. */
  written(range) {
    return span(this.writtenStart[range.start], this.writtenEnd[range.end - 1]);
  }
}

export class PrivacyLinkDetector {
  constructor(config) {
    this.config = config;
    this.randoms = new PrivacyRandomDetector(config);
    const link = (this.link = config.detection.link);
    /** Each scheme's prefix as written before its address (`https://`, `mailto:`), lower case. */
    this.prefixes = [...link.schemes.map((scheme) => `${scheme}://`), `${link.mailtoScheme}:`];
    this.endUnits = unitSet(link.endCharacters);
    this.trailingUnits = unitSet(link.trailingPunctuation);
    this.brackets = link.bracketPairs.map((pair) => ({ open: pair.charCodeAt(0), close: pair.charCodeAt(1) }));
    this.identifierUnits = unitSet(link.identifierCharacters);
    this.hexUnits = unitSet(link.hexCharacters);
    this.wordSeparatorUnits = unitSet(link.wordSeparators);
    this.pieceSeparatorUnits = unitSet(link.identifierPieceSeparators);
    this.emailLocalUnits = unitSet(link.emailLocalCharacters);
    this.emailDomainUnits = unitSet(link.emailDomainCharacters);
    this.joinerScalars = new Set(Array.from(link.labelWordJoiners));
    this.entities = link.ampersandEntities;
    const separators = new Set(Array.from(link.wordSeparators));
    /** Each auth word as its non-empty pieces between the word separators. */
    this.authWordPieces = link.authWords.map((word) => splitOmittingEmpty(Array.from(word), (c) => separators.has(c)).map((piece) => piece.join("")));
  }

  /** The hidden links of `view` and the label words hidden with them (no two overlap), as
   * `{ links: [{ span, evidence, site, spreads }], extents }`: every link's extent in the view, kept links and every
   * Markdown destination included, is text no other kind may take. */
  find(view) {
    const units = view.text;
    const taken = new Uint8Array(units.length);
    const found = [];
    const extents = [];

    // Markdown links: a link written in the label is judged on the decoded label and replaced as written; the
    // destination is judged unescaped and with its `&` entities read as `&` (one `<...>` pair left out) and replaced as
    // written. A destination that is not a link, or holds a character that ends a candidate, is left for the later forms.
    const scalars = Array.from(units);
    const unitOffset = [0];
    for (const scalar of scalars) unitOffset.push(unitOffset[unitOffset.length - 1] + scalar.length);
    for (const markdown of markdownLinkRanges(scalars)) {
      const source = span(unitOffset[markdown.source.start], unitOffset[markdown.source.end]);
      const labelRange = span(unitOffset[markdown.label.start], unitOffset[markdown.label.end]);
      let destination = span(unitOffset[markdown.destination.start], unitOffset[markdown.destination.end]);
      if (!isEmpty(destination)) extents.push(destination);
      // The `[label]` is claimed whatever the destination is.
      for (let i = source.start; i < Math.min(labelRange.end + 1, source.end); i++) taken[i] = 1;
      const label = this.decoded(units, labelRange, true);
      // Links written in the label, judged on their own unless the destination is hidden, whose label words then
      // cover them.
      const judgeLabelLinks = () => {
        for (const range of this.bareLinks(label.units, new Uint8Array(label.units.length))) {
          extents.push(label.written(range));
          this.judge(label.units.slice(range.start, range.end), label.written(range), found);
        }
      };
      let url = markdownUnescaped(scalars, markdown.destination);
      url = this.decoded(url, span(0, url.length), false).units;
      if (destination.end - destination.start >= 2 && units.charCodeAt(destination.start) === LESS_THAN
        && units.charCodeAt(destination.end - 1) === GREATER_THAN && url.length >= 2) {
        destination = span(destination.start + 1, destination.end - 1);
        url = url.slice(1, url.length - 1);
      }
      let control = false;
      for (let i = destination.start; i < destination.end; i++) if (this.isControl(units.charCodeAt(i))) control = true;
      const parts = isEmpty(destination) || control ? null : parseURL(url, this.link.schemes, this.link.mailtoScheme);
      if (!parts) {
        judgeLabelLinks();
        continue;
      }
      for (let i = source.start; i < source.end; i++) taken[i] = 1;
      if (!this.hasPrivatePart(parts, true)) {
        judgeLabelLinks();
        continue;
      }
      const site = this.siteOf(parts);
      const words = this.labelWords(label);
      found.push({ span: destination, evidence: words.length === 0 ? destination : source, site, spreads: true });
      for (const word of words) found.push({ span: word.range, evidence: source, site, spreads: word.spreads });
    }

    // Bare links, without the punctuation that ends their sentence, judged with `&` entities read as `&` and replaced as
    // written. This also finds a `<url>` (the angle brackets end it) and an HTML `href` value (the quote ends it, or is
    // trimmed as punctuation).
    for (const range of this.bareLinks(units, taken)) {
      extents.push(range);
      this.judge(this.decoded(units, range, false).units, range, found);
    }
    return { links: found, extents };
  }

  // Finding one link

  /** The ranges of the bare links in `units` outside `taken`: a scheme prefix (ASCII case ignored) up to an end
   * character or taken text, less the punctuation that ends a sentence and closing brackets the link does not open. */
  bareLinks(units, taken) {
    const links = [];
    let index = 0;
    while (index < units.length) {
      const prefix = taken[index] ? null : this.prefixLength(units, index);
      if (prefix === null) {
        index += 1;
        continue;
      }
      let end = index + prefix;
      while (end < units.length && !taken[end] && !this.isEnd(units.charCodeAt(end))) end += 1;
      end = this.trimmedEnd(units, index, end);
      if (end > index + prefix) {
        links.push(span(index, end));
        index = end;
      } else {
        index += 1;
      }
    }
    return links;
  }

  /** Adds `url` (found at `range`) to `found` when it has a private part. */
  judge(url, range, found) {
    const parts = parseURL(url, this.link.schemes, this.link.mailtoScheme);
    if (!parts || !this.hasPrivatePart(parts, true)) return;
    found.push({ span: range, evidence: range, site: this.siteOf(parts), spreads: true });
  }

  // Scanning helpers

  /** `units` in `range` with each `&` entity read as `&`, and with `backslashEscapes` each `\x` pair read as `x`. */
  decoded(units, range, backslashEscapes) {
    const text = new DecodedText();
    const append = (decoded, written) => {
      for (let i = 0; i < decoded.length; i++) {
        text.units += decoded[i];
        text.writtenStart.push(written.start);
        text.writtenEnd.push(written.end);
      }
    };
    let index = range.start;
    while (index < range.end) {
      if (backslashEscapes && units.charCodeAt(index) === BACKSLASH && index + 1 < range.end) {
        const isPair = isLead(units.charCodeAt(index + 1)) && index + 2 < range.end && isTrail(units.charCodeAt(index + 2));
        const end = index + (isPair ? 3 : 2);
        append(units.slice(index + 1, end), span(index, end));
        index = end;
        continue;
      }
      if (units.charCodeAt(index) === AMPERSAND) {
        const rest = units.slice(index, range.end);
        const entity = this.entities.find((e) => rest.startsWith(e));
        if (entity !== undefined) {
          append("&", span(index, index + entity.length));
          index += entity.length;
          continue;
        }
      }
      append(units[index], span(index, index + 1));
      index += 1;
    }
    return text;
  }

  /** The length of the scheme prefix starting at `index` (ASCII case ignored), or null. */
  prefixLength(units, index) {
    for (const prefix of this.prefixes) {
      if (index + prefix.length > units.length) continue;
      if (asciiLowercased(units.slice(index, index + prefix.length)) === prefix) return prefix.length;
    }
    return null;
  }

  /** Whitespace, a control character, or a configured end character (a UTF-16 unit). */
  isEnd(unit) {
    return this.endUnits.has(unit) || this.isControl(unit) || this.isWhitespace(unit);
  }

  isControl(value) {
    return inRanges(this.config.detection.candidateEndRanges, value);
  }

  isWhitespace(value) {
    return inRanges(this.config.detection.whitespaceRanges, value);
  }

  /** `end` moved back past sentence punctuation and past closing brackets the link does not open. */
  trimmedEnd(units, start, end) {
    // Open minus close count of each pair over the link as it stands, updated as its end moves back.
    const balance = this.brackets.map((pair) => {
      let count = 0;
      for (let i = start; i < end; i++) {
        const unit = units.charCodeAt(i);
        if (unit === pair.open) count += 1;
        else if (unit === pair.close) count -= 1;
      }
      return count;
    });
    while (end > start) {
      const last = units.charCodeAt(end - 1);
      if (this.trailingUnits.has(last)) {
        end -= 1;
        continue;
      }
      const pairIndex = this.brackets.findIndex((pair) => pair.close === last);
      if (pairIndex >= 0 && balance[pairIndex] < 0) {
        balance[pairIndex] += 1;
        end -= 1;
        continue;
      }
      break;
    }
    return end;
  }

  // Judging (PrivacyLinkDetector+Judging.swift): what makes a link hidden is a private part, which is a credential- or
  // identity-named parameter's value, an email address, an identifier-shaped component or host label, what follows an
  // auth word in the path or a hash route, userinfo, a `mailto:` address's identifier tag, or a parameter value that is
  // itself a link with one of these.

  /** Whether the link has a private part. A parameter value that is itself a link is read one level deep only. */
  hasPrivatePart(parts, readsNestedLinks) {
    const names = parts.parameters.map((p) => p.name);
    const values = parts.parameters.map((p) => p.value).filter((v) => !isEmpty(v.range));
    // A component whose percent-encoding is malformed cannot be judged, so it is private.
    const all = [parts.userinfo, parts.host, parts.query, parts.fragment, parts.routeQuery, parts.mailtoAddress].filter(Boolean)
      .concat(parts.pathSegments, parts.routeSegments, names, values);
    if (all.some((p) => p.decoded === null)) return true;
    if (parts.userinfo && !isEmpty(parts.userinfo.range)) return true;
    // A listed parameter name with a value.
    if (parts.parameters.some((p) => !isEmpty(p.value.range) && p.name.decoded !== null && this.isListedName(p.name.decoded))) return true;
    // An email address or an identifier in a component a value can sit in, or in a host label.
    const judged = names.concat(values, parts.pathSegments, parts.routeSegments, parts.fragmentPath ? [parts.fragmentPath] : []);
    if (judged.some((p) => p.decoded !== null && (this.emailAddress(p.decoded) !== null || this.holdsIdentifier(p.decoded)))) return true;
    if (parts.host && parts.host.decoded !== null && parts.host.decoded.split(".").filter((l) => l !== "").some((l) => this.holdsIdentifier(l))) return true;
    // A `mailto:` address's `+` tag, read on the decoded address.
    if (parts.mailtoAddress && parts.mailtoAddress.decoded !== null && this.hasIdentifierTag(parts.mailtoAddress.decoded)) return true;
    // A parameter value that is a link, or a relative link starting with `/`: a `mailto:` naming an address carries that
    // address; any other link counts when it has a private part of its own.
    if (readsNestedLinks) {
      for (const value of values) {
        if (value.decoded === null) continue;
        // A relative link (`/verify?code=...`) is read with the first scheme and an empty host in front.
        let inner = value.decoded;
        if (inner.charCodeAt(0) === SLASH) inner = this.prefixes[0] + inner;
        if (this.prefixLength(inner, 0) === null) continue;
        const innerParts = parseURL(inner, this.link.schemes, this.link.mailtoScheme);
        if (!innerParts) continue;
        const address = innerParts.mailtoAddress ? innerParts.mailtoAddress.decoded : null;
        const addresses = address === null ? [] : address.split(this.link.mailtoAddressSeparator).filter((a) => a !== "");
        if (addresses.some((a) => this.emailAddress(a) !== null)) return true;
        if (this.hasPrivatePart(innerParts, false)) return true;
      }
    }
    // Anything after the first auth word: for one in the path, a later segment (hash route segments included), the
    // query, any parameter or a hash route's query; for one in a hash route, a later route segment or the route's query.
    // A plain anchor does not follow it.
    const segments = parts.pathSegments.concat(parts.routeSegments);
    const position = segments.findIndex((segment) => this.isAuthSegment(segment));
    if (position >= 0) {
      if (position + 1 < segments.length) return true;
      if (position < parts.pathSegments.length) return parts.query !== null || values.length > 0 || parts.routeQuery !== null;
      return parts.routeQuery !== null;
    }
    return false;
  }

  /** Whether a parameter name is listed: as a whole (ASCII case ignored) or, for an entry of two or more characters, as
   * one of its `wordPieces`. */
  isListedName(name) {
    const lower = asciiLowercased(name);
    const pieces = this.wordPieces(name);
    return this.link.parameterNames.some((entry) => entry === lower || (Array.from(entry).length >= 2 && pieces.includes(entry)));
  }

  /** The non-empty pieces of a name or segment, ASCII lower-cased: split at the word separators and where an ASCII
   * lower-case letter or digit is followed by an ASCII upper-case one (`verificationCode`, `resetPassword`). */
  wordPieces(text) {
    const pieces = [""];
    let previous = null;
    for (let i = 0; i < text.length; i++) {
      const unit = text.charCodeAt(i);
      if (this.wordSeparatorUnits.has(unit)) {
        pieces.push("");
      } else {
        if (previous !== null && isASCIIUpper(unit) && (isASCIIDigit(previous) || (isASCIILetter(previous) && !isASCIIUpper(previous)))) pieces.push("");
        pieces[pieces.length - 1] += text[i];
      }
      previous = this.wordSeparatorUnits.has(unit) ? null : unit;
    }
    return pieces.filter((p) => p !== "").map(asciiLowercased);
  }

  /** Whether a path or route segment holds an auth word: the word's pieces as a run of whole pieces of the segment
   * between the word separators, ASCII case ignored (`reset-password`, `sign-in-link`, `login.php`). */
  isAuthSegment(segment) {
    if (segment.decoded === null) return false;
    const pieces = this.wordPieces(segment.decoded);
    return this.authWordPieces.some((word) => {
      if (word.length === 0 || word.length > pieces.length) return false;
      for (let start = 0; start <= pieces.length - word.length; start++) {
        if (word.every((piece, i) => pieces[start + i] === piece)) return true;
      }
      return false;
    });
  }

  /** The site a hidden link's placeholder shows: from the percent-decoded host, or for `mailto:` from the first
   * address's domain. No site when a label of the site is itself an identifier. */
  siteOf(parts) {
    let host = null;
    if (parts.host) {
      host = parts.host.decoded;
    } else if (parts.mailtoAddress && parts.mailtoAddress.decoded !== null) {
      const address = parts.mailtoAddress.decoded;
      const first = address.split(this.link.mailtoAddressSeparator)[0];
      const atIndex = first.lastIndexOf("@");
      if (atIndex >= 0) host = first.slice(atIndex + 1);
    }
    if (host === null) return null;
    const site = siteForHost(host, this.config.site);
    if (site === null) return null;
    return site.split(".").filter((l) => l !== "").some((l) => this.holdsIdentifier(l)) ? null : site;
  }

  // Identifiers and addresses

  /** Whether `text` holds an identifier: a value the random-value rule hides, a run of identifier characters at least
   * the mixed minimum long with a piece (between the piece separators) holding both an ASCII letter and digit, or a run
   * of hex characters at least the hex minimum long holding a digit. A slug of words and numbers (`top-10-tips`) is not
   * one. The random-value test only adds: a part private by the other two stays private. */
  holdsIdentifier(text) {
    if (this.randoms.holdsRandomValue(text)) return true;
    let length = 0, hasMixedPiece = false, pieceDigit = false, pieceLetter = false;
    for (let i = 0; i <= text.length; i++) {
      const unit = i < text.length ? text.charCodeAt(i) : 0;
      if (i < text.length && this.identifierUnits.has(unit)) {
        length += 1;
        if (this.pieceSeparatorUnits.has(unit)) {
          pieceDigit = false;
          pieceLetter = false;
        } else {
          pieceDigit = pieceDigit || isASCIIDigit(unit);
          pieceLetter = pieceLetter || isASCIILetter(unit);
          hasMixedPiece = hasMixedPiece || (pieceDigit && pieceLetter);
        }
        continue;
      }
      if (length >= this.link.mixedIdentifierMinimum && hasMixedPiece) return true;
      length = 0;
      hasMixedPiece = false;
      pieceDigit = false;
      pieceLetter = false;
    }
    let hexLength = 0, hexDigit = false;
    for (let i = 0; i <= text.length; i++) {
      const unit = i < text.length ? text.charCodeAt(i) : 0;
      if (i < text.length && this.hexUnits.has(unit)) {
        hexLength += 1;
        hexDigit = hexDigit || isASCIIDigit(unit);
        continue;
      }
      if (hexLength >= this.link.hexIdentifierMinimum && hexDigit) return true;
      hexLength = 0;
      hexDigit = false;
    }
    return false;
  }

  /** The first email address held in `text`, with or without text glued around it (`jane@example.com。`): around an `@`,
   * the longest run of the configured local characters before it and of domain characters and dots after it (less its
   * final dots), when that is a non-empty local part and two or more non-empty labels. */
  emailAddress(text) {
    for (let atIndex = 0; atIndex < text.length; atIndex++) {
      if (text.charCodeAt(atIndex) !== AT) continue;
      let start = atIndex;
      while (start > 0 && this.emailLocalUnits.has(text.charCodeAt(start - 1))) start -= 1;
      let end = atIndex + 1;
      while (end < text.length && (this.emailDomainUnits.has(text.charCodeAt(end)) || text.charCodeAt(end) === DOT)) end += 1;
      while (end > atIndex + 1 && text.charCodeAt(end - 1) === DOT) end -= 1;
      const labels = text.slice(atIndex + 1, end).split(".");
      if (start < atIndex && labels.length >= 2 && labels.every((l) => l !== "")) return text.slice(start, end);
    }
    return null;
  }

  /** Whether an address's `+` tag (between its first `+` and its last `@`) holds an identifier. */
  hasIdentifierTag(address) {
    const atIndex = address.lastIndexOf("@");
    if (atIndex < 0) return false;
    const plusIndex = address.slice(0, atIndex).indexOf("+");
    if (plusIndex < 0) return false;
    return this.holdsIdentifier(address.slice(plusIndex + 1, atIndex));
  }

  // Label words (PrivacyLinkDetector+LabelWords.swift)

  /** The words of a hidden Markdown link's label hidden with it: `[{ range, spreads }]`, `range` the word's written view
   * range without the punctuation around it, `spreads` only when the word is an identifier holding no email address.
   * Words are split at whitespace and control characters and trimmed of the punctuation at either end; a word stays
   * only when what is left is letters (and marks) of any script, joined at most by single configured joiners (`don't`,
   * `re-use`). Every other word is hidden, so no digit, address or path in the label reaches the model. */
  labelWords(label) {
    // Each code point of the label with its decoded unit range.
    const scalars = [];
    let offset = 0;
    for (const scalar of label.units) {
      scalars.push({ scalar, units: span(offset, offset + scalar.length) });
      offset += scalar.length;
    }
    const words = [];
    let wordStart = null;
    for (let position = 0; position <= scalars.length; position++) {
      const isBreak = position === scalars.length
        || this.isWhitespace(scalars[position].scalar.codePointAt(0)) || this.isControl(scalars[position].scalar.codePointAt(0));
      if (!isBreak && wordStart === null) wordStart = position;
      if (!isBreak || wordStart === null) continue;
      const start = wordStart;
      wordStart = null;
      let lower = start, upper = position;
      while (lower < upper && PUNCTUATION.test(scalars[lower].scalar)) lower += 1;
      while (upper > lower && PUNCTUATION.test(scalars[upper - 1].scalar)) upper -= 1;
      if (lower >= upper || this.isPlainWord(scalars.slice(lower, upper).map((s) => s.scalar))) continue;
      const units = span(scalars[lower].units.start, scalars[upper - 1].units.end);
      const word = label.units.slice(units.start, units.end);
      words.push({ range: label.written(units), spreads: this.holdsIdentifier(word) && this.emailAddress(word) === null });
    }
    return words;
  }

  /** Letters and marks only, each configured joiner standing between two of them. */
  isPlainWord(scalars) {
    for (let index = 0; index < scalars.length; index++) {
      if (LETTER.test(scalars[index])) continue;
      if (!(this.joinerScalars.has(scalars[index]) && index > 0 && index + 1 < scalars.length
        && LETTER.test(scalars[index - 1]) && LETTER.test(scalars[index + 1]))) return false;
    }
    return true;
  }
}

/** Swift's `split(whereSeparator:)` with its default: empty pieces left out. */
function splitOmittingEmpty(items, isSeparator) {
  const pieces = [[]];
  for (const item of items) {
    if (isSeparator(item)) pieces.push([]);
    else pieces[pieces.length - 1].push(item);
  }
  return pieces.filter((piece) => piece.length > 0);
}
