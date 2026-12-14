/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// placeholder.js - one hidden value's stand-in in model text, and the patterns of an unresolved answer.
// Follows iOS Shared/AI/PrivacyFilter/PrivacyPlaceholder.swift (PrivacyPlaceholder and PrivacyPlaceholderPatterns).

import { PrivacyFilterError } from "./config.js";

/** `[KIND_tag]`, or for the site kind `[LINK_tag site]` / `[LINK_tag]`. A frozen value; two with the same kind, tag and
 * site are the same placeholder (`placeholderKey`). */
export function makePlaceholder(kind, tag, site = null) {
  return Object.freeze({ kind, tag, site });
}

/** The written placeholder: the only spelling the filter writes and the only one restore fills. */
export function placeholderText(placeholder) {
  return placeholder.site !== null ? `[${placeholder.kind}_${placeholder.tag} ${placeholder.site}]` : `[${placeholder.kind}_${placeholder.tag}]`;
}

/** Every spelling restore fills: the written one, and for a placeholder with a site also the one with no site. */
export function fillableSpellings(placeholder) {
  if (placeholder.site === null) return [placeholderText(placeholder)];
  return [placeholderText(placeholder), `[${placeholder.kind}_${placeholder.tag}]`];
}

/** A key that is equal exactly when two placeholders are (Swift's Hashable). */
export function placeholderKey(placeholder) {
  return JSON.stringify([placeholder.kind, placeholder.tag, placeholder.site]);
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

/** The two pattern-shaped forms that make an answer unresolved, built from the config's parts. */
export class PrivacyPlaceholderPatterns {
  constructor(config) {
    const kinds = config.kinds.map((kind) => kind.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&")).join("|");
    try {
      /** `[` + a configured kind + `_` + a run of tag-alphabet characters + `]` or a space: any tag-shaped placeholder. */
      this.tagShaped = new RegExp(`\\[(?:${kinds})_${characterClass(config.tag.alphabet)}+[\\] ]`, "u");
    } catch {
      throw new PrivacyFilterError("invalidConfig", "patterns");
    }
    /** `[` + the site kind + one space: the start of a link placeholder whose tag was dropped. */
    this.tagDroppedLinkStart = `[${config.siteKind} `;
    /** The host characters of a tag-dropped link: the site characters in either case, and the dot. */
    this.hostCharacters = new Set(Array.from(config.site.characters + config.site.characters.toUpperCase() + "."));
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
