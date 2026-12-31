/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// agent/modules/markdownLinks.js
// Links in converted HTML text: stripHtml writes each as Markdown [label](address),
// and display surfaces unwrap them back to the label. No dependencies, so content
// and background modules alike can import it.

// Link text rules, the same as iOS `EmailFilter.htmlToPlainText` (tabmail-ios #100), so
// the agent and search read a link identically on both platforms.
const WHITE_SPACE_CHAR = /^\p{White_Space}$/u;
// A label splits on whitespace CHARACTERS (grapheme clusters), as Swift's
// `split(whereSeparator: { $0.isWhitespace })` does: a cluster is whitespace when its
// first code point is, so a space carrying a combining or format mark drops with it.
const LINK_LABEL_GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const LINK_LABEL_WHITESPACE_CLUSTER = /^\p{White_Space}/u;
const LINK_LABEL_ESCAPED = new Set(["\\", "[", "]", "`", "*", "_", "<", ">", "~"]);
const LINK_ADDRESS_ENCODED = /^[\p{Cc}\p{Cf}\p{White_Space}]$/u;
const LINK_ADDRESS_ESCAPED = new Set(["\\", "(", ")", "<", ">", ";"]);

/** `text` without the Unicode white space at its ends (`trim` differs: it keeps U+0085 and drops U+FEFF). */
function trimmedWhiteSpace(text) {
    let start = 0;
    let end = text.length;
    while (start < end && WHITE_SPACE_CHAR.test(text[start])) start++;
    while (end > start && WHITE_SPACE_CHAR.test(text[end - 1])) end--;
    return text.slice(start, end);
}

/**
 * Writes a link as Markdown `[label](address)`. The label's whitespace collapses
 * to single spaces, Markdown punctuation in it is backslash-escaped and `&`
 * becomes `&amp;`. In the address, control, format and whitespace characters are
 * percent-encoded as UTF-8 and `\ ( ) < > ;` are backslash-escaped (an escaped
 * semicolon stops a Markdown reader decoding an entity twice).
 * `unwrapMarkdownLinks` reverses the label escapes for display. An empty or
 * missing href (after trimming) leaves the label as it is.
 * @param {string} labelText - The link's text, as converted.
 * @param {string|null|undefined} rawHref - The href attribute, entities decoded.
 * @returns {string}
 */
export function markdownLink(labelText, rawHref) {
    const href = trimmedWhiteSpace(String(rawHref || ""));
    if (!href) return labelText;
    const words = [];
    let word = "";
    for (const { segment } of LINK_LABEL_GRAPHEMES.segment(String(labelText))) {
        if (!LINK_LABEL_WHITESPACE_CLUSTER.test(segment)) {
            word += segment;
        } else if (word) {
            words.push(word);
            word = "";
        }
    }
    if (word) words.push(word);
    const label = words.join(" ");
    let escapedLabel = "";
    for (const ch of label) {
        if (ch === "&") {
            escapedLabel += "&amp;";
        } else {
            escapedLabel += LINK_LABEL_ESCAPED.has(ch) ? `\\${ch}` : ch;
        }
    }
    let address = "";
    for (const ch of href) {
        if (LINK_ADDRESS_ENCODED.test(ch)) {
            address += encodeURIComponent(ch);
        } else {
            address += LINK_ADDRESS_ESCAPED.has(ch) ? `\\${ch}` : ch;
        }
    }
    return `[${escapedLabel}](${address})`;
}

function isLineTerminatorCode(v) {
    return v === 0x0A || v === 0x0B || v === 0x0C || v === 0x0D || v === 0x85 || v === 0x2028 || v === 0x2029;
}

/**
 * Where each Markdown link sits in `s` (an array of code points, as `Array.from(text)`
 * gives), left to right, in code point offsets `{ start, end }`: the whole link as
 * written (`source`), its label between the brackets and its destination between the
 * parentheses, both still escaped. The one scanner of the grammar below, as iOS
 * `EmailFilter.markdownLinks` is: `unwrapMarkdownLinks` and the privacy filter's link
 * detector both read it.
 *
 * The grammar is iOS `EmailFilter.unwrapMarkdownLinks`: a link sits on one line;
 * a label is a run of `\x` escape pairs (`x` not a line terminator) and
 * characters other than `[`, `]`, `\` and line terminators, closed by `]`; `(`
 * follows immediately; an address is a run of escape pairs and characters other
 * than `)`, `\` and whitespace, closed by `)`. A web or mail address may hold brackets
 * in pairs, as CommonMark reads it: `[x](https://a.example/b(1)/c)` ends at the `)` that
 * matches its `(`. With no such `)` it ends at the first one. Scanning is leftmost, greedy
 * without backtracking, and resumes after a link. Anything else (a bare
 * `[note]`, an unterminated `[label](...`, `[x] (...)`, a dangling `\`) is
 * not a link.
 *
 * Linear in the input: two right-to-left passes record where a label or address
 * scan starting at each position closes, and one left-to-right pass which `)` matches
 * each `(`, so each `[` is decided in O(1). A regex
 * over the same grammar is quadratic on a run of unclosed `[](`.
 * @param {string[]} s
 * @returns {{source: {start: number, end: number}, label: {start: number, end: number}, destination: {start: number, end: number}}[]}
 */
