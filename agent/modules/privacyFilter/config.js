/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// config.js - the privacy filter's shared config and its error type.
// Follows iOS Shared/AI/PrivacyFilter/PrivacyFilterConfig.swift. A plain module with no extension API: the caller hands
// it the text of privacy-filter-config.json (the same bytes iOS and Voice ship; the shared vectors record their
// SHA-256), and every number, alphabet and list the filter uses comes from it. A config that does not decode or breaks a
// fixed point is an error for every caller, never replaced by built-in values.

import { folded } from "./cues.js";

/** A filter step that cannot complete: the request it belongs to is not sent (fail closed), and no retry resends it.
 * `code` is one of the iOS `PrivacyFilterError` cases: invalidConfig (with `detail`), noKey (no account key to issue
 * ids with), idConflict (two values with one id in a context), contextBound,
 * unresolvedAnswer, frozenPrefix, toolRoundHandles, packedField, noRecorder; and the add-on's own send path's
 * unfilteredField (a request value that is neither text nor a plain value), startedChainChanged (a started chain
 * given other messages than its first round's), correctionChanged (an autocomplete correction that does not keep the
 * sent text's placeholders in order) and readerConflict (a request given a chain and a reader or a scope of its own:
 * the chain's reader reads its answers, on the chain's scope). */
export class PrivacyFilterError extends Error {
  constructor(code, detail = null) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "PrivacyFilterError";
    this.code = code;
    this.detail = detail;
  }
}

export const CONFIG_RESOURCE = "privacy-filter-config.json";

// The decoded shape, field by field, as Swift's Decodable reads it: a missing field or a value of another type makes
// the whole config undecodable. Extra fields are ignored, as JSONDecoder ignores them.
const INT = "int";
const UINT32 = "uint32";
const STRING = "string";
const BOOL = "bool";
const STRINGS = { array: STRING };
const RANGES = { array: { array: UINT32 } };
const STRING_LISTS = { dictionary: STRINGS };

