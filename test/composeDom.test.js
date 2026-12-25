/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// composeDom.test.js — Tests for compose/modules/dom.js pure-logic functions
//
// The module uses `var TabMail = TabMail || {}` pattern and attaches functions
// to a global TabMail object. We load it via vm.runInNewContext with minimal
// DOM mocks, then test the pure-logic functions that don't require a real DOM.

import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { runInNewContext } from 'vm';

let TM; // TabMail after loading dom.js

beforeAll(() => {
  const code = readFileSync(resolve(__dirname, '../compose/modules/dom.js'), 'utf8');

  // Minimal sandbox with DOM stubs so the file loads without errors.
  const sandbox = {
    TabMail: {
      config: {
        diffPerfLogging: false,
        diffLogGrouping: false,
        diffLogDebug: false,
        DELETED_NEWLINE_VISUAL_CHAR: null,
      },
      log: { debug: () => {}, info: () => {} },
      state: { editorRef: null },
      _beginProgrammaticSelection: () => {},
      _endProgrammaticSelection: () => {},
    },
    console,
    Object,
    Array,
    String,
    Number,
    RegExp,
    Math,
    Map,
    Set,
    NaN,
    Infinity,
    parseInt,
    parseFloat,
    isNaN,
    Node: { TEXT_NODE: 3, ELEMENT_NODE: 1, DOCUMENT_POSITION_FOLLOWING: 4 },
    document: {
      getElementById: () => true,
      createElement: (tag) => ({
        tagName: tag.toUpperCase(),
        style: {},
        classList: { add: () => {}, contains: () => false },
        appendChild: () => {},
        setAttribute: () => {},
        textContent: '',
        dataset: {},
        childNodes: [],
        hasChildNodes: () => false,
      }),
      head: { appendChild: () => {} },
      documentElement: { appendChild: () => {} },
      body: { contains: () => false },
      createRange: () => ({
        selectNodeContents: () => {},
        setEndBefore: () => {},
        setEnd: () => {},
        setStart: () => {},
        setStartBefore: () => {},
        setStartAfter: () => {},
        collapse: () => {},
        deleteContents: () => {},
        insertNode: () => {},
        cloneRange: () => ({}),
      }),
    },
    window: { getSelection: () => null, scrollTo: () => {} },
  };

  runInNewContext(code, sandbox);
  TM = sandbox.TabMail;
});

// ─────────────────────────────────────────────────────────────────────────────
// Diff operation constants (matching diff_match_patch convention)
// ─────────────────────────────────────────────────────────────────────────────
const EQUAL = 0;
const INSERT = 1;
const DELETE = -1;

// ═══════════════════════════════════════════════════════════════════════════
// mapCursorOffsetFromDiffViewToOriginal
// ═══════════════════════════════════════════════════════════════════════════

