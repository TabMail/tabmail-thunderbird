/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// passwordDetector.js - passwords and other credentials given after a label (`Password: Xk7mQ2pL9`).
// Follows iOS Shared/AI/PrivacyFilter/PrivacyPasswordDetector.swift. Hides the value and keeps the label. A value is
// taken only when it passes the guard (long enough with a digit near its start, or a long mixed-case run of letters),
// so an ordinary word after a label (`Password: required`) stays. Texts are read by UTF-16 unit; ranges are
// `{ start, end }`.

import { inRanges } from "./config.js";
import { PrivacyCues, folded } from "./cues.js";
import { unitSet } from "./urlParts.js";

const span = (start, end) => ({ start, end });

export class PrivacyPasswordDetector {
  constructor(config) {
    const password = (this.password = config.detection.password);
    this.labels = new PrivacyCues(password.labels);
    this.separatorWords = new PrivacyCues(password.separatorWords);
    const only = new Set(password.separatorOnlyLabels.map(folded));
    /** The indices of the labels that take only a separator character directly after them. */
    this.separatorOnly = new Set(password.labels.flatMap((label, index) => (only.has(folded(label)) ? [index] : [])));
    this.separatorUnits = unitSet(password.separators);
    this.borderUnits = unitSet(password.cellBorders);
    this.trailingUnits = unitSet(password.trailingPunctuation);
    /** Each opening quote's closing quote. */
    this.quotes = new Map(password.quotePairs.map((pair) => [pair.charCodeAt(0), pair.charCodeAt(1)]));
    this.brackets = password.bracketPairs.map((pair) => ({ open: pair.charCodeAt(0), close: pair.charCodeAt(1) }));
    this.lineBreakUnits = unitSet(config.detection.lineBreaks);
    const code = config.detection.code;
    /** What a number-shaped value (a time, an amount, a date) is made of, and what makes it one besides its digits. */
    this.digitUnits = unitSet(code.digits);
    this.numberMarkUnits = unitSet(code.numberSeparators + code.currencySymbols + code.splitCharacters);
    /** The letters of the letters-only rule. */
    this.upperUnits = unitSet(code.upperCaseLetters);
    this.lowerUnits = unitSet(code.lowerCaseLetters);
    /** What closes a bracketed label (`【パスワード】`). */
    this.closingBracketUnits = new Set(password.bracketPairs.map((pair) => pair.charCodeAt(1)));
    this.valueRanges = password.valueRanges;
    this.whitespaceRanges = config.detection.whitespaceRanges;
    this.controlRanges = config.detection.candidateEndRanges;
  }

  /** The passwords in `units` (a string; `text` its `scalarText`), each `{ span, evidence }`: the value, and the label
   * through the value. A label inside one of `codeCues` (ranges) is not a label; nothing touching a `blocked` unit is a
   * value. */
  find(units, text, codeCues, blocked) {
    // Most text holds no label: nothing else is read.
    const labelMatches = this.labels.matches(text);
    if (labelMatches.length === 0) return [];
    const lines = new Lines(units, {
      isBreak: (u) => this.lineBreakUnits.has(u),
      isClean: (u) => this.isSpace(u) || this.borderUnits.has(u),
      isRunEnd: (u) => !inRanges(this.valueRanges, u) || this.isWhitespace(u) || this.isControl(u),
      isBorder: (u) => this.borderUnits.has(u),
      isDigit: (u) => this.digitUnits.has(u),
      isControl: (u) => this.isControl(u),
    }, blocked, this.brackets, this.quotes);
    const wordEnd = new Map();
    for (const match of this.separatorWords.matches(text)) wordEnd.set(match.start, Math.max(wordEnd.get(match.start) ?? 0, match.end));
    // Code cues by start; a label inside a longer one is part of it (`one-time password`), while a label that is a
    // whole cue itself (`passcode`) stays a label.
    const cueEnd = new Array(units.length + 1).fill(-1);
    for (const cue of codeCues) cueEnd[cue.start] = Math.max(cueEnd[cue.start], cue.end);
    // reachBefore[i]: the furthest end of a cue starting before i.
    const reachBefore = new Array(units.length + 1).fill(-1);
    let reach = -1;
    for (let index = 0; index <= units.length; index++) {
      reachBefore[index] = reach;
      reach = Math.max(reach, cueEnd[index]);
    }

    const found = [];
    for (const match of labelMatches) {
      const label = span(match.start, match.end);
      // Inside a longer cue starting earlier. A cue starting with a label (`mot de passe à usage unique`) needs no
      // check: no configured one continues with a separator, a separator word or a line end, and its next word is no
      // row value, so its label finds no value.
      if (reachBefore[label.start] >= label.end) continue;
      const onlySeparator = this.separatorOnly.has(match.word);
      const value = this.afterSeparator(label, onlySeparator, units, lines, wordEnd)
        ?? (onlySeparator ? null : this.inRow(label, units, lines));
      if (value === null || lines.isBlocked(value)) continue;
      found.push({ span: value, evidence: span(label.start, value.end) });
    }
    return found;
  }