const SHAPE = {
  version: INT,
  kinds: STRINGS,
  siteKind: STRING,
  literalKind: STRING,
  id: { length: INT, alphabet: STRING, shapedAlphabet: STRING },
  site: { characters: STRING, maximumLabelLength: INT, countrySecondLevel: STRINGS },
  context: { maximumEntries: INT, maximumBytes: INT },
  toolRound: { handleOpen: STRING, handleClose: STRING, nonceLength: INT, nonceAlphabet: STRING },
  toolSources: {
    excerptSourceMaximumUnits: INT,
    webReadMaximumBytes: INT,
    webReadMaximumUnits: INT,
    notes: { excerptWithheld: STRING, webPageCut: STRING },
  },
  toolCalls: {
    deviceURLArguments: STRING_LISTS,
    nameArguments: STRING_LISTS,
    modelFormArguments: STRING_LISTS,
    results: { undecodable: STRING, privateLink: STRING, privateName: STRING, unavailable: STRING },
  },
  deletion: { codePointRanges: RANGES },
  detection: {
    readThroughRanges: RANGES,
    candidateEndRanges: RANGES,
    whitespaceRanges: RANGES,
    link: {
      schemes: STRINGS,
      mailtoScheme: STRING,
      endCharacters: STRING,
      trailingPunctuation: STRING,
      bracketPairs: STRINGS,
      parameterNames: STRINGS,
      authWords: STRINGS,
      wordSeparators: STRING,
      identifierCharacters: STRING,
      identifierPieceSeparators: STRING,
      mixedIdentifierMinimum: INT,
      hexCharacters: STRING,
      hexIdentifierMinimum: INT,
      emailLocalCharacters: STRING,
      emailDomainCharacters: STRING,
      mailtoAddressSeparator: STRING,
      ampersandEntities: STRINGS,
      labelWordJoiners: STRING,
    },
    lineBreaks: STRING,
    overlapOrder: STRINGS,
    code: {
      kind: STRING,
      cues: STRINGS,
      nonCues: STRINGS,
      cueWindow: INT,
      pieceCharacters: STRING,
      digits: STRING,
      upperCaseLetters: STRING,
      lowerCaseLetters: STRING,
      splitCharacters: STRING,
      digitsMinimum: INT,
      digitsMaximum: INT,
      mixedMinimum: INT,
      mixedMaximum: INT,
      hyphenDigitsMinimum: INT,
      numberSeparators: STRING,
      currencySymbols: STRING,
      years: { array: INT },
      structurePrefixes: STRINGS,
    },
    password: {
      kind: STRING,
      labels: STRINGS,
      separatorOnlyLabels: STRINGS,
      separators: STRING,
      separatorWords: STRINGS,
      cellBorders: STRING,
      quotePairs: STRINGS,
      trailingPunctuation: STRING,
      bracketPairs: STRINGS,
      valueRanges: RANGES,
      blankLinesBeforeValue: INT,
      minimumLength: INT,
      digitWithin: INT,
      lettersOnlyMinimum: INT,
      maximumLength: INT,
    },
    credential: {
      kind: STRING,
      wordCharacters: STRING,
      prefixed: {
        array: {
          prefixes: STRINGS,
          ignoreCase: BOOL,
          wordEdge: BOOL,
          spaces: BOOL,
          keepPrefix: BOOL,
          body: STRING,
          minimum: INT,
          exact: BOOL,
        },
      },
      jsonWebToken: { start: STRING, part: STRING },
      privateKey: { begin: STRING, end: STRING, label: STRING, close: STRING, words: STRING, wordsMaximum: INT, body: STRING },
      addressPassword: { start: STRING, schemeCharacters: STRING, userEnd: STRING, passwordEnd: STRING, stops: STRING },
    },
    recovery: {
      kind: STRING,
      cues: STRINGS,
      window: INT,
      characters: STRING,
      joiner: STRING,
      minimum: INT,
      maximum: INT,
    },
    card: {
      kind: STRING,
      separators: STRING,
      gapMaximum: INT,
      groupDigitsMinimum: INT,
      digitsMinimum: INT,
      digitsMaximum: INT,
    },
    random: {
      kind: STRING,
      letters: STRING,
      digits: STRING,
      separators: STRING,
      padding: STRING,
      paddingMaximum: INT,
      minimumRun: INT,
      minimumPiece: INT,
      minimumSwitches: INT,
      prefixes: STRINGS,
      prefixJoiner: STRING,
      addressLocalPart: STRING,
      addressDomain: STRING,
    },
  },
};

// Swift's Int is 64-bit; a JSON number past 2^53 cannot be held exactly here, and no config number comes near it.
function decodeValue(value, shape) {
  if (shape === INT) {
    if (!Number.isSafeInteger(value)) throw new Error("int");
    return value;
  }
  if (shape === UINT32) {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new Error("uint32");
    return value;
  }
  if (shape === STRING) {
    if (typeof value !== "string") throw new Error("string");
    return value;
  }
  if (shape === BOOL) {
    if (typeof value !== "boolean") throw new Error("bool");
    return value;
  }
  if (shape.array) {
    if (!Array.isArray(value)) throw new Error("array");
    return Object.freeze(value.map((item) => decodeValue(item, shape.array)));
  }
  if (shape.dictionary) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("dictionary");
    const out = {};
    for (const key of Object.keys(value)) out[key] = decodeValue(value[key], shape.dictionary);
    return Object.freeze(out);
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("object");
  const out = {};
  for (const key of Object.keys(shape)) {
    if (!Object.hasOwn(value, key)) throw new Error(`missing ${key}`);
    out[key] = decodeValue(value[key], shape[key]);
  }
  return Object.freeze(out);
}

/** The config from the text of privacy-filter-config.json, checked: `{ ok: true, config }` or
 * `{ ok: false, error: PrivacyFilterError("invalidConfig", detail) }`, as iOS's `decode` returns a Result. */