export function markdownLinkRanges(s) {
    const n = s.length;
    const fail = -1;
    // labelEnd[j]: index of the `]` a label scan starting at j stops on, or fail.
    // addressEnd[j]: index of the `)` an address scan starting at j stops on, or fail.
    const labelEnd = new Int32Array(n + 2).fill(fail);
    const addressEnd = new Int32Array(n + 2).fill(fail);
    for (let j = n - 1; j >= 0; j--) {
        const ch = s[j];
        if (ch === "\\") {
            // An escape pair needs a following non-line-terminator; a dangling `\` fails both scans.
            if (j + 1 < n && !isLineTerminatorCode(s[j + 1].codePointAt(0))) {
                labelEnd[j] = labelEnd[j + 2];
                addressEnd[j] = addressEnd[j + 2];
            }
        } else {
            labelEnd[j] = ch === "]" ? j : (ch === "[" || isLineTerminatorCode(ch.codePointAt(0))) ? fail : labelEnd[j + 1];
            addressEnd[j] = ch === ")" ? j : WHITE_SPACE_CHAR.test(ch) ? fail : addressEnd[j + 1];
        }
    }
    // pairEnd[j]: index of the `)` that matches the `(` at j with no white space between them, or fail.
    const pairEnd = new Int32Array(n + 2).fill(fail);
    const open = [];
    for (let j = 0; j < n; j++) {
        if (s[j] === "\\" && j + 1 < n && !isLineTerminatorCode(s[j + 1].codePointAt(0))) j++;
        else if (s[j] === "\\" || WHITE_SPACE_CHAR.test(s[j])) open.length = 0;
        else if (s[j] === "(") open.push(j);
        else if (s[j] === ")" && open.length > 0) pairEnd[open.pop()] = j;
    }
    const links = [];
    let c = 0;
    while (c < n) {
        if (s[c] === "[") {
            const k = labelEnd[c + 1];
            if (k !== fail && k + 1 < n && s[k + 1] === "(" && addressEnd[k + 2] !== fail) {
                const paired = pairEnd[k + 1] !== fail && ADDRESS_SCHEMES.some((scheme) => scheme.every((ch, i) => s[k + 2 + i]?.toLowerCase() === ch));
                const close = paired ? pairEnd[k + 1] : addressEnd[k + 2];
                links.push({ source: { start: c, end: close + 1 }, label: { start: c + 1, end: k }, destination: { start: k + 2, end: close } });
                c = close + 1;
                continue;
            }
        }
        c++;
    }
    return links;
}

/**
 * The code points of `s` in `range` with each escape pair's `\` dropped (iOS
 * `EmailFilter.markdownUnescaped`).
 * @param {string[]} s
 * @param {{start: number, end: number}} range
 * @returns {string}
 */
export function markdownUnescaped(s, range) {
    let out = "";
    for (let i = range.start; i < range.end; i++) {
        if (s[i] === "\\" && i + 1 < range.end) i++;
        out += s[i];
    }
    return out;
}

// Where a web or mail address starts, lowercase.
const ADDRESS_SCHEMES = ["http://", "https://", "mailto:"].map((scheme) => Array.from(scheme));

/**
 * `text`, written by the AI, with each web and mail address as the email has it, as iOS
 * `EmailFilter.exactAddresses` does. The AI reads an email's links in `markdownLink`'s form,
 * `Name_\(city\)` for `Name_(city)`, and an address it writes on its own keeps those
 * backslashes. From `http://`, `https://` or `mailto:` to the next white space, the backslash
 * of each pair that form writes is dropped. A Markdown link stays as written unless
 * `inMarkdownLinks`: a text that leaves as raw characters (an email) needs the exact address
 * there too.
 *
 * For text the AI wrote, as it is read for a screen or an email; never for a text only a person
 * typed. A real backslash comes doubled and is kept. Accepted, rare: one right before one of
 * those signs is lost when the email's plain text itself holds such a pair, when the AI takes it
 * over from a typed draft, or when a text passes here twice (a draft written in the chat).
 * @param {*} text - A non-string is returned as it is.
 * @param {{inMarkdownLinks: boolean}} where
 */
export function exactAddresses(text, { inMarkdownLinks }) {
    if (typeof text !== "string" || !text.includes("\\")) return text;
    const s = Array.from(text);
    const links = inMarkdownLinks ? [] : markdownLinkRanges(s);
    let next = 0;
    let inAddress = false;
    let out = "";
    for (let i = 0; i < s.length; i++) {
        if (links[next]?.source.start === i) {
            const { end } = links[next++].source;
            out += s.slice(i, end).join("");
            inAddress = false;
            i = end - 1;
            continue;
        }
        if (WHITE_SPACE_CHAR.test(s[i])) {
            inAddress = false;
        } else if (!inAddress) {
            inAddress = ADDRESS_SCHEMES.some((scheme) => scheme.every((ch, k) => s[i + k]?.toLowerCase() === ch));
        } else if (s[i] === "\\" && LINK_ADDRESS_ESCAPED.has(s[i + 1])) {
            i++;
        }
        out += s[i];
    }
    return out;
}

/**
 * Renders Markdown links as their bare label, for DISPLAY only (card snippets,
 * thread bubbles): `[label](address)` becomes `label`, with the escapes
 * `markdownLink` adds reversed. Search and the agent keep the full link. The
 * grammar is `markdownLinkRanges`'s; anything that is not a link is copied
 * through unchanged.
 * @param {string} text
 * @returns {string}
 */
export function unwrapMarkdownLinks(text) {
    const s = Array.from(String(text || ""));
    let out = "";
    let copied = 0;
    for (const link of markdownLinkRanges(s)) {
        out += s.slice(copied, link.source.start).join("");
        out += markdownUnescaped(s, link.label).replaceAll("&amp;", "&");
        copied = link.source.end;
    }
    return out + s.slice(copied).join("");
}
