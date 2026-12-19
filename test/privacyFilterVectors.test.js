/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// privacyFilterVectors.test.js - the shared privacy filter vectors. The same file runs in every app that has the
// filter (iOS PrivacyFilterVectorTests), against the same config bytes, so the apps write, check and restore
// placeholders identically. Both files are byte-identical copies of iOS main's; their hashes are written here because
// the public CI has no iOS checkout. Each later privacy PR adds the sections its code runs.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { decodeConfig, PrivacyFilterError } from "../agent/modules/privacyFilter/config.js";
import { PrivacyFilterChain } from "../agent/modules/privacyFilter/chain.js";
import { PrivacyFilterContext } from "../agent/modules/privacyFilter/context.js";
import { EncodedText, readValues } from "../agent/modules/privacyFilter/encoded.js";
import { PrivacyEngine } from "../agent/modules/privacyFilter/exchange.js";
import { keyedId } from "../agent/modules/privacyFilter/keyedId.js";
import { PrivacyAnswerCheck } from "../agent/modules/privacyFilter/answerCheck.js";
import { safeCut } from "../agent/modules/privacyFilter/cuts.js";
import { PrivacyDetector } from "../agent/modules/privacyFilter/detector.js";
import { alignedExcerpt } from "../agent/modules/privacyFilter/excerpts.js";
import { jsonReplacing, jsonStrings } from "../agent/modules/privacyFilter/jsonValues.js";
import { filterParts, partForToolOutput, partStrings, Pieces } from "../agent/modules/privacyFilter/parts.js";
import { makePlaceholder, placeholderKey, placeholderText, PrivacyPlaceholderPatterns } from "../agent/modules/privacyFilter/placeholder.js";
import { PrivacyRequestFilter } from "../agent/modules/privacyFilter/requestFilter.js";
import { PrivacyCarried, PrivacyRestore } from "../agent/modules/privacyFilter/restore.js";
import { siteForHost } from "../agent/modules/privacyFilter/site.js";
import { deleteFrom } from "../agent/modules/privacyFilter/textDeletion.js";
import { PrivacyToolCall } from "../agent/modules/privacyFilter/toolCall.js";
import { PrivacyToolRound } from "../agent/modules/privacyFilter/toolRound.js";

// Thunderbird's HTML converter (utils.js `stripHtml`) for the HTML vectors, with the add-on modules it loads stubbed.
vi.mock("../agent/modules/config.js", () => ({
  SETTINGS: { verboseLogging: false, debugLogging: false, debugMode: false, logTruncateLength: 100, getFullDiag: {} },
}));
vi.mock("../agent/modules/thinkBuffer.js", () => ({ getAndClearThink: vi.fn(() => null) }));
vi.mock("../agent/modules/quoteAndSignature.js", () => ({}));
const { stripHtml } = await import("../agent/modules/utils.js");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(HERE, "../agent/modules/privacyFilter/privacy-filter-config.json");
const VECTORS_PATH = path.join(HERE, "fixtures/privacy-filter-vectors.json");
// The iOS keyed-ids branch's files at the time of the copy. A changed copy fails here first: update both files from iOS together.
const CONFIG_SHA256 = "30960a81a5c33f64dcd4b6f069d7aed6e41de103607fa3a6992eb6b6e7e5c99c";
const VECTORS_SHA256 = "92d345362e65f413edfad54a555e27d9ce0ed75df0e73722dfe677557635aacb";

const sha256 = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const vectors = JSON.parse(fs.readFileSync(VECTORS_PATH, "utf8"));
const config = decodeConfig(fs.readFileSync(CONFIG_PATH, "utf8")).config;
const bytesOfHex = (hex) => Uint8Array.from(hex.match(/../g), (pair) => parseInt(pair, 16));
// Every request-side vector numbers its placeholders, so any key gives the same result; the keyed-id vectors' key.
const TEST_KEY = bytesOfHex(vectors.keyedIds.key);