export function decodeConfig(text) {
  let config;
  try {
    config = decodeValue(JSON.parse(text), SHAPE);
  } catch {
    return { ok: false, error: new PrivacyFilterError("invalidConfig", "undecodable") };
  }
  const problem = configProblem(config);
  if (problem) return { ok: false, error: new PrivacyFilterError("invalidConfig", problem) };
  return { ok: true, config };
}

/** Membership in a config's closed code-point ranges (iOS `PrivacyScalarRanges`). */
export function inRanges(ranges, value) {
  return ranges.some((range) => value >= range[0] && value <= range[1]);
}

/** How far back from an unheld end a cut keeps its edge: the largest of the code cue window, the longest password and
 * the recovery window, so a value or its cue that runs past the end is never cut to a fragment or sent without its cue. A card number (at
 * most `card.digitsMaximum` digits and its gaps) is far shorter than either. */
export function unheldEndLookAhead(config) {
  return Math.max(config.detection.code.cueWindow, config.detection.password.maximumLength, config.detection.recovery.window);
}

const LOWER = "abcdefghijklmnopqrstuvwxyz";
const DIGITS = "0123456789";
// Crockford base32 in lower case: the digits and the letters without i, l, o and u.
const CROCKFORD = "0123456789abcdefghjkmnpqrstvwxyz";
const ID_LENGTH = 10;
const INT32_MAX = 2147483647;

// Each config "set" string is compared as a Swift Set of Characters, and counted in Characters. Every set compared
// this way is ASCII, where a Character is one code point.
const codePoints = (text) => Array.from(text);
const setOf = (text) => new Set(codePoints(text));
const sameSet = (a, b) => a.size === b.size && [...a].every((item) => b.has(item));
const isSubset = (a, b) => [...a].every((item) => b.has(item));
const beyondBMP = (text) => codePoints(text).some((c) => c.codePointAt(0) > 0xffff);
// Two scalars, both in the BMP: one UTF-16 unit each.
const isUnitPair = (pair) => codePoints(pair).length === 2 && pair.length === 2;
const allAToZ = (kind) => codePoints(kind).every((c) => c >= "A" && c <= "Z");

/** The first fixed point of the placeholder format this config breaks, or null. An id is exactly 10 characters of
 * Crockford base32 in lower case, in that order: each character is 5 bits of the keyed id (`keyedId.js`), every app and
 * the backend read exactly 10, and the order is the encoding. Token-shaped runs (the literal rule and the answer check)
 * are runs of exactly the lower-case letters and digits. */