  // Value forms

  /** The value after a separator character, a separator word (with or without a separator character after it, `is:`)
   * or the end of the label's line: on the same line, or alone on the next line. A separator-only label takes only a
   * separator character directly after it. */
  afterSeparator(label, onlySeparator, units, lines, wordEnd) {
    let index = onlySeparator ? label.end : this.skipSpaces(label.end, units);
    if (!onlySeparator && label.end < units.length && this.closingBracketUnits.has(units.charCodeAt(label.end))) {
      // A bracketed label (`【パスワード】 X`, `[Password] X`), with or without a separator after it.
      index = this.skipSpaces(label.end + 1, units);
      if (index < units.length && this.separatorUnits.has(units.charCodeAt(index))) index += 1;
    } else if (index < units.length && this.separatorUnits.has(units.charCodeAt(index))) {
      index += 1;
    } else if (!onlySeparator && wordEnd.has(index)) {
      // The word's own boundary keeps it apart from the label (`passwordis` holds no word).
      index = this.skipSpaces(wordEnd.get(index), units);
      if (index < units.length && this.separatorUnits.has(units.charCodeAt(index))) index += 1;
    } else if (!onlySeparator && index < units.length && this.lineBreakUnits.has(units.charCodeAt(index))) {
      // The label ends its line; the value may be alone on the next one.
    } else {
      return null;
    }
    index = this.skipSpaces(index, units);
    if (index < units.length && !this.lineBreakUnits.has(units.charCodeAt(index))) {
      return this.guarded(this.value(index, units, lines, span(lines.start(label.start), label.start)), units, lines);
    }
    // The value alone on the next line.
    if (index >= units.length) return null;
    const next = lines.end(index) + lines.breakLength(lines.end(index));
    if (next >= units.length) return null;
    // Past up to the configured number of blank lines.
    let start = this.skipSpaces(next, units);
    let blankLines = 0;
    while (start < units.length && this.lineBreakUnits.has(units.charCodeAt(start)) && blankLines < this.password.blankLinesBeforeValue) {
      blankLines += 1;
      start = this.skipSpaces(start + lines.breakLength(start), units);
    }
    if (start >= units.length || this.lineBreakUnits.has(units.charCodeAt(start))) return null;
    const value = this.value(start, units, lines, null);
    if (value === null) return null;
    // Alone on its line, judged from the run's own end, so a value past the cap or before its sentence's period is
    // hidden up to the cap rather than dropped.
    const closing = this.closingLength(value, units);
    const after = closing > 0 ? value.end + closing : Math.min(lines.runEnd(start), lines.end(start));
    if (this.skipSpaces(after, units) !== lines.end(start)) return null;
    return this.guarded(value, units, lines);
  }

  /** The value of a row: a line holding only cell borders and spaces, the label (with an optional separator
   * character), and one value. */
  inRow(label, units, lines) {
    const lineEnd = lines.end(label.start);
    if (!lines.isCleanBefore(label.start)) return null;
    let index = label.end;
    if (index < lineEnd && this.separatorUnits.has(units.charCodeAt(index))) index += 1;
    const gapStart = index;
    while (index < lineEnd && (this.isSpace(units.charCodeAt(index)) || this.borderUnits.has(units.charCodeAt(index)))) index += 1;
    // The value is one run, up to a space or a cell border, hidden up to the cap; only borders and spaces after the
    // whole run.
    const end = Math.min(lineEnd, lines.runEnd(index), lines.borderEnd(index));
    if (!(index > gapStart && end > index && lines.isCleanAfter(end))) return null;
    return this.guarded(span(index, Math.min(end, index + this.password.maximumLength)), units, lines);
  }

