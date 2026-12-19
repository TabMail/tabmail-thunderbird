/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// placeholder.js - one hidden value's stand-in in model text, and the patterns of an unresolved answer.
// Follows iOS Shared/AI/PrivacyFilter/PrivacyPlaceholder.swift (PrivacyPlaceholder and PrivacyPlaceholderPatterns).

import { PrivacyFilterError } from "./config.js";

/** `[KIND_id]`, or for the site kind `[LINK_id site]` / `[LINK_id]`. `id` is the keyed id (`keyedId.js`), as written:
 * lower case. A frozen value; two with the same kind, id and site are the same placeholder (`placeholderKey`). */
export function makePlaceholder(kind, id, site = null) {
  return Object.freeze({ kind, id, site });
}

/** The written placeholder: the only spelling the filter writes. Restore fills it, and its id in any letter case. */
export function placeholderText(placeholder) {
  return placeholder.site !== null ? `[${placeholder.kind}_${placeholder.id} ${placeholder.site}]` : `[${placeholder.kind}_${placeholder.id}]`;
}

/** Every spelling restore fills (ids read lower case): the written one, and for a placeholder with a site also the one
 * with no site. */
export function fillableSpellings(placeholder) {
  if (placeholder.site === null) return [placeholderText(placeholder)];
  return [placeholderText(placeholder), `[${placeholder.kind}_${placeholder.id}]`];
}

/** A key that is equal exactly when two placeholders are (Swift's Hashable). */
export function placeholderKey(placeholder) {
  return JSON.stringify([placeholder.kind, placeholder.id, placeholder.site]);
}

/** The key of a kind and an id, whatever the site: one id names one value per kind in a context. */
export function idKey(kind, id) {
  return `${kind}\u0000${id}`;
}

/** A character class holding exactly `characters`, each escaped, so no config character acts as a range or an operator.
 * For a `u`-flag regular expression. */
export function characterClass(characters) {
  const seen = new Set();
  let body = "";
  for (const c of characters) {
    const value = c.codePointAt(0);
    if (seen.has(value)) continue;
    seen.add(value);
    body += `\\u{${value.toString(16)}}`;
  }
  return `[${body}]`;
}

/** The id grammar, built from the config's parts: the tokens a text holds, and the token-shaped forms that make an
 * answer unresolved. */