export function configProblem(config) {
  const { id, site, context, toolSources, kinds, siteKind, literalKind, deletion, detection } = config;
  if (id.length !== ID_LENGTH) return "id length";
  if (id.alphabet !== CROCKFORD) return "id alphabet";
  if (!sameSet(setOf(id.shapedAlphabet), setOf(LOWER + DIGITS)) || codePoints(id.shapedAlphabet).length !== LOWER.length + DIGITS.length) return "id shaped alphabet";
  if (context.maximumEntries < 1 || context.maximumBytes < 1) return "context bound";
  const toolRound = toolRoundProblem(config);
  if (toolRound) return toolRound;
  if ([toolSources.excerptSourceMaximumUnits, toolSources.webReadMaximumBytes, toolSources.webReadMaximumUnits].some((n) => n < 1)) return "tool source bounds";
  const toolCalls = toolCallsProblem(config);
  if (toolCalls) return toolCalls;
  if (kinds.length === 0 || new Set(kinds).size !== kinds.length) return "kinds";
  // Per scalar: `B` + U+0301 is one Character that a Character range would accept.
  if (kinds.some((kind) => kind === "" || !allAToZ(kind))) return "kind spelling";
  if (!kinds.includes(siteKind)) return "site kind";
  if (!kinds.includes(literalKind) || literalKind === siteKind) return "literal kind";
  // Exactly the host characters of a link placeholder's site within a label (the dot separates labels): the
  // tag-dropped-link rule and the exact spelling of a link placeholder rely on this set.
  const siteSet = LOWER + DIGITS + "-";
  if (!sameSet(setOf(site.characters), setOf(siteSet)) || codePoints(site.characters).length !== siteSet.length) return "site characters";
  if (site.maximumLabelLength < 1 || site.maximumLabelLength > 63) return "site label length";
  // Every app must delete the same text, and an app that deletes by UTF-16 code unit can neither address a scalar
  // above the BMP nor tell a surrogate in a pair from an unpaired one, so a range stays below 0xD800.
  if (deletion.codePointRanges.some((r) => r.length !== 2 || r[0] > r[1] || r[1] >= 0xd800)) return "deletion ranges";
  for (const ranges of [detection.readThroughRanges, detection.candidateEndRanges, detection.whitespaceRanges]) {
    // An empty list would silently turn its rule off.
    if (ranges.length === 0 || !areScalarRanges(ranges)) return "detection ranges";
  }
  // Links are scanned one UTF-16 unit at a time, so a range that ends a link must lie in the BMP.
  const ending = [...detection.candidateEndRanges, ...detection.whitespaceRanges];
  if (ending.some((r) => r.length === 2 && r[1] > 0xffff)) return "detection ranges";
  // A character read through may never be one that ends a candidate, or a link would read across a line.
  for (const kept of detection.readThroughRanges) {
    for (const end of ending) {
      if (kept.length === 2 && end.length === 2 && kept[0] <= end[1] && end[0] <= kept[1]) return "detection ranges";
    }
  }
  const link = detection.link;
  const schemes = [...link.schemes, link.mailtoScheme];
  if (link.schemes.length === 0 || link.mailtoScheme === "") return "link schemes";
  if (schemes.some((s) => s === "" || s.includes(":") || s.includes("/"))) return "link schemes";
  // Matched against ASCII-lower-cased text, so an upper-case entry would silently match nothing.
  if (schemes.some((s) => s !== s.toLowerCase())) return "link schemes";
  // Read one UTF-16 unit per bracket: two scalars, both in the BMP.
  if (link.bracketPairs.length === 0 || link.bracketPairs.some((p) => !isUnitPair(p))) return "link bracket pairs";
  // Each set is read one UTF-16 unit per character.
  const linkSets = [link.endCharacters, link.trailingPunctuation, link.wordSeparators, link.identifierCharacters,
    link.identifierPieceSeparators, link.hexCharacters, link.emailLocalCharacters, link.emailDomainCharacters,
    link.mailtoAddressSeparator, link.labelWordJoiners];
  if (linkSets.some(beyondBMP)) return "link characters";
  // An empty set would silently turn its rule off.
  const required = [link.endCharacters, link.trailingPunctuation, link.wordSeparators, link.identifierPieceSeparators];
  if (required.some((s) => s === "") || link.mailtoAddressSeparator.length !== 1) return "link characters";
  if (link.emailLocalCharacters === "" || link.emailDomainCharacters === "") return "link characters";
  // An address run stops at `@`, which keeps the search for addresses linear.
  if ((link.emailLocalCharacters + link.emailDomainCharacters).includes("@")) return "link characters";
  if (link.identifierCharacters === "" || link.hexCharacters === "") return "link identifier characters";
  if (!isSubset(setOf(link.identifierPieceSeparators), setOf(link.identifierCharacters))) return "link identifier characters";
  if (link.parameterNames.some((n) => n !== n.toLowerCase()) || link.authWords.some((w) => w !== w.toLowerCase())) return "link names case";
  // An empty list would silently turn a rule off; an auth word with an empty piece would match any segment.
  if (link.parameterNames.length === 0 || link.parameterNames.some((n) => n === "")) return "link names";
  const separators = setOf(link.wordSeparators);
  const hasEmptyPiece = (word) => {
    let piece = 0;
    for (const c of codePoints(word)) {
      if (separators.has(c)) {
        if (piece === 0) return true;
        piece = 0;
      } else {
        piece += 1;
      }
    }
    return piece === 0;
  };
  if (link.authWords.length === 0 || link.authWords.some(hasEmptyPiece)) return "link names";
  if (link.ampersandEntities.length === 0 || link.ampersandEntities.some((e) => !e.startsWith("&") || e.length < 2)) return "link entities";
  if (link.mixedIdentifierMinimum < 1 || link.hexIdentifierMinimum < 1) return "link identifier minimum";
  return codeAndPasswordProblem(config);
}