  // The value

  /** The value starting at `start`: the text inside matching quotes on the line with no control character, or the run
   * up to whitespace (at most the configured length) less its sentence's ending punctuation and a closing bracket
   * opened in `labelLine`. Null when empty. */
  value(start, units, lines, labelLine) {
    const lineEnd = lines.end(start);
    const maximum = this.password.maximumLength;
    // A quoted value: its closing quote on the line, within the cap, with no control character before it.
    const close = lines.quoteClose(start);
    if (close !== undefined && close < lineEnd && close - start - 1 <= maximum && lines.controlEnd(start + 1) >= close) {
      // The inside, less the spaces some languages write inside quotes (`« X »`).
      let inner = start + 1, innerEnd = close;
      while (inner < innerEnd && this.isSpace(units.charCodeAt(inner))) inner += 1;
      while (innerEnd > inner && this.isSpace(units.charCodeAt(innerEnd - 1))) innerEnd -= 1;
      if (innerEnd > inner) return span(inner, innerEnd);
    }
    const end = Math.min(lineEnd, start + maximum, lines.runEnd(start));
    if (end - start >= maximum) return span(start, end);
    let trimmed = end;
    while (trimmed > start) {
      const last = units.charCodeAt(trimmed - 1);
      if (this.trailingUnits.has(last)) {
        trimmed -= 1;
        continue;
      }
      const pair = labelLine === null ? -1 : this.brackets.findIndex((p) => p.close === last);
      if (pair >= 0 && lines.balance(pair, span(start, trimmed)) < 0 && lines.balance(pair, labelLine) > 0) {
        trimmed -= 1;
        continue;
      }
      break;
    }
    return trimmed > start ? span(start, trimmed) : null;
  }

  /** The value when it passes the guard and is not a number (a time, an amount, a date), else null. */
  guarded(value, units, lines) {
    if (value === null) return null;
    const characters = [];
    for (let i = value.start; i < value.end; i++) characters.push(units.charCodeAt(i));
    if (characters.every((u) => this.digitUnits.has(u) || this.numberMarkUnits.has(u)) && characters.some((u) => this.numberMarkUnits.has(u))) return null;
    if (characters.length >= this.password.minimumLength
      && lines.holdsDigit(span(value.start, Math.min(value.end, value.start + this.password.digitWithin)))) return value;
    // A generated mixed-case letters-only value.
    if (characters.length >= this.password.lettersOnlyMinimum
      && characters.every((u) => this.upperUnits.has(u) || this.lowerUnits.has(u))
      && characters.some((u) => this.lowerUnits.has(u)) && characters.slice(1).some((u) => this.upperUnits.has(u))) return value;
    return null;
  }

  // Helpers

  /** The length of what closes a quoted value after it (spaces and the closing quote), else 0. */
  closingLength(value, units) {
    let open = value.start, close = value.end;
    while (open > 0 && this.isSpace(units.charCodeAt(open - 1))) open -= 1;
    while (close < units.length && this.isSpace(units.charCodeAt(close))) close += 1;
    return open > 0 && close < units.length && this.quotes.get(units.charCodeAt(open - 1)) === units.charCodeAt(close)
      ? close + 1 - value.end : 0;
  }

  isWhitespace(unit) {
    return inRanges(this.whitespaceRanges, unit);
  }

  isControl(unit) {
    return inRanges(this.controlRanges, unit);
  }

  /** Whitespace that does not end a line. */
  isSpace(unit) {
    return this.isWhitespace(unit) && !this.lineBreakUnits.has(unit);
  }

  skipSpaces(index, units) {
    while (index < units.length && this.isSpace(units.charCodeAt(index))) index += 1;
    return index;
  }
}

/** What the rules read about a text, computed once so each label costs constant time beyond its value's checks: where
 * each line starts and ends, whether the line is only spaces and cell borders before or after an offset, each bracket
 * pair's running balance, where the next run end, cell border and digit are, and which units are blocked. */