describe('mapCursorOffsetFromDiffViewToOriginal', () => {
  // ── All-equal (no changes) ──────────────────────────────────────────────

  describe('all-equal diffs (no changes)', () => {
    const diffs = [[EQUAL, 'Hello']];

    it('maps view cursor at start (0) to original 0', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 0)).toBe(0);
    });

    it('maps view cursor in middle (3) to original 3', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 3)).toBe(3);
    });

    it('maps view cursor at end (5) to original 5', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 5)).toBe(5);
    });
  });

  // ── Insert handling ────────────────────────────────────────────────────

  describe('insert at start', () => {
    // Original: "World" (len 5), View: "HelloWorld" (len 10)
    const diffs = [[INSERT, 'Hello'], [EQUAL, 'World']];

    it('cursor at view 0 (before insert) maps to original 0', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 0)).toBe(0);
    });

    it('cursor inside insert (view 3) maps to original 0 (before insert point)', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 3)).toBe(0);
    });

    it('cursor at end of insert (view 5) maps to original 0', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 5)).toBe(0);
    });

    it('cursor after insert (view 6) maps to original 1', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 6)).toBe(1);
    });

    it('cursor at view end (10) maps to original 5', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 10)).toBe(5);
    });
  });

  describe('insert in middle', () => {
    // Diff: [EQUAL, "H"], [INSERT, "ello"], [EQUAL, "World"]
    // View: "HelloWorld" (len 10), Original: "HWorld" (len 6)
    const diffs = [[EQUAL, 'H'], [INSERT, 'ello'], [EQUAL, 'World']];

    it('cursor before insert (view 1) maps to original 1', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 1)).toBe(1);
    });

    it('cursor inside insert (view 3) maps to original 1', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 3)).toBe(1);
    });

    it('cursor at end of insert (view 5) maps to original 1', () => {
      // viewIdx=5 is within INSERT [1, 5] → returns origPos=1
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 5)).toBe(1);
    });

    it('cursor after insert (view 6) maps to original 2', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 6)).toBe(2);
    });
  });

  describe('insert at end', () => {
    const diffs = [[EQUAL, 'Hello'], [INSERT, 'World']];

    it('cursor at view 5 (start of insert) maps to original 5', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 5)).toBe(5);
    });

    it('cursor inside insert (view 8) maps to original 5', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 8)).toBe(5);
    });

    it('cursor at view end (10) maps to original 5', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 10)).toBe(5);
    });
  });

  // ── Delete handling ────────────────────────────────────────────────────

  describe('delete at start', () => {
    // Original: "HelloWorld" (len 10), View: "HelloWorld" (len 10) — delete shown as strikethrough
    const diffs = [[DELETE, 'Hello'], [EQUAL, 'World']];

    it('cursor at view 0 maps to original 0', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 0)).toBe(0);
    });

    it('cursor inside delete span (view 3) maps to original 3', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 3)).toBe(3);
    });

    it('cursor at end of delete (view 5) maps to original 5', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 5)).toBe(5);
    });

    it('cursor in equal after delete (view 7) maps to original 7', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 7)).toBe(7);
    });
  });

  describe('delete in middle', () => {
    // Diff: [EQUAL, "H"], [DELETE, "ello"], [EQUAL, "World"]
    const diffs = [[EQUAL, 'H'], [DELETE, 'ello'], [EQUAL, 'World']];

    it('cursor at view 1 maps to original 1', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 1)).toBe(1);
    });

    it('cursor inside delete (view 3) maps to original 3', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 3)).toBe(3);
    });

    it('cursor at view 5 (end of delete) maps to original 5', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 5)).toBe(5);
    });

    it('cursor at view 6 maps to original 6', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 6)).toBe(6);
    });
  });

  // ── Replacement (delete + insert) ─────────────────────────────────────

  describe('replacement (delete + insert)', () => {
    // Original: "cat" → "dog"
    // Diff: [DELETE, "cat"], [INSERT, "dog"]
    // View: "catdog" (len 6)
    const diffs = [[DELETE, 'cat'], [INSERT, 'dog']];

    it('cursor at view 0 maps to original 0', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 0)).toBe(0);
    });

    it('cursor inside delete (view 2) maps to original 2', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 2)).toBe(2);
    });

    it('cursor at boundary (view 3, end of delete) maps to original 3', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 3)).toBe(3);
    });

    it('cursor inside insert (view 4) maps to original 3 (insert point)', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 4)).toBe(3);
    });

    it('cursor at view end (6) maps to original 3', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 6)).toBe(3);
    });
  });

  describe('replacement in middle of text', () => {
    // Diff: [EQUAL, "I have a "], [DELETE, "cat"], [INSERT, "dog"], [EQUAL, " here"]
    // View: "I have a catdog here" (len 20)
    const diffs = [
      [EQUAL, 'I have a '],
      [DELETE, 'cat'],
      [INSERT, 'dog'],
      [EQUAL, ' here'],
    ];

    it('cursor at view 9 (start of delete) maps to original 9', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 9)).toBe(9);
    });

    it('cursor inside delete (view 11) maps to original 11', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 11)).toBe(11);
    });

    it('cursor at end of delete (view 12) maps to original 12', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 12)).toBe(12);
    });

    it('cursor inside insert (view 14) maps to original 12', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 14)).toBe(12);
    });

    it('cursor in trailing equal (view 16) maps to original 13', () => {
      // After DELETE "cat": origPos=12, viewPos=12
      // After INSERT "dog": origPos=12, viewPos=15
      // EQUAL " here": viewIdx=16 within [15,20], origPos + (16-15) = 12+1 = 13
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 16)).toBe(13);
    });
  });

  // ── Empty diffs ────────────────────────────────────────────────────────

  describe('empty diffs array', () => {
    it('returns 0 for cursor at 0', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal([], 0)).toBe(0);
    });

    it('returns 0 for any view cursor position', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal([], 5)).toBe(0);
    });
  });

  // ── Complex multi-segment ──────────────────────────────────────────────

  describe('complex multi-segment diffs', () => {
    // Diff: [EQUAL, "ab"], [DELETE, "cd"], [INSERT, "XY"], [EQUAL, "ef"]
    // View: "abcdXYef" (len 8), Original: "abcdef" (len 6)
    const diffs = [[EQUAL, 'ab'], [DELETE, 'cd'], [INSERT, 'XY'], [EQUAL, 'ef']];

    it('cursor at view 0 maps to original 0', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 0)).toBe(0);
    });

    it('cursor at view 2 maps to original 2', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 2)).toBe(2);
    });

    it('cursor at view 3 (inside delete) maps to original 3', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 3)).toBe(3);
    });

    it('cursor at view 4 (end of delete / start of insert) maps to original 4', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 4)).toBe(4);
    });

    it('cursor at view 5 (inside insert) maps to original 4', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 5)).toBe(4);
    });

    it('cursor at view 6 (start of trailing equal) maps to original 4', () => {
      // viewIdx=6 is within INSERT [4,6] → returns origPos=4
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 6)).toBe(4);
    });

    it('cursor at view 7 maps to original 5', () => {
      // After DELETE "cd": origPos=4, viewPos=4
      // After INSERT "XY": origPos=4, viewPos=6
      // EQUAL "ef": viewIdx=7 within [6,8], origPos + (7-6) = 4+1 = 5
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 7)).toBe(5);
    });

    it('cursor at view 8 (end) maps to original 6', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 8)).toBe(6);
    });
  });

  // ── Multiple inserts ───────────────────────────────────────────────────

  describe('multiple consecutive inserts', () => {
    // Diff: [EQUAL, "a"], [INSERT, "X"], [INSERT, "Y"], [EQUAL, "b"]
    // View: "aXYb" (len 4), Original: "ab" (len 2)
    const diffs = [[EQUAL, 'a'], [INSERT, 'X'], [INSERT, 'Y'], [EQUAL, 'b']];

    it('cursor at view 1 (start of first insert) maps to original 1', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 1)).toBe(1);
    });

    it('cursor inside first insert (view 1.5 round to 1) maps to original 1', () => {
      // viewIdx=1 is within INSERT "X" [1,2] → origPos=1
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 1)).toBe(1);
    });

    it('cursor at view 2 (between inserts) maps to original 1', () => {
      // viewIdx=2 is within INSERT "Y" [2,3] → origPos=1
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 2)).toBe(1);
    });

    it('cursor at view 3 (end of second insert / start of equal "b") maps to original 1', () => {
      // viewIdx=3 is within INSERT "Y" [2,3] → origPos=1
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 3)).toBe(1);
    });

    it('cursor at view 4 (at "b") maps to original 2', () => {
      // After INSERT "X": viewPos=2
      // After INSERT "Y": viewPos=3
      // EQUAL "b": viewIdx=4 within [3,4], origPos + (4-3) = 1+1 = 2
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 4)).toBe(2);
    });
  });

  // ── Newlines ───────────────────────────────────────────────────────────

  describe('diffs with newlines', () => {
    const diffs = [[EQUAL, 'Hello\n'], [INSERT, 'Dear\n'], [EQUAL, 'World']];
    // View: "Hello\nDear\nWorld" (len 16), Original: "Hello\nWorld" (len 11)

    it('cursor at view 6 (after first newline, start of insert) maps to original 6', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 6)).toBe(6);
    });

    it('cursor inside insert (view 9) maps to original 6', () => {
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 9)).toBe(6);
    });

    it('cursor after insert (view 12) maps to original 7', () => {
      // After EQUAL "Hello\n": origPos=6, viewPos=6
      // After INSERT "Dear\n": origPos=6, viewPos=11
      // EQUAL "World": viewIdx=12 within [11,16], origPos + (12-11) = 6+1 = 7
      expect(TM.mapCursorOffsetFromDiffViewToOriginal(diffs, 12)).toBe(7);
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// isInputEvent
// ═══════════════════════════════════════════════════════════════════════════

describe('isInputEvent', () => {
  // ── IME composition ────────────────────────────────────────────────────

  describe('IME composing events', () => {
    it('returns true when isComposing is true (regardless of event type)', () => {
      expect(TM.isInputEvent({ isComposing: true, type: 'keydown', key: 'Process' })).toBe(true);
    });

    it('returns true for compositionstart', () => {
      expect(TM.isInputEvent({ type: 'compositionstart', isComposing: false })).toBe(true);
    });

    it('returns true for compositionend', () => {
      expect(TM.isInputEvent({ type: 'compositionend', isComposing: false })).toBe(true);
    });
  });

  // ── beforeinput / input events ─────────────────────────────────────────

  describe('beforeinput / input events', () => {
    it('returns true for insertText', () => {
      expect(TM.isInputEvent({ type: 'beforeinput', inputType: 'insertText', isComposing: false })).toBe(true);
    });

    it('returns true for insertLineBreak', () => {
      expect(TM.isInputEvent({ type: 'beforeinput', inputType: 'insertLineBreak', isComposing: false })).toBe(true);
    });

    it('returns true for insertParagraph', () => {
      expect(TM.isInputEvent({ type: 'input', inputType: 'insertParagraph', isComposing: false })).toBe(true);
    });

    it('returns true for deleteContentBackward', () => {
      expect(TM.isInputEvent({ type: 'beforeinput', inputType: 'deleteContentBackward', isComposing: false })).toBe(true);
    });

    it('returns true for deleteContentForward', () => {
      expect(TM.isInputEvent({ type: 'input', inputType: 'deleteContentForward', isComposing: false })).toBe(true);
    });

    it('returns false for formatBold', () => {
      expect(TM.isInputEvent({ type: 'beforeinput', inputType: 'formatBold', isComposing: false })).toBe(false);
    });

    it('returns false for historyUndo', () => {
      expect(TM.isInputEvent({ type: 'beforeinput', inputType: 'historyUndo', isComposing: false })).toBe(false);
    });

    it('returns true for beforeinput with isComposing=true (even non-matching inputType)', () => {
      expect(TM.isInputEvent({ type: 'beforeinput', inputType: 'formatBold', isComposing: true })).toBe(true);
    });
  });

  // ── keydown events ─────────────────────────────────────────────────────

  describe('keydown events', () => {
    const base = { type: 'keydown', isComposing: false, ctrlKey: false, altKey: false, metaKey: false };

    it('returns true for single character key', () => {
      expect(TM.isInputEvent({ ...base, key: 'a' })).toBe(true);
    });

    it('returns true for uppercase character', () => {
      expect(TM.isInputEvent({ ...base, key: 'Z' })).toBe(true);
    });

    it('returns true for digit', () => {
      expect(TM.isInputEvent({ ...base, key: '5' })).toBe(true);
    });

    it('returns true for punctuation', () => {
      expect(TM.isInputEvent({ ...base, key: '.' })).toBe(true);
    });

    it('returns true for Enter', () => {
      expect(TM.isInputEvent({ ...base, key: 'Enter' })).toBe(true);
    });

    it('returns true for Tab', () => {
      expect(TM.isInputEvent({ ...base, key: 'Tab' })).toBe(true);
    });

    it('returns true for Space', () => {
      expect(TM.isInputEvent({ ...base, key: 'Space' })).toBe(true);
    });

    it('returns true for Backspace', () => {
      expect(TM.isInputEvent({ ...base, key: 'Backspace' })).toBe(true);
    });

    it('returns true for Delete', () => {
      expect(TM.isInputEvent({ ...base, key: 'Delete' })).toBe(true);
    });

    it('returns false for Arrow keys', () => {
      expect(TM.isInputEvent({ ...base, key: 'ArrowLeft' })).toBe(false);
      expect(TM.isInputEvent({ ...base, key: 'ArrowRight' })).toBe(false);
      expect(TM.isInputEvent({ ...base, key: 'ArrowUp' })).toBe(false);
      expect(TM.isInputEvent({ ...base, key: 'ArrowDown' })).toBe(false);
    });

    it('returns false for Escape', () => {
      expect(TM.isInputEvent({ ...base, key: 'Escape' })).toBe(false);
    });

    it('returns false for function keys', () => {
      expect(TM.isInputEvent({ ...base, key: 'F1' })).toBe(false);
      expect(TM.isInputEvent({ ...base, key: 'F12' })).toBe(false);
    });

    it('returns false for modifier-only keys', () => {
      expect(TM.isInputEvent({ ...base, key: 'Shift' })).toBe(false);
      expect(TM.isInputEvent({ ...base, key: 'Control' })).toBe(false);
      expect(TM.isInputEvent({ ...base, key: 'Alt' })).toBe(false);
      expect(TM.isInputEvent({ ...base, key: 'Meta' })).toBe(false);
    });

    it('returns false for Home/End/PageUp/PageDown', () => {
      expect(TM.isInputEvent({ ...base, key: 'Home' })).toBe(false);
      expect(TM.isInputEvent({ ...base, key: 'End' })).toBe(false);
      expect(TM.isInputEvent({ ...base, key: 'PageUp' })).toBe(false);
      expect(TM.isInputEvent({ ...base, key: 'PageDown' })).toBe(false);
    });
  });

  // ── Modifier combinations ──────────────────────────────────────────────

  describe('modifier key combinations', () => {
    it('returns false for Ctrl+A', () => {
      expect(TM.isInputEvent({ type: 'keydown', key: 'a', ctrlKey: true, altKey: false, metaKey: false, isComposing: false })).toBe(false);
    });

    it('returns false for Cmd+Z (undo)', () => {
      expect(TM.isInputEvent({ type: 'keydown', key: 'z', ctrlKey: false, altKey: false, metaKey: true, isComposing: false })).toBe(false);
    });

    it('returns false for Alt+key', () => {
      expect(TM.isInputEvent({ type: 'keydown', key: 'x', ctrlKey: false, altKey: true, metaKey: false, isComposing: false })).toBe(false);
    });

    it('returns false for Ctrl+Backspace (word delete)', () => {
      expect(TM.isInputEvent({ type: 'keydown', key: 'Backspace', ctrlKey: true, altKey: false, metaKey: false, isComposing: false })).toBe(false);
    });
  });

  // ── Unknown event types ────────────────────────────────────────────────

  describe('unknown event types', () => {
    it('returns false for unrecognized event type', () => {
      expect(TM.isInputEvent({ type: 'focus', isComposing: false })).toBe(false);
    });

    it('returns false for mousedown', () => {
      expect(TM.isInputEvent({ type: 'mousedown', isComposing: false })).toBe(false);
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// isWordBoundaryEvent
// ═══════════════════════════════════════════════════════════════════════════

describe('isWordBoundaryEvent', () => {
  const base = { ctrlKey: false, altKey: false, metaKey: false };

  it('returns true for Space', () => {
    expect(TM.isWordBoundaryEvent({ ...base, key: 'Space' })).toBe(true);
  });

  it('returns true for Tab', () => {
    expect(TM.isWordBoundaryEvent({ ...base, key: 'Tab' })).toBe(true);
  });

  it('returns true for Enter', () => {
    expect(TM.isWordBoundaryEvent({ ...base, key: 'Enter' })).toBe(true);
  });

  it('returns false for regular character', () => {
    expect(TM.isWordBoundaryEvent({ ...base, key: 'a' })).toBe(false);
  });

  it('returns false for Backspace', () => {
    expect(TM.isWordBoundaryEvent({ ...base, key: 'Backspace' })).toBe(false);
  });

  it('returns false for Delete', () => {
    expect(TM.isWordBoundaryEvent({ ...base, key: 'Delete' })).toBe(false);
  });

  it('returns false for digits', () => {
    expect(TM.isWordBoundaryEvent({ ...base, key: '9' })).toBe(false);
  });

  it('returns false for arrow keys', () => {
    expect(TM.isWordBoundaryEvent({ ...base, key: 'ArrowRight' })).toBe(false);
  });

  // ── Modifier combinations ──────────────────────────────────────────────

  it('returns false for Ctrl+Space', () => {
    expect(TM.isWordBoundaryEvent({ key: 'Space', ctrlKey: true, altKey: false, metaKey: false })).toBe(false);
  });

  it('returns false for Alt+Tab', () => {
    expect(TM.isWordBoundaryEvent({ key: 'Tab', ctrlKey: false, altKey: true, metaKey: false })).toBe(false);
  });

  it('returns false for Cmd+Enter', () => {
    expect(TM.isWordBoundaryEvent({ key: 'Enter', ctrlKey: false, altKey: false, metaKey: true })).toBe(false);
  });

  it('returns false for Ctrl+Alt+Space', () => {
    expect(TM.isWordBoundaryEvent({ key: 'Space', ctrlKey: true, altKey: true, metaKey: false })).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// isDeletionEvent
// ═══════════════════════════════════════════════════════════════════════════

describe('isDeletionEvent', () => {
  const base = { ctrlKey: false, altKey: false, metaKey: false };

  it('returns true for Backspace', () => {
    expect(TM.isDeletionEvent({ ...base, key: 'Backspace' })).toBe(true);
  });

  it('returns true for Delete', () => {
    expect(TM.isDeletionEvent({ ...base, key: 'Delete' })).toBe(true);
  });

  it('returns false for regular character', () => {
    expect(TM.isDeletionEvent({ ...base, key: 'x' })).toBe(false);
  });

  it('returns false for Space', () => {
    expect(TM.isDeletionEvent({ ...base, key: 'Space' })).toBe(false);
  });

  it('returns false for Enter', () => {
    expect(TM.isDeletionEvent({ ...base, key: 'Enter' })).toBe(false);
  });

  it('returns false for Tab', () => {
    expect(TM.isDeletionEvent({ ...base, key: 'Tab' })).toBe(false);
  });

  it('returns false for Escape', () => {
    expect(TM.isDeletionEvent({ ...base, key: 'Escape' })).toBe(false);
  });

  it('returns false for arrow keys', () => {
    expect(TM.isDeletionEvent({ ...base, key: 'ArrowLeft' })).toBe(false);
  });

  // ── Modifier combinations ──────────────────────────────────────────────

  it('returns false for Ctrl+Backspace', () => {
    expect(TM.isDeletionEvent({ key: 'Backspace', ctrlKey: true, altKey: false, metaKey: false })).toBe(false);
  });

  it('returns false for Cmd+Delete', () => {
    expect(TM.isDeletionEvent({ key: 'Delete', ctrlKey: false, altKey: false, metaKey: true })).toBe(false);
  });

  it('returns false for Alt+Backspace', () => {
    expect(TM.isDeletionEvent({ key: 'Backspace', ctrlKey: false, altKey: true, metaKey: false })).toBe(false);
  });

  it('returns false for Ctrl+Alt+Delete', () => {
    expect(TM.isDeletionEvent({ key: 'Delete', ctrlKey: true, altKey: true, metaKey: false })).toBe(false);
  });
});