/** The first problem with the code, password and overlap fields, or null. */
function codeAndPasswordProblem(config) {
  const { kinds, siteKind, literalKind, detection } = config;
  const { code, password, card } = detection;
  // Every detected kind once, so every pair of them has a winner; the literal kind is never detected.
  const others = new Set(kinds.filter((kind) => kind !== siteKind && kind !== literalKind));
  if (detection.overlapOrder.length !== kinds.length - 2 || !sameSet(new Set(detection.overlapOrder), others)) return "overlap order";
  if (!kinds.includes(code.kind) || !kinds.includes(password.kind) || code.kind === siteKind || password.kind === siteKind || code.kind === password.kind
    || code.kind === literalKind || password.kind === literalKind) return "detection kinds";
  if (!kinds.includes(card.kind) || [siteKind, literalKind, code.kind, password.kind].includes(card.kind)) return "detection kinds";
  // The Luhn check reads each digit as its distance from `0`, so the digits must be ASCII's.
  if (card.separators === "" || beyondBMP(card.separators) || !isSubset(setOf(code.digits), setOf("0123456789"))) return "card characters";
  if (card.gapMaximum < 1 || card.groupDigitsMinimum < 1 || card.digitsMinimum < card.groupDigitsMinimum
    || card.digitsMaximum < card.digitsMinimum) return "card lengths";
  const random = randomProblem(config);
  if (random) return random;
  // Read one UTF-16 unit per character; an empty set would silently turn its rule off.
  const unitSets = [detection.lineBreaks, code.pieceCharacters, code.digits, code.upperCaseLetters, code.lowerCaseLetters, code.splitCharacters,
    code.numberSeparators, code.currencySymbols, password.separators, password.cellBorders, password.trailingPunctuation];
  if (unitSets.some((s) => s === "" || beyondBMP(s))) return "code and password characters";
  // A digit or letter of a candidate must be a piece character, or a candidate could never form.
  if (!isSubset(setOf(code.digits + code.upperCaseLetters + code.lowerCaseLetters), setOf(code.pieceCharacters))) return "code and password characters";
  // Values are scanned one UTF-16 unit at a time.
  if (password.valueRanges.length === 0 || !areScalarRanges(password.valueRanges) || password.valueRanges.some((r) => r[1] > 0xffff)) return "password value characters";
  // A split character inside a piece would join every run.
  const pieces = setOf(code.pieceCharacters);
  if (codePoints(code.splitCharacters).some((c) => pieces.has(c))) return "code and password characters";
  if (code.cues.length === 0 || code.cues.some((c) => c === "") || code.nonCues.some((c) => c === "")) return "code cues";
  if (password.labels.length === 0 || password.labels.some((l) => l === "") || password.separatorWords.length === 0
    || password.separatorWords.some((w) => w === "")) return "password labels";
  const foldedLabels = new Set(password.labels.map(folded));
  if (password.separatorOnlyLabels.some((label) => !foldedLabels.has(folded(label)))) return "password labels";
  if (code.structurePrefixes.length === 0 || code.structurePrefixes.some((p) => p === "")) return "code structures";
  const pairs = [...password.quotePairs, ...password.bracketPairs];
  if (pairs.some((p) => !isUnitPair(p)) || password.quotePairs.length === 0 || password.bracketPairs.length === 0) return "password pairs";
  // Offsets add these numbers, so each stays far below where an addition could overflow.
  if (code.cueWindow < 1 || code.cueWindow > INT32_MAX || code.digitsMinimum < 1 || code.digitsMaximum < code.digitsMinimum
    || code.mixedMinimum < 1 || code.mixedMaximum < code.mixedMinimum
    || code.hyphenDigitsMinimum < 1 || code.hyphenDigitsMinimum > code.digitsMaximum) return "code lengths";
  if (code.years.length !== 2 || code.years[0] > code.years[1]) return "code years";
  const credential = credentialProblem(detection);
  if (credential) return credential;
  // The guard is what keeps an ordinary word from being a password: neither number may turn it off.
  if (password.minimumLength < 2 || password.digitWithin < 1 || password.digitWithin > password.maximumLength
    || password.lettersOnlyMinimum < password.minimumLength || password.maximumLength < password.lettersOnlyMinimum
    || password.maximumLength > INT32_MAX || password.blankLinesBeforeValue < 0
    || password.blankLinesBeforeValue > password.maximumLength) return "password lengths";
  return null;
}