export class PrivacyPlaceholderPatterns {
  constructor(config) {
    const kinds = config.kinds.map((kind) => kind.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&")).join("|");
    // An id character in either letter case: an id is read in any case, with no alias for i, l or o.
    const idCharacter = characterClass(config.id.alphabet + config.id.alphabet.toUpperCase());
    const id = `${idCharacter}{${config.id.length}}`;
    const site = `${characterClass(config.site.characters)}+(?:\\.${characterClass(config.site.characters)}+)*`;
    try {
      /** `[` + a configured kind + `_` + a run of lower-case letters and digits, or exactly one id's length of id
       * characters in any case, + `]` or a space: any token-shaped run. An upper-case run of another length (ordinary
       * text such as `[PHONE_NUMBER]`) is not one. */
      this.tokenShaped = new RegExp(`\\[(?:${kinds})_(?:${characterClass(config.id.shapedAlphabet)}+|${id})[\\] ]`, "u");
      /** A token: `[KIND_id]`, or `[LINK_id site]` for the site kind only. */
      this.token = new RegExp(`\\[(${kinds})_(${id})(?: (${site}))?\\]`, "gu");
    } catch {
      throw new PrivacyFilterError("invalidConfig", "patterns");
    }
    this.siteKind = config.siteKind;
    /** `[` + the site kind + one space: the start of a link placeholder whose id was dropped. */
    this.tagDroppedLinkStart = `[${config.siteKind} `;
    /** The host characters of an id-dropped link: the site characters in either case, and the dot. */
    this.hostCharacters = new Set(Array.from(config.site.characters + config.site.characters.toUpperCase() + "."));
  }

  /** The tokens `text` holds as written, left to right: `{ kind, id, site }`, the id read lower case. A site on a kind
   * that has none makes no token. */
  tokens(text) {
    const found = [];
    for (const match of text.matchAll(this.token)) {
      const site = match[3] ?? null;
      if (site !== null && match[1] !== this.siteKind) continue;
      found.push({ kind: match[1], id: match[2].toLowerCase(), site });
    }
    return found;
  }

  /** Whether `text` holds `[` + the site kind + one space + a run of host characters with a dot in it + `]`. A scan, not a
   * regular expression: a host run holding dots would make a pattern backtrack on a long run with no closing bracket. */
  holdsTagDroppedLink(text) {
    const start = this.tagDroppedLinkStart;
    let index = 0;
    while (index + start.length <= text.length) {
      if (!text.startsWith(start, index)) {
        index += 1;
        continue;
      }
      let cursor = index + start.length;
      let sawDot = false;
      while (cursor < text.length && this.hostCharacters.has(text[cursor])) {
        if (text[cursor] === ".") sawDot = true;
        cursor += 1;
      }
      if (sawDot && cursor < text.length && text[cursor] === "]") return true;
      index = cursor;
    }
    return false;
  }
}

const BACKSLASH = 0x5c;
const NORMALIZER_SPACES = new Set([" ", " ", " ", " ", " ", " ", "​", " ", " ", " ", "　"]);

/** Whether a UTF-16 unit is ASCII punctuation, which a Markdown backslash escapes. */
function isASCIIPunctuation(unit) {
  return (unit >= 0x21 && unit <= 0x2f) || (unit >= 0x3a && unit <= 0x40) || (unit >= 0x5b && unit <= 0x60) || (unit >= 0x7b && unit <= 0x7e);
}

/** One scalar as the answer normalizer folds it. NFKC already gives `...` for `…` and a plain space for most of the
 * special spaces; the cases below mirror `normalizeUnicode`'s own list so the two cannot drift apart. */
function foldedScalar(scalar) {
  const folded = scalar.normalize("NFKC");
  if (folded === "【") return "[";
  if (folded === "】") return "]";
  if (folded === "…") return "...";
  if (NORMALIZER_SPACES.has(folded)) return " ";
  return folded;
}

/**
 * A text read as the apps' answer normalizer would show it, for the placeholder grammar only: each Unicode scalar folded
 * alone (NFKC, then `normalizeUnicode`'s own replacements: `【` and `】` to `[` and `]`, the special spaces to a space,
 * `…` to `...`), and a Markdown escape (a backslash before ASCII punctuation) read as the character it escapes. Every
 * projected unit keeps the source units it came from, so a match maps back to the literal's written spelling. The literal
 * rule and the answer check read text through this one projection.
 * Follows iOS PrivacyLiteralProjection (Shared/AI/PrivacyFilter/PrivacyPlaceholder.swift).
 */
export class PrivacyLiteralProjection {
  /** @param {string} source */
  constructor(source) {
    let units = "";
    const starts = [];
    const ends = [];
    let index = 0;
    while (index < source.length) {
      const unit = source.charCodeAt(index);
      let end = index + 1;
      if (unit >= 0xd800 && unit <= 0xdbff && end < source.length) {
        const next = source.charCodeAt(end);
        if (next >= 0xdc00 && next <= 0xdfff) end += 1;
      }
      if (unit === BACKSLASH && end < source.length && isASCIIPunctuation(source.charCodeAt(end))) {
        units += source[end];
        starts.push(index);
        ends.push(end + 1);
        index = end + 1;
        continue;
      }
      const folded = foldedScalar(source.slice(index, end));
      for (let i = 0; i < folded.length; i++) {
        starts.push(index);
        ends.push(end);
      }
      units += folded;
      index = end;
    }
    /** The projected text. */
    this.units = units;
    this.starts = starts;
    this.ends = ends;
  }

  /** The source units of a non-empty range of projected units. */
  sourceRange(start, end) {
    return { start: this.starts[start], end: this.ends[end - 1] };
  }
}
