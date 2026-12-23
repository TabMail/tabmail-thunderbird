/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The random-value rule (the ID kind) beyond the shared vectors: its cost, and the context's bound for ids a request
// sends and ids it only reads. Follows iOS PrivacyRandomValueTests.

import { describe, expect, it, vi } from "vitest";
import { PrivacyFilterContext } from "../agent/modules/privacyFilter/context.js";
import { alignedExcerpt } from "../agent/modules/privacyFilter/excerpts.js";
import { PrivacyRandomDetector } from "../agent/modules/privacyFilter/randomDetector.js";
import { PrivacyRequestFilter } from "../agent/modules/privacyFilter/requestFilter.js";
import { BOUND_TEST_TIMEOUT_MS, BUDGET_MS, config, expectContextBound, TEST_KEY, timed } from "./helpers/privacyFilter.js";

// The bounds here are on CPU time (`timed`); a busy machine only takes longer on the clock.
vi.setConfig({ testTimeout: BOUND_TEST_TIMEOUT_MS });

// A random-looking id the rule hides: 20 letters and digits in one piece with many switches.
const id = (index) => {
  const digits = String(index).padStart(4, "0");
  return `k${digits}q${digits}z${digits}w${digits}`;
};
const marks = { open: "\u0001", close: "\u0002", ellipsis: "…" };

describe("the random-value rule", () => {
  it("reads a 1 MiB run with no @ inside the budget (the address search is linear)", () => {
    const units = "a".repeat(1_048_576);
    const { elapsed } = timed(() => new PrivacyRandomDetector(config).find(units, new Uint8Array(units.length)));
    expect(elapsed).toBeLessThan(BUDGET_MS);
  });

  it("refuses a request whose sent text holds one id past the bound, and keeps nothing", () => {
    const filter = new PrivacyRequestFilter(config);
    const context = new PrivacyFilterContext(config, TEST_KEY);
    const past = Array.from({ length: config.context.maximumEntries + 1 }, (_, i) => id(i)).join(" ");
    expectContextBound(() => filter.filterTexts([past], context));
    expect(context.snapshot.byOriginal.size).toBe(0);
    // Control: the same ids up to the bound go.
    const fits = Array.from({ length: config.context.maximumEntries }, (_, i) => id(i)).join(" ");
    expect(filter.filterTexts([fits], context).written.length).toBe(config.context.maximumEntries);
  });

  it("aligns an excerpt of a source full of ids without passing the bound, and hides the excerpt's ids", () => {
    const filter = new PrivacyRequestFilter(config);
    const context = new PrivacyFilterContext(config, TEST_KEY);
    const log = Array.from({ length: config.context.maximumEntries * 2 }, (_, i) => id(i)).join("\n");
    const excerpt = `…${id(41)}\n${id(42)}…`;
    const aligned = alignedExcerpt(filter, excerpt, [log], marks, [], context);
    expect(aligned?.text).toBe(excerpt);
    const result = filter.filterTexts([aligned.text], context, { scanOnly: aligned.scanOnly });
    expect(result.written.map((placeholder) => placeholder.kind)).toEqual([config.detection.random.kind, config.detection.random.kind]);
    expect(result.texts[0]).not.toContain(id(41));
  });
});