/** The first problem with the random-value rule, or null, checked in iOS's order. Its sets are ASCII, read one UTF-16
 * unit per character (an empty one would silently turn its rule off); letters, digits, separators and padding share
 * no character, or a run could not be read; the address sets hold no `@` (the address search reads outward from each
 * `@`) and the domain no `.` (it joins the labels); the prefixes are the lower-case letters, and an empty list would
 * silently turn the prefix test off. */
function randomProblem(config) {
  const { kinds, siteKind, literalKind, detection } = config;
  const { random } = detection;
  if (!kinds.includes(random.kind) || [siteKind, literalKind, detection.code.kind, detection.password.kind, detection.card.kind].includes(random.kind)) return "detection kinds";
  if (random.minimumRun < 1 || random.minimumPiece < 1 || random.minimumSwitches < 1 || random.paddingMaximum < 0) return "random lengths";
  const sets = [random.letters, random.digits, random.separators, random.padding, random.prefixJoiner, random.addressLocalPart, random.addressDomain];
  if (sets.some((set) => set === "" || [...set].some((c) => c.codePointAt(0) > 0x7f))) return "random characters";
  if (random.padding.length !== 1 || random.prefixJoiner.length !== 1 || !random.separators.includes(random.prefixJoiner)) return "random characters";
  const seen = new Set();
  for (const part of [random.letters, random.digits, random.separators, random.padding]) for (const c of new Set(part)) {
    if (seen.has(c)) return "random characters";
    seen.add(c);
  }
  if ((random.addressLocalPart + random.addressDomain).includes("@") || random.addressDomain.includes(".")) return "random characters";
  if (random.prefixes.length === 0 || random.prefixes.some((p) => p === "" || p !== p.toLowerCase() || ![...p].every((c) => random.letters.includes(c)))) return "random prefixes";
  return null;
}

/** The first problem with the credential shapes and the recovery codes, or null. They reuse the password and code
 * kinds; every character set is read one UTF-16 unit at a time, and an empty one would turn its rule off. */