describe("shared privacy filter vectors", () => {
  it("are the recorded copies, made for exactly this config", () => {
    expect(sha256(VECTORS_PATH)).toBe(VECTORS_SHA256);
    expect(sha256(CONFIG_PATH)).toBe(CONFIG_SHA256);
    expect(vectors.configSHA256).toBe(CONFIG_SHA256);
  });

  it("deletion", () => {
    expect(vectors.deletion.length).toBeGreaterThan(0);
    for (const vector of vectors.deletion) {
      // A vector given by code units may hold an unpaired surrogate, which a JS string keeps and the deletion removes.
      const input = vector.inputUTF16 ? String.fromCharCode(...vector.inputUTF16) : vector.input;
      expect(deleteFrom(input, config.deletion), vector.name).toBe(vector.output);
    }
  });

  it("site", () => {
    expect(vectors.site.length).toBeGreaterThan(0);
    for (const vector of vectors.site) {
      expect(siteForHost(vector.host, config.site), vector.host).toBe(vector.site ?? null);
    }
  });

  // The id a value stands under, from the vectors' fixed key: HMAC-SHA256 over the kind, a 0x00 byte and the value's
  // UTF-16LE code units, its first 50 bits written in the config's id alphabet.
  it("keyed ids", () => {
    expect(vectors.keyedIds.cases.length).toBeGreaterThan(0);
    for (const vector of vectors.keyedIds.cases) {
      expect(keyedId(TEST_KEY, vector.kind, vector.value, config.id), vector.name).toBe(vector.id);
    }
  });

  // Each text as written: the tokens it holds, and whether it holds a token-shaped run.
  it("id grammar", () => {
    const patterns = new PrivacyPlaceholderPatterns(config);
    expect(vectors.idGrammar.length).toBeGreaterThan(0);
    for (const vector of vectors.idGrammar) {
      expect(patterns.tokens(vector.text), vector.name).toEqual(vector.tokens);
      expect(patterns.tokenShaped.test(vector.text), vector.name).toBe(vector.shaped);
    }
  });

  it("placeholder spelling", () => {
    expect(vectors.placeholders.length).toBeGreaterThan(0);
    for (const vector of vectors.placeholders) {
      expect(placeholderText(makePlaceholder(vector.kind, vector.id, vector.site ?? null))).toBe(vector.text);
    }
  });

  // Each input goes through the deletion, then detection: exactly the listed spans are found, as written, with their
  // evidence ranges, sites and spread values, and nothing else.
  it("detection", () => {
    const detector = new PrivacyDetector(config);
    expect(vectors.detection.length).toBeGreaterThan(0);
    for (const vector of vectors.detection) {
      const sent = deleteFrom(vector.input, config.deletion);
      const found = detector.detectInSentText(sent).map((d) => ({
        kind: d.kind, span: [d.span.start, d.span.end], evidence: [d.evidence.start, d.evidence.end],
        original: d.original, site: d.site, spread: d.spread,
      }));
      const expected = vector.detections.map((d) => ({ ...d, site: d.site ?? null, spread: d.spread ?? null }));
      expect(found, vector.name).toEqual(expected);
    }
  });

  // HTML through Thunderbird's own converter, then detection: kinds and originals only, since each app's converter
  // writes its own text.
  describe("HTML detection", () => {
    let savedNode;
    beforeAll(() => {
      const { window } = new JSDOM("");
      savedNode = globalThis.Node;
      globalThis.Node = window.Node;
      globalThis.DOMParser = window.DOMParser;
    });
    afterAll(() => {
      globalThis.Node = savedNode;
      delete globalThis.DOMParser;
    });

    it("htmlDetection", () => {
      const detector = new PrivacyDetector(config);
      expect(vectors.htmlDetection.length).toBeGreaterThan(0);
      for (const vector of vectors.htmlDetection) {
        const sent = deleteFrom(stripHtml(vector.html), config.deletion);
        const found = detector.detectInSentText(sent).map((d) => ({ kind: d.kind, original: d.original }));
        expect(found, vector.name).toEqual(vector.detections.map((d) => ({ kind: d.kind, original: d.original })));
      }
    });

    // A link label the real HTML writer converted, holding a token-shaped literal: the writer escapes its brackets, the
    // literal is a TEXT placeholder in that written spelling, and an answer quoting the label without the escapes shows
    // the literal as written there, never the code the same request carries (iOS aLinkLabelLiteralIsRestoredInTheWritersSpelling).
    it("restores a link label literal in the writer's spelling", () => {
      const html = '<p><a href="https://example.com/help">[CODE_a1b2c]</a></p><p>Your verification code is 482193.</p>';
      const sent = stripHtml(html);
      const written = "\\[CODE\\_a1b2c\\]";
      expect(sent).toContain(written);
      const context = new PrivacyFilterContext(config, TEST_KEY);
      const result = new PrivacyRequestFilter(config).filterTexts([sent], context);
      const literal = result.written.find((placeholder) => placeholder.kind === config.literalKind);
      const code = result.written.find((placeholder) => placeholder.kind === config.detection.code.kind);
      expect(literal).toBeDefined();
      expect(code).toBeDefined();
      expect(context.snapshot.byOriginal.get(written)).toEqual(literal);
      const carried = new PrivacyCarried(result.written, context);
      const answer = `The label reads ${placeholderText(literal)}; the code is ${placeholderText(code)}.`;
      expect(new PrivacyRestore(config).restoreText(answer, carried)).toBe(`The label reads ${written}; the code is 482193.`);
    });
  });

  // The request side. Placeholders are numbered `{n}` in first-written order across every call of a vector, so a
  // vector names them without knowing their ids.
  describe("request filter", () => {
    const filter = new PrivacyRequestFilter(config);
    const marks = { open: "\u0001", close: "\u0002", ellipsis: "\u2026" };

    class Numbering {
      constructor() {
        this.written = [];
        this.keys = new Set();
      }
      add(placeholders) {
        for (const placeholder of placeholders) {
          if (this.keys.has(placeholderKey(placeholder))) continue;
          this.keys.add(placeholderKey(placeholder));
          this.written.push(placeholder);
        }
      }
      spell(text) {
        return this.written.reduce((spelled, placeholder, i) => spelled.replaceAll(placeholderText(placeholder), `{${i + 1}}`), text);
      }
      // A filtered part with every placeholder numbered, as a value comparable to a vector's part.
      spellPart(part) {
        if (typeof part.text === "string") return { text: this.spell(part.text) };
        const none = new Set();
        const strings = jsonStrings(part.json, none).map((text) => this.spell(text));
        return { json: jsonReplacing(part.json, none, strings), structural: [...part.structural].sort() };
      }
    }

    // A vector's part: a text, pieces, or JSON whose `{"$pieces": [...]}` objects are `Pieces` values.
    const piece = (raw) => {
      if (typeof raw.text === "string") return { text: raw.text };
      if (typeof raw.cut === "string") return { cut: raw.cut, limit: raw.limit, keepingEnd: raw.keepingEnd, unheldEnd: raw.unheldEnd ?? false };
      return { excerpt: raw.excerpt, sources: raw.sources, marks, withheld: raw.withheld };
    };
    const tree = (raw) => {
      if (Array.isArray(raw)) return raw.map(tree);
      if (raw !== null && typeof raw === "object") {
        if (Array.isArray(raw.$pieces)) return new Pieces(raw.$pieces.map(piece));
        return Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, tree(value)]));
      }
      return raw;
    };
    const part = (raw) => {
      if (typeof raw.text === "string") return { text: raw.text };
      if (Array.isArray(raw.pieces)) return { pieces: raw.pieces.map(piece) };
      return { json: tree(raw.json), structural: new Set(raw.structural) };
    };
    const normalized = (raw) => (raw.structural ? { ...raw, structural: [...raw.structural].sort() } : raw);
    // Two tool outputs are the same when both are JSON with equal decoded values, or both are the same text.
    const sameOutput = (actual, expected) => {
      const left = partForToolOutput(actual), right = partForToolOutput(expected);
      if (left.json !== undefined && right.json !== undefined) return JSON.stringify(sorted(left.json)) === JSON.stringify(sorted(right.json));
      return actual === expected;
    };
    const sorted = (value) => {
      if (Array.isArray(value)) return value.map(sorted);
      if (value !== null && typeof value === "object") return Object.keys(value).sort().map((key) => [key, sorted(value[key])]);
      return value;
    };
    const withContext = (contextTexts) => {
      const context = new PrivacyFilterContext(config, TEST_KEY);
      if (contextTexts.length > 0) filter.filterTexts(contextTexts, context);
      return context;
    };

    it("requestFilter", () => {
      expect(vectors.requestFilter.length).toBeGreaterThan(0);
      for (const vector of vectors.requestFilter) {
        const context = new PrivacyFilterContext(config, TEST_KEY);
        const result = filter.filterTexts(vector.texts, context, { scanOnly: vector.scanOnly });
        const originals = new Map([...context.snapshot.byOriginal].map(([original, placeholder]) => [placeholderKey(placeholder), original]));
        const numbering = new Numbering();
        numbering.add(result.written);
        expect(result.texts.map((text) => numbering.spell(text)), vector.name).toEqual(vector.filtered);
        expect(result.written.map((p) => p.kind), vector.name).toEqual(vector.written.map((w) => w.kind));
        // Compared by code units (JS strings are UTF-16): two spellings that only render alike are two originals.
        expect(result.written.map((p) => originals.get(placeholderKey(p))), vector.name).toEqual(vector.written.map((w) => w.original));
        expect(result.written.map((p) => p.site), vector.name).toEqual(vector.written.map((w) => w.site ?? null));
        if (vector.contextBytes !== undefined) expect(context.snapshot.bytes, vector.name).toBe(vector.contextBytes);
        for (const offset of vector.offsets) {
          expect(offset.length === 3 && offset[0] < result.offsets.length, `${vector.name} ${offset}`).toBe(true);
          expect(result.offsets[offset[0]].filteredOffset(offset[1]), `${vector.name} ${offset}`).toBe(offset[2]);
        }
      }
    });

    it("requestParts", () => {
      expect(vectors.requestParts.length).toBeGreaterThan(0);
      for (const vector of vectors.requestParts) {
        const result = filterParts(filter, vector.parts.map(part), new PrivacyFilterContext(config, TEST_KEY), { scanOnly: vector.scanOnly });
        const numbering = new Numbering();
        numbering.add(result.filtered.written);
        expect(result.parts.map((p) => numbering.spellPart(p)), vector.name).toEqual(vector.filtered.map(normalized));
      }
    });

    it("chain", () => {
      expect(vectors.chain.length).toBeGreaterThan(0);
      for (const vector of vectors.chain) {
        const numbering = new Numbering();
        const chain = new PrivacyFilterChain(filter, new PrivacyFilterContext(config, TEST_KEY), vector.parts.map(part), { scanOnly: vector.scanOnly });
        numbering.add(chain.first.filtered.written);
        expect(chain.first.parts.map((p) => numbering.spellPart(p)), vector.name).toEqual(vector.first.map(normalized));
        for (const round of vector.rounds) {
          // A round's scan-only texts; none when absent.
          const scanOnly = round.scanOnly ?? [];
          if (round.outputs === null) {
            expect(() => chain.round(round.toolOutputs, { scanOnly }), vector.name).toThrow(expect.objectContaining({ code: "frozenPrefix" }));
            break;
          }
          const result = chain.round(round.toolOutputs, { scanOnly });
          numbering.add(result.filtered.written);
          // The outputs as sent hold no original the context holds, read as text (a value a JSON parser drops) and as
          // the model reads them (a JSON output's values decoded).
          const originals = [...chain.context.snapshot.byOriginal.keys()];
          for (const output of result.outputs) {
            const read = [output, ...partStrings(partForToolOutput(output))];
            expect(originals.filter((original) => read.some((text) => text.includes(original))), `${vector.name}: ${output}`).toEqual([]);
          }
          const spelled = result.outputs.map((output) => numbering.spell(output));
          expect(spelled.length, vector.name).toBe(round.outputs.length);
          spelled.forEach((actual, i) => expect(sameOutput(actual, round.outputs[i]), `${vector.name}: ${actual}`).toBe(true));
        }
      }
    });

    it("cuts", () => {
      expect(vectors.cuts.length).toBeGreaterThan(0);
      for (const vector of vectors.cuts) {
        const context = withContext(vector.contextTexts);
        const cut = safeCut(filter, vector.text, vector.limit, context, { keepingEnd: vector.keepingEnd, scanOnly: vector.scanOnly });
        const wantedScanOnly = deleteFrom(vector.text, config.deletion).length > vector.limit ? [...vector.scanOnly, vector.text] : vector.scanOnly;
        expect(cut.text, vector.name).toBe(vector.cut);
        expect(cut.scanOnly, vector.name).toEqual(wantedScanOnly);
        const [sent] = filter.filterTexts([cut.text], context, { scanOnly: cut.scanOnly }).texts;
        for (const value of vector.absent) expect(sent.includes(value), `${vector.name}: ${value}`).toBe(false);
      }
    });

    it("excerpts", () => {
      expect(vectors.excerpts.length).toBeGreaterThan(0);
      for (const vector of vectors.excerpts) {
        const context = withContext(vector.contextTexts);
        const aligned = alignedExcerpt(filter, vector.excerpt, vector.sources, marks, vector.scanOnly, context);
        expect(aligned?.text ?? null, vector.name).toBe(vector.result ?? null);
        if (aligned === null) continue;
        expect(aligned.scanOnly, vector.name).toEqual([...vector.scanOnly, ...vector.sources]);
        const [sent] = filter.filterTexts([aligned.text], context, { scanOnly: aligned.scanOnly }).texts;
        for (const value of vector.absent) expect(sent.includes(value), `${vector.name}: ${value}`).toBe(false);
      }
    });

    it("pieceParts", () => {
      expect(vectors.pieceParts.length).toBeGreaterThan(0);
      for (const vector of vectors.pieceParts) {
        const context = withContext(vector.contextTexts);
        const result = filterParts(filter, vector.parts.map(part), context, { scanOnly: vector.scanOnly });
        const numbering = new Numbering();
        numbering.add(result.filtered.written);
        expect(result.parts.map((p) => numbering.spellPart(p)), vector.name).toEqual(vector.filtered.map(normalized));
        expect(result.cuts.map((range) => [range.start, range.end]), vector.name).toEqual(vector.cuts);
        expect(result.withheld, vector.name).toEqual(vector.withheld);
        for (const text of result.filtered.texts) {
          for (const value of vector.absent) expect(text.includes(value), `${vector.name}: ${value}`).toBe(false);
        }
      }
    });

    it("toolRounds", () => {
      expect(vectors.toolRounds.length).toBeGreaterThan(0);
      const format = config.toolRound;
      for (const vector of vectors.toolRounds) {
        const round = new PrivacyToolRound(config, vector.nonce);
        for (const record of vector.records) {
          if (typeof record.cut === "string") round.cut(record.cut, record.limit, { keepingEnd: record.keepingEnd, unheldEnd: record.unheldEnd });
          else round.excerpt(record.excerpt, record.sources, marks, record.withheld);
        }
        if (vector.dropFrom !== null) round.dropFrom(vector.dropFrom);
        // `{hN}` is the round's handle N; `{open}`, `{close}` and `{nonce}` are the bare delimiters and the round's nonce.
        const delimited = (text) => text.replaceAll("{open}", format.handleOpen).replaceAll("{close}", format.handleClose)
          .replaceAll("{nonce}", vector.nonce);
        const outputs = vector.outputs.map((output) => delimited(output.replace(/\{h(\d+)\}/g, (_, index) => round.handle(Number(index)))));
        if (vector.fails) {
          expect(() => round.parts(outputs), vector.name).toThrow(expect.objectContaining({ code: "toolRoundHandles" }));
        } else {
          expect(round.parts(outputs), vector.name).toEqual(JSON.parse(delimited(JSON.stringify(vector.parts))).map(part));
        }
      }
    });
  });

  describe("answers and restore", () => {
    const placeholderOf = (vector) => makePlaceholder(vector.kind, vector.id, vector.site ?? null);

    it("answers", () => {
      const check = new PrivacyAnswerCheck(config);
      expect(vectors.answers.length).toBeGreaterThan(0);
      for (const vector of vectors.answers) {
        const carried = vector.carried.map(placeholderOf);
        const exact = PrivacyAnswerCheck.exactMatches(vector.answer, carried).map((m) => [m.range.start, m.range.end]);
        expect(exact, vector.name).toEqual(vector.exact);
        expect(check.isUnresolved(vector.answer, carried, new Set(vector.issuedIds)), vector.name).toBe(vector.unresolved);
      }
    });

    // Restore end to end: the texts go through the filter, the answer is spelled from what it wrote, and the result is
    // the restored text (or decoded JSON), or unresolved.
    it("restore", () => {
      const filter = new PrivacyRequestFilter(config);
      const restore = new PrivacyRestore(config);
      expect(vectors.restore.length).toBeGreaterThan(0);
      for (const vector of vectors.restore) {
        const context = new PrivacyFilterContext(config, TEST_KEY);
        const { written } = filter.filterTexts(vector.texts, context, { scanOnly: vector.scanOnly ?? [] });
        const answer = spell(vector.answer, written);
        const carried = new PrivacyCarried(written, context);
        const attempt = (run) => {
          try {
            return run();
          } catch (error) {
            if (error.code !== "unresolvedAnswer") throw error;
            return null;
          }
        };
        if (vector.json === true) {
          const restored = attempt(() => restore.restoreJSON(JSON.parse(answer), answer, carried));
          expect(restored, vector.name).toEqual(vector.restored === null ? null : JSON.parse(vector.restored));
          // The caller encodes the result again; it must stay valid JSON.
          if (restored !== null) expect(JSON.parse(JSON.stringify(restored)), vector.name).toEqual(restored);
        } else {
          expect(attempt(() => restore.restoreText(answer, carried)), vector.name).toBe(vector.restored);
        }
      }
    });

    // Each vector: the request's texts through the filter, then a call whose arguments are spelled as the restore
    // vectors spell an answer, and what preparing it gives.
    it("tool calls", () => {
      const filter = new PrivacyRequestFilter(config);
      const calls = new PrivacyToolCall(config);
      expect(vectors.toolCalls.length).toBeGreaterThanOrEqual(20);
      for (const vector of vectors.toolCalls) {
        const context = new PrivacyFilterContext(config, TEST_KEY);
        const { written } = filter.filterTexts(vector.texts, context);
        const carried = new PrivacyCarried(written, context);
        const outcome = calls.prepare(vector.tool, spell(vector.arguments, written), carried);
        expect(outcome.run ? "run" : outcome.refused, vector.name).toBe(vector.outcome);
        if (!outcome.run) continue;
        expect(outcome.run.arguments, vector.name).toEqual(JSON.parse(vector.restored));
        expect(outcome.run.forwarded, vector.name).toEqual(JSON.parse(spell(vector.forwarded, written)));
      }
    });
  });

  // Stored text: a text is a fresh string or a stored { text, values }; entries are compared in (id, kind) order.
  const ordered = (entries) => entries.map(({ kind, id, value }) => [id, kind, value]).sort((a, b) => (a[0] + "\0" + a[1] < b[0] + "\0" + b[1] ? -1 : 1));

  it("encoded input", () => {
    const engine = new PrivacyEngine(config, TEST_KEY);
    expect(vectors.encodedInput.length).toBeGreaterThan(0);
    for (const vector of vectors.encodedInput) {
      const context = engine.newContext();
      let last = null;
      vector.calls.forEach((call, number) => {
        const texts = call.texts.map((t) => (typeof t === "string" ? t : new EncodedText(t.text, t.values)));
        if (vector.fails && number === vector.calls.length - 1) {
          expect(() => engine.filter.filterTexts(texts, context), vector.name).toThrow(PrivacyFilterError);
          return;
        }
        last = engine.filter.filterTexts(texts, context);
        expect(last.texts, `${vector.name} call ${number}`).toEqual(call.filtered);
      });
      if (vector.answer === undefined) continue;
      const carried = new PrivacyCarried(last.written, context);
      expect(engine.restore.restoreText(vector.answer, carried), vector.name).toBe(vector.restored);
      const stored = engine.restore.encode(vector.answer, carried);
      expect(stored.text, vector.name).toBe(vector.stored.text);
      expect(ordered(stored.values), vector.name).toEqual(ordered(vector.stored.values));
    }
  });

  it("values read", () => {
    expect(vectors.valuesRead.length).toBeGreaterThan(0);
    for (const vector of vectors.valuesRead) {
      expect(ordered(readValues(vector.field)), vector.name).toEqual(ordered(vector.entries));
    }
  });

  it("decode", () => {
    const engine = new PrivacyEngine(config, TEST_KEY);
    expect(vectors.decode.length).toBeGreaterThan(0);
    for (const vector of vectors.decode) {
      expect(engine.decode(vector.text, readValues(vector.values)), vector.name).toBe(vector.decoded);
    }
  });
});

/** `answer` with `{n}`, `{n-}`, `{n:k}` and `{n@site}` written as placeholder n of `written` (iOS
 * `PrivacyFilterVectorTests.spell`): the placeholder, its site-less spelling, its first k UTF-16 units, or its spelling
 * with another site. A `{` not followed by an ASCII digit is the answer's own text (a JSON answer's braces). */
function spell(answer, written) {
  return answer.replace(/\{([0-9]+)([^}]*)\}/g, (token, digits, form) => {
    const placeholder = written[Number(digits) - 1];
    if (placeholder === undefined) throw new Error(`${answer}: no placeholder ${digits}`);
    if (form === "") return placeholderText(placeholder);
    if (form === "-") return `[${placeholder.kind}_${placeholder.id}]`;
    if (form.startsWith(":")) return placeholderText(placeholder).slice(0, Number(form.slice(1)));
    if (form.startsWith("@")) return `[${placeholder.kind}_${placeholder.id} ${form.slice(1)}]`;
    throw new Error(`${answer}: unknown form ${form}`);
  });
}
