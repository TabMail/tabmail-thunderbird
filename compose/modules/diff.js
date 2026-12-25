/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

var TabMail = TabMail || {};

// Central computeDiff helper (moved from diff_utils.js)
if (!TabMail.computeDiff) {
  TabMail.computeDiff = function (text1, text2, cursorOffsetInText1 = undefined) {
    if (text1 === text2) {
      return text1 ? [[0, text1]] : [];
    }

    // No stripping of trailing newlines - texts are compared as-is.
    // The quote/signature boundary handling strips trailing newlines from
    // user text during extraction and adds separator <br>s during rendering.
    const text1Trimmed = text1;
    const text2Trimmed = text2;

    // ------------------------------------------------------------------
    // FIRST-PASS: Tokenization and token-level diff
    //
    // We keep newlines as standalone tokens and may normalize runs of spaces
    // for equality comparison only (controlled by config).
    // ------------------------------------------------------------------

    const perfEnabled = !!(TabMail.config && TabMail.config.diffPerfLogging);
    const usePerf = (function(){ try { return (typeof performance !== "undefined" && typeof performance.now === "function"); } catch (_) { return false; } })();
    function _now() { try { return usePerf ? performance.now() : Date.now(); } catch (_) { return Date.now(); } }
    const tTokStart = _now();
    const origTokens = (TabMail.getTokenParts ? TabMail.getTokenParts(text1Trimmed) : [text1Trimmed]);
    const newTokens = (TabMail.getTokenParts ? TabMail.getTokenParts(text2Trimmed) : [text2Trimmed]);
    const tTokEnd = _now();

    function _isWhitespaceNoNl(tok) {
      return typeof tok === "string" && tok.length > 0 && tok.indexOf("\n") === -1 && /^[ \t\u00A0]+$/.test(tok);
    }
    function _eqToken(a, b) {
      if (a === b) return true;
      const cfg = (TabMail.config && TabMail.config.tokens) || {};
      // Keep newline equality strict to preserve structure
      if (a === "\n" || b === "\n") return false;
      if (cfg.normalizeWhitespaceForEquality && _isWhitespaceNoNl(a) && _isWhitespaceNoNl(b)) {
        return true;
      }
      return a === b;
    }

    // Comparator used by jsdiff arrays (kept simple now that patience is removed)
    function _eqTokenWithMetrics(a, b) { return _eqToken(a, b); }

    // Use jsdiff arrays over our tokens
    // Ensure jsdiff is available (loaded via compose/background.js)
    if (!(typeof Diff !== "undefined" && Diff.diffArrays)) {
      console.error("[TabMail Diff] jsdiff not loaded in compose context; Diff.diffArrays unavailable.");
    }
    const tTokDiffStart = _now();
    const jsdiffComponents = (typeof Diff !== "undefined" && Diff.diffArrays)
      ? Diff.diffArrays(origTokens, newTokens, { comparator: _eqTokenWithMetrics })
      : [];
    const tTokDiffEnd = _now();
    const tokenOps = [];
    for (const comp of jsdiffComponents) {
      if (comp.added) {
        tokenOps.push({ op: 1, a: [], b: comp.value || [] });
      } else if (comp.removed) {
        tokenOps.push({ op: -1, a: comp.value || [], b: [] });
      } else {
        // Equal block: split into single-token equal ops to match downstream expectations
        const vals = comp.value || [];
        for (const tok of vals) {
          tokenOps.push({ op: 0, a: [tok], b: [tok] });
        }
      }
    }

    const tokenLevelDiffs = [];
    for (const blk of tokenOps) {
      if (blk.op === 0) {
        // equal: one token on each side
        tokenLevelDiffs.push([0, blk.a[0]]);
      } else if (blk.op === -1) {
        // delete: push each token individually to preserve boundaries
        for (const tok of (blk.a || [])) {
          tokenLevelDiffs.push([-1, tok]);
        }
      } else if (blk.op === 1) {
        // insert: push each token individually to preserve boundaries
        for (const tok of (blk.b || [])) {
          tokenLevelDiffs.push([1, tok]);
        }
      }
    }

    try {
      if (TabMail.config && TabMail.config.diffLogGrouping) {
        const sample = tokenLevelDiffs.slice(0, 6).map((e) => ({ op: e[0], len: (e[1]||"").length, txt: JSON.stringify((e[1]||"").slice(0, 80)) }));
        const equalsCount = tokenOps.filter((b) => b.op === 0).length;
        TabMail.log.debug('diff', "Token-level diffs (jsdiff-arrays)", { blocks: tokenLevelDiffs.length, equalsCount, sample });

        // Detailed token diff debugging similar to renderText diff debug
        try {
          const cfg = (TabMail.config && TabMail.config.tokens) || {};
          const maxTok = typeof cfg.sampleLogCount === "number" ? cfg.sampleLogCount : 20;
          console.groupCollapsed("[TabMail] Token Diff Debug");
          console.debug("[TabMail] tokenEq.normalizeWhitespace:", !!cfg.normalizeWhitespaceForEquality);
          console.debug("[TabMail] origTokens sample:", origTokens.slice(0, maxTok).map((t) => JSON.stringify(t)));
          console.debug("[TabMail] newTokens sample:", newTokens.slice(0, maxTok).map((t) => JSON.stringify(t)));
          // Table for tokenOps blocks
          const tokenOpsTable = tokenOps.slice(0, 40).map((b) => ({
            op: b.op,
            aLen: b.a ? b.a.length : 0,
            bLen: b.b ? b.b.length : 0,
            aText: JSON.stringify((b.a || []).join("").slice(0, 80)),
            bText: JSON.stringify((b.b || []).join("").slice(0, 80)),
          }));
          console.table(tokenOpsTable);
          // Table for flattened token-level diffs
          const tokenLevelTable = tokenLevelDiffs.slice(0, 40).map((d) => ({
            op: d[0],
            len: (d[1] || "").length,
            txt: JSON.stringify((d[1] || "").slice(0, 120)),
          }));
          console.table(tokenLevelTable);
          console.groupEnd();
        } catch (e) {
          console.warn("[TabMail] Unable to render token diff debug", e);
        }
      }
    } catch (_) {}

    // ------------------------------------------------------------------
    // SECOND-PASS: Char-level inner rediff inside replacement hunks only
    // ------------------------------------------------------------------

    let charDiffCount = 0;
    let charDiffTotalMs = 0;
    let charFirstStart = null;
    let charLastEnd = null;
    function refineReplacementHunks(d, cursorSkipOffset) {
      const refined = [];
      let origPos = 0;
      for (let i = 0; i < d.length; i++) {
        const cur = d[i];
        const next = d[i + 1];
        if (cur && next && cur[0] === -1 && next[0] === 1) {
          const delText = cur[1] || "";
          const insText = next[1] || "";
          const delStart = origPos;
          const delEnd = delStart + delText.length;
          // const cursorInside =
          //   typeof cursorSkipOffset === "number" &&
          //   cursorSkipOffset >= delStart &&
          //   cursorSkipOffset <= delEnd;

          // if (cursorInside) {
          //   // Keep token-level replacement at the cursor position; skip char refine
          //   refined.push(cur, next);
          //   origPos += delText.length;
          //   i++; // consume next
          //   continue;
          // }

          const subDmp = new diff_match_patch();
          subDmp.Diff_EditCost = TabMail.config.dmpEditCost || 4;
          const tCharStart = _now();
          const inner = subDmp.diff_main(delText, insText, /*checkLines*/ true);
          const tCharEnd = _now();
          charDiffCount++;
          charDiffTotalMs += tCharEnd - tCharStart;
          if (charFirstStart === null) charFirstStart = tCharStart;
          charLastEnd = tCharEnd;
          refined.push(...inner);
          origPos += delText.length;
          i++; // consumed next
        } else {
          refined.push(cur);
          if (cur && cur[0] !== 1) {
            origPos += (cur[1] || "").length;
          }
        }
      }
      return refined;
    }

    const refinedDiffs = refineReplacementHunks(tokenLevelDiffs, cursorOffsetInText1);

    if (perfEnabled) {
      try {
        const tokMs = tTokEnd - tTokStart;
        const tokDiffMs = tTokDiffEnd - tTokDiffStart;
        TabMail.log.debug('diff', "DiffPerf", {
          timingSource: usePerf ? "performance.now" : "Date.now",
          tokenization: { start: tTokStart, end: tTokEnd, ms: Number(tokMs.toFixed(3)) },
          tokenDiff: { start: tTokDiffStart, end: tTokDiffEnd, ms: Number(tokDiffMs.toFixed(3)) },
          charDiff: {
            calls: charDiffCount,
            totalMs: Number(charDiffTotalMs.toFixed(3)),
            firstStart: charFirstStart,
            lastEnd: charLastEnd,
          },
          textLens: { orig: (text1 || "").length, new: (text2 || "").length },
          counts: {
            origTokens: origTokens.length,
            newTokens: newTokens.length,
            jsdiffComponents: jsdiffComponents.length,
            tokenOps: tokenOps.length,
            tokenLevelDiffs: tokenLevelDiffs.length,
            refinedDiffs: refinedDiffs.length,
          },
        });
      } catch (_) {}
    }

    // ------------------------------------------------------------------
    // MERGE-PASS (moved): merge adjacent diffs of the same type to reduce fragmentation
    // Place this before sentence split so we merge after char-level refinement
    // ------------------------------------------------------------------
    function mergeAdjacentDiffs(diffs) {
      if (!diffs || diffs.length === 0) return diffs;
      const merged = [];
      let current = null;
      for (const diff of diffs) {
        const op = diff[0];
        const text = diff[1];
        if (current && current.op === op) {
          current.text += text;
        } else {
          if (current) merged.push([current.op, current.text]);
          current = { op, text };
        }
      }
      if (current) merged.push([current.op, current.text]);
      return merged;
    }

    const mergedAfterChar = mergeAdjacentDiffs(refinedDiffs);

    try {
      if (TabMail.config && TabMail.config.diffLogGrouping) {
        const sample = mergedAfterChar.slice(0, 6).map((e) => ({ op: e[0], len: (e[1]||"").length, txt: JSON.stringify((e[1]||"").slice(0, 80)) }));
        TabMail.log.debug('diff', "Post-merge (after char refine)", {
          refinedCount: refinedDiffs.length,
          mergedCount: mergedAfterChar.length,
          reduction: refinedDiffs.length - mergedAfterChar.length,
          sample,
        });
      }
    } catch (_) {}

    // ------------------------------------------------------------------
    // THIRD-PASS: split any insert/delete diff that still spans multiple
    // sentences so that sentence-aware features (cursor highlighting,
    // accept/reject, etc.) operate on per-sentence units.  We reuse the
    // same splitter implemented in sentences.js to guarantee identical
    // boundaries across the codebase.
    // ------------------------------------------------------------------
    function splitDiffsBySentence(d) {
      const expanded = [];
      for (const entry of d) {
        const op = entry[0];
        const txt = entry[1];
        const parts = TabMail.splitIntoSentences(txt);
        if (parts.length <= 1) {
          expanded.push(entry);
        } else {
          for (const p of parts) {
            if (p) expanded.push([op, p]);
          }
        }
      }
      return expanded;
    }

    const expandedDiffs = splitDiffsBySentence(mergedAfterChar);
    try {
      if (TabMail.config && TabMail.config.diffLogGrouping) {
        const sample = expandedDiffs.slice(0, 6).map((e) => ({ op: e[0], len: (e[1]||"").length, txt: JSON.stringify((e[1]||"").slice(0, 80)) }));
        TabMail.log.debug('diff', "Post-split sentence fragments", { count: expandedDiffs.length, sample });
        // Extra diagnostics: count of pure "\n" fragments to detect newline loss
        const newlineTokens = expandedDiffs.filter((e) => typeof e[1] === "string" && /^\n+$/.test(e[1]));
        if (newlineTokens.length > 0) {
          TabMail.log.debug('diff', "Newline-only fragments detected", {
            count: newlineTokens.length,
            lengths: newlineTokens.map((e) => e[1].length).slice(0, 10),
          });
        }
      }
    } catch (_) {}

    // ------------------------------------------------------------------
    // FOURTH-PASS: annotate each diff with sentence indices for both the
    // original and corrected texts. For op === -1, corrected index is -1;
    // for op === 1, original index is -1.
    // ------------------------------------------------------------------
    function annotateDiffsWithSentenceIndices(d, originalText, correctedText) {
      const annotated = [];
      const origSentences = TabMail.splitIntoSentences(originalText);
      const newSentences = TabMail.splitIntoSentences(correctedText);

      // Prepare sentence length arrays
      const origLens = origSentences.map((s) => s.length);
      const newLens = newSentences.map((s) => s.length);

      let origPos = 0;
      let newPos = 0;

      let origSentIdx = 0;
      let newSentIdx = 0;

      let origSentEnd = origLens.length > 0 ? origLens[0] : 0;
      let newSentEnd = newLens.length > 0 ? newLens[0] : 0;

      for (const entry of d) {
        const op = entry[0];
        const txt = entry[1] || "";
        const len = txt.length;

        // Advance sentence pointers to ensure current positions are within bounds
        while (origSentIdx < origLens.length && origPos >= origSentEnd) {
          origSentIdx++;
          origSentEnd += origLens[origSentIdx] || 0;
        }
        while (newSentIdx < newLens.length && newPos >= newSentEnd) {
          newSentIdx++;
          newSentEnd += newLens[newSentIdx] || 0;
        }

        // Determine sentence indices for this diff
        let origIdxForThis;
        if (op === 1) {
          origIdxForThis = origSentIdx;
        } else if (origSentIdx < origLens.length) {
          origIdxForThis = origSentIdx;
        } else if (origLens.length > 0) {
          origIdxForThis = origLens.length - 1;
        } else {
          origIdxForThis = -1;
        }

        let newIdxForThis;
        if (op === -1) {
          newIdxForThis = newSentIdx;
        } else if (newSentIdx < newLens.length) {
          newIdxForThis = newSentIdx;
        } else if (newLens.length > 0) {
          newIdxForThis = newLens.length - 1;
        } else {
          newIdxForThis = -1;
        }

        annotated.push([op, txt, origIdxForThis, newIdxForThis]);

        // Advance positions
        if (op !== 1) {
          origPos += len;
        }
        if (op !== -1) {
          newPos += len;
        }
      }

      return annotated;
    }

    // Use TRIMMED text for sentence annotation to match the diff content.
    const annotatedDiffs = annotateDiffsWithSentenceIndices(
      expandedDiffs,
      text1Trimmed,
      text2Trimmed
    );

    return annotatedDiffs;

  };
}