function credentialProblem(detection) {
  const { credential, recovery } = detection;
  if (credential.kind !== detection.password.kind || recovery.kind !== detection.code.kind) return "credential kinds";
  const isUnitSet = (set) => set !== "" && !beyondBMP(set);
  const isUnit = (set) => set.length === 1 && isUnitSet(set);
  const key = credential.privateKey;
  const address = credential.addressPassword;
  const token = credential.jsonWebToken;
  const sets = [credential.wordCharacters, token.part, key.words, key.body, address.schemeCharacters, address.stops, recovery.characters];
  if (!sets.every(isUnitSet) || ![address.userEnd, address.passwordEnd, recovery.joiner].every(isUnit)
    || [token.start, key.begin, key.end, key.label, key.close, address.start].some((s) => s === "")) return "credential characters";
  if (recovery.characters.includes(recovery.joiner) || !isSubset(setOf(detection.code.digits), setOf(recovery.characters))) return "recovery characters";
  if (key.wordsMaximum < codePoints(key.label).length || key.wordsMaximum > INT32_MAX) return "credential lengths";
  for (const entry of credential.prefixed) {
    if (entry.prefixes.length === 0 || entry.prefixes.some((p) => p === "") || !isUnitSet(entry.body)) return "credential prefixes";
    if (entry.minimum < 1 || entry.minimum > INT32_MAX) return "credential lengths";
  }
  if (credential.prefixed.length === 0) return "credential prefixes";
  if (recovery.cues.length === 0 || recovery.cues.some((c) => c === "")) return "recovery cues";
  if (recovery.window < 1 || recovery.window > INT32_MAX || recovery.minimum < 1 || recovery.maximum < recovery.minimum
    || recovery.maximum > INT32_MAX) return "recovery lengths";
  return null;
}

/** A tool-call rule with an empty name or argument list would silently stop guarding that tool, and an empty result
 * would send the model nothing to read. */
function toolCallsProblem(config) {
  const { toolCalls } = config;
  for (const rule of [toolCalls.deviceURLArguments, toolCalls.nameArguments, toolCalls.modelFormArguments]) {
    const entries = Object.entries(rule);
    if (entries.length === 0 || entries.some(([name, args]) => name === "" || args.length === 0 || args.some((a) => a === ""))) {
      return "tool call arguments";
    }
  }
  const { results } = toolCalls;
  if ([results.undecodable, results.privateLink, results.privateName, results.unavailable].some((r) => trimmed(r) === "")) return "tool call results";
  return null;
}

// Close to Swift's `trimmingCharacters(in: .whitespacesAndNewlines)`, not equal: JS `trim` keeps U+0085 (NEL), which
// Swift removes, and removes U+FEFF, which Swift keeps. So a result made only of NEL loads here and is refused on iOS,
// and one made only of U+FEFF is the reverse. The config is byte-identical with iOS and its hash is pinned, so no
// such result reaches either side.
const trimmed = (text) => text.trim();

/** The first problem with the tool round's handle format, or null. Each delimiter is one private-use scalar of the BMP,
 * and the two differ, so JSON never escapes them and a handle never pairs with text; the nonce is ASCII letters and
 * digits, at least 16 of them so content cannot guess it. */
function toolRoundProblem(config) {
  const { toolRound } = config;
  for (const delimiter of [toolRound.handleOpen, toolRound.handleClose]) {
    const scalars = codePoints(delimiter);
    if (scalars.length !== 1) return "tool round delimiters";
    const value = scalars[0].codePointAt(0);
    if (value < 0xe000 || value > 0xf8ff) return "tool round delimiters";
  }
  if (toolRound.handleOpen === toolRound.handleClose) return "tool round delimiters";
  const ascii = setOf("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789");
  const alphabet = codePoints(toolRound.nonceAlphabet);
  if (alphabet.length < 2 || new Set(alphabet).size !== alphabet.length || !isSubset(new Set(alphabet), ascii)) return "tool round nonce alphabet";
  if (toolRound.nonceLength < 16) return "tool round nonce length";
  return null;
}

/** Whether every range is two scalar values in order, none of them a surrogate, not spanning the surrogates. */
function areScalarRanges(ranges) {
  const isScalar = (v) => v <= 0x10ffff && !(v >= 0xd800 && v <= 0xdfff);
  return ranges.every((r) => r.length === 2 && r[0] <= r[1] && r[1] <= 0x10ffff && isScalar(r[0]) && isScalar(r[1]) && !(r[0] < 0xd800 && r[1] > 0xdfff));
}