class Lines {
  constructor(units, is, blocked, brackets, quotes) {
    const count = units.length;
    this.units = units;
    const nextOffsets = (matches) => {
      const next = new Int32Array(count + 1).fill(count);
      for (let index = count - 1; index >= 0; index--) next[index] = matches(units.charCodeAt(index)) ? index : next[index + 1];
      return next;
    };
    /** The first offset at or after i of whitespace or a control character, of a cell border, of a digit, and of a
     * control character. */
    this.runEnds = nextOffsets(is.isRunEnd);
    this.borderEnds = nextOffsets(is.isBorder);
    this.digits = nextOffsets(is.isDigit);
    this.controls = nextOffsets(is.isControl);
    // One backward pass: the nearest later closing quote of each kind, read at each opening quote.
    const nextClose = new Map();
    /** For each opening quote, the offset of the first matching closing quote after it. */
    this.quoteCloses = new Map();
    const closers = new Set(quotes.values());
    for (let index = count - 1; index >= 0; index--) {
      const unit = units.charCodeAt(index);
      const close = quotes.get(unit);
      if (close !== undefined && nextClose.has(close)) this.quoteCloses.set(index, nextClose.get(close));
      if (closers.has(unit)) nextClose.set(unit, index);
    }
    /** blockedBefore[i]: how many units before i are blocked. */
    this.blockedBefore = new Int32Array(count + 1);
    for (let i = 0; i < count; i++) this.blockedBefore[i + 1] = this.blockedBefore[i] + (blocked[i] ? 1 : 0);
    /** cleanBefore[i]: the line holding i has only spaces and borders before i; cleanAfter[i]: from i to its end. */
    this.startOf = new Int32Array(count + 1);
    this.endOf = new Int32Array(count + 1).fill(count);
    this.cleanBefore = new Uint8Array(count + 1).fill(1);
    this.cleanAfter = new Uint8Array(count + 1).fill(1);
    let start = 0;
    let clean = true;
    for (let index = 0; index < count; index++) {
      const unit = units.charCodeAt(index);
      this.startOf[index] = start;
      this.cleanBefore[index] = clean ? 1 : 0;
      if (is.isBreak(unit)) {
        start = index + 1;
        clean = true;
      } else if (!is.isClean(unit)) {
        clean = false;
      }
    }
    this.startOf[count] = start;
    this.cleanBefore[count] = clean ? 1 : 0;
    let end = count;
    clean = true;
    for (let index = count - 1; index >= 0; index--) {
      const unit = units.charCodeAt(index);
      if (is.isBreak(unit)) {
        end = index;
        clean = true;
      } else if (!is.isClean(unit)) {
        clean = false;
      }
      this.endOf[index] = end;
      this.cleanAfter[index] = clean ? 1 : 0;
    }
    /** balances[p][i]: opening minus closing brackets of pair p in the text before i. */
    this.balances = brackets.map((pair) => {
      const running = new Int32Array(count + 1);
      for (let i = 0; i < count; i++) {
        const unit = units.charCodeAt(i);
        running[i + 1] = running[i] + (unit === pair.open ? 1 : unit === pair.close ? -1 : 0);
      }
      return running;
    });
  }

  isCleanBefore(index) { return this.cleanBefore[index] === 1; }
  isCleanAfter(index) { return this.cleanAfter[index] === 1; }
  runEnd(index) { return this.runEnds[index]; }
  borderEnd(index) { return this.borderEnds[index]; }
  holdsDigit(range) { return this.digits[range.start] < range.end; }
  controlEnd(index) { return this.controls[index]; }
  /** The closing quote after the opening one at `index`, or undefined. */
  quoteClose(index) { return this.quoteCloses.get(index); }
  isBlocked(range) { return this.blockedBefore[range.end] > this.blockedBefore[range.start]; }
  /** Opening minus closing brackets of pair `pair` in `range`. */
  balance(pair, range) { return this.balances[pair][range.end] - this.balances[pair][range.start]; }
  /** The start of the line holding `index`. */
  start(index) { return this.startOf[index]; }
  /** The end (the break, or the text's end) of the line holding `index`. */
  end(index) { return this.endOf[index]; }
  /** The length of the line break at `index`: 2 for CR LF, else 1, 0 at the end. */
  breakLength(index) {
    if (index >= this.units.length) return 0;
    return this.units.charCodeAt(index) === 0x0d && index + 1 < this.units.length && this.units.charCodeAt(index + 1) === 0x0a ? 2 : 1;
  }
}