Object.assign(TabMail, {
  /**
   * Filters diffs based on completion vs edit mode and cursor position.
   * Creates op=0 entries for filtered content to maintain text structure.
   * @param {Array<Array<number, string>>} diffs The computed diffs.
   * @param {string} originalText The original text.
   * @param {string} correctedText The corrected text.
   * @param {number} cursorPosition The current cursor position.
   * @returns {Object} Object containing suggestMode, filtered diffs, and suggested cursor position.
   */
  _filterDiffsForSuggestion(
    diffs,
    originalText,
    correctedText,
    cursorPosition
  ) {
    // Find the current sentence containing the cursor
    const sentences = TabMail.splitIntoSentences(originalText);
    const cursorSentenceIndex = TabMail.findSentenceContainingCursor(
      sentences,
      cursorPosition
    );

    // If we don't have the sentence index, we should treat it as a situation where we have an empty writeup.
    let sentenceStart = 0;
    let sentenceEnd = 0;
    let sentenceText = "";

    // Only if we have sentence index, we should get the sentence boundaries.
    if (cursorSentenceIndex !== -1) {
      sentenceStart = TabMail.getSentenceStartOffset(
        originalText,
        cursorSentenceIndex
      );
      sentenceEnd = sentenceStart + sentences[cursorSentenceIndex].length;
      sentenceText = sentences[cursorSentenceIndex];
    }

    // console.log("[TMDBG Filter] Sentence boundaries:", {
    //   sentenceIndex: cursorSentenceIndex,
    //   sentenceStart,
    //   sentenceEnd,
    //   sentenceText,
    // });

    // Filter diffs: show current sentence + consecutive inserts
    const filteredDiffs = [];
    let currentOffset = 0;
    let inConsecutiveInserts = false;
    let firstDiffPosition = -1;
    let disableCursorHinting = false;
    let numDiffsShown = 0;

    for (const diff of diffs) {
      const op = diff[0];
      const text = diff[1];

      // Calculate diff boundaries
      const diffStart = currentOffset;
      // Note for insert, the length is zero -- the insertion happens at the
      // location, but it does not take up any space in terms of the original
      // text.
      const diffEnd = diffStart + (op === 1 ? 0 : text.length);

      // Set the first diff position if we haven't found it yet
      if (firstDiffPosition === -1 && op !== 0) {
        firstDiffPosition = diffStart;
      }

      // Check if this diff is in the current sentence
      // Treat insertions that occur exactly at sentenceEnd as belonging to the
      // sentence so they can be accepted without moving the cursor.
      const isInCurrentSentence =
        (diffStart < sentenceEnd && diffEnd >= sentenceStart) ||
        (op === 1 && diffStart === sentenceEnd);

      // Check if we should show this diff
      let shouldShow = false;

      // console.log("[TMDBG Filter] Current diff status:", {
      //   op: op,
      //   text: text,
      //   diffStart: diffStart,
      //   diffEnd: diffEnd,
      //   isInCurrentSentence: isInCurrentSentence,
      //   inConsecutiveInserts: inConsecutiveInserts,
      //   numDiffsShown: numDiffsShown,
      //   disableCursorHinting: disableCursorHinting,
      //   sentenceStart: sentenceStart,
      //   sentenceEnd: sentenceEnd,
      //   sentenceText: sentenceText,
      // });

      if (isInCurrentSentence) {
        // Always show diffs within the current sentence
        shouldShow = true;
        // Disable cursor hinting if any diffs (op !== 0) are in the current sentence
        if (op !== 0) {
          disableCursorHinting = true;
        }
        // Set consecutive inserts flag to true if current op is an insert so that if our last diff in the sentence was an insert, we continue showing inserts afterwards.
        inConsecutiveInserts = op === 1;
      } else if (
        diffEnd === originalText.length &&
        numDiffsShown === 0 &&
        cursorSentenceIndex === sentences.length - 1 &&
        op === 1
      ) {
        // If (1) we're at the end of the original text, (2) our selected
        // sentence is the last sentence, and (3) we've not shown any diffs
        // yet, we should behave as if we're in a consecutive insert situation.
        shouldShow = true;
        // Also set the flag to true just in case.
        inConsecutiveInserts = true;
        // Also disable cursor hinting -- we are still completing the last sentence.
        disableCursorHinting = true;
      } else if (inConsecutiveInserts && op === 1) {
        // After current sentence, if we still have the consecutive inserts
        // flag (this means last diff in sentence was an insert), show the insert
        shouldShow = true;
        // Also disable cursor hinting -- we are still completing the last sentence.
        disableCursorHinting = true;
      } else {
        // In all other cases, we ran into the end of the diffs that we should show.
        shouldShow = false;
        inConsecutiveInserts = false;
      }

      if (shouldShow) {
        // Show the diff as-is
        filteredDiffs.push(diff);
        if (op !== 0) {
          numDiffsShown++;
        }
      } else {
        // Convert to equal (op=0) to hide the diff if it's not an insert
        if (op !== 1) {
          // Sanitize sentence indices – enforce numbers; log if unexpected
          let sOrig = diff[2];
          let sNew = diff[3];
          if (typeof sOrig !== "number" || typeof sNew !== "number") {
            try {
              console.warn("[TabMail Diff] Non-numeric sentence indices encountered in filtering; coercing.", {
                sOrigType: typeof sOrig,
                sNewType: typeof sNew,
                op: diff[0],
              });
            } catch (_) {}
          }
          sOrig = typeof sOrig === "number" ? sOrig : -1;
          sNew = typeof sNew === "number" ? sNew : -1;
          filteredDiffs.push([0, text, sOrig, sNew]);
        }
        // Note: for op===1 (insert), we don't add, which causes it to be dropped from render.
      }

      // Update offset for next iteration (note we only count based on original
      // text, not the diffs)
      if (op === 0 || op === -1) {
        // Equal or delete
        currentOffset += text.length;
      }
    }

    // console.log("[TMDBG Filter] Filtering result:", {
    //   originalDiffsCount: diffs.length,
    //   filteredDiffsCount: filteredDiffs.length,
    //   firstDiffPosition: firstDiffPosition,
    //   inConsecutiveInserts: inConsecutiveInserts,
    //   numDiffsShown: numDiffsShown,
    //   disableCursorHinting: disableCursorHinting,
    //   sentenceStart: sentenceStart,
    //   sentenceEnd: sentenceEnd,
    //   sentenceText: sentenceText,
    // });

    return {
      diffs: filteredDiffs,
      firstDiffPosition: firstDiffPosition,
      disableCursorHinting: disableCursorHinting,
    };
  },

  /**
   * Renders the differences between the original and corrected text in the editor.
   * This version isolates the user-written content from quotes and signatures to
   * prevent an accidental modification of those sections. It now fetches the
   * original text from the editor directly and corrected text from the state
   * to prevent synchronization issues. It also blocks user input during rendering.
   * @param {boolean} show_diffs Whether to show the diffs -- if false, we render the original text.
   */
  renderText: function (
    show_diffs = true,
    show_newlines = true,
    force = false
  ) {
    return TabMail.renderComposePreview(show_diffs);
  },
});
