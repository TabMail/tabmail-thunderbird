/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Every test's send path filters with the bundled privacy config. The add-on reads it with a fetch of its own
// resource, which each test's fetch mock would answer, so tests are given the engine read from the file on disk
// instead, on a fixed account key (the real loader reads the signed-in account's). Only the loader is replaced;
// test/privacyLoop.test.js covers the real one through vi.importActual.

import { readFileSync } from "node:fs";
import { vi } from "vitest";

vi.mock("../../agent/modules/privacyLoop.js", async (importOriginal) => {
  const actual = await importOriginal();
  const { decodeConfig } = await import("../../agent/modules/privacyFilter/config.js");
  const { PrivacyEngine } = await import("../../agent/modules/privacyFilter/exchange.js");
  const text = readFileSync(new URL("../../agent/modules/privacyFilter/privacy-filter-config.json", import.meta.url), "utf8");
  const { TEST_KEY } = await import("../helpers/privacyFilter.js");
  const engine = new PrivacyEngine(decodeConfig(text).config, TEST_KEY);
  // A mock function, so a test can make the config read fail where a job's scope is made.
  const bundledEngine = vi.fn(async () => engine);
  return {
    ...actual,
    bundledEngine,
    storedIdPattern: vi.fn(async () => engine.patterns.token),
    decodeStored: vi.fn(async (text, values) => engine.decode(text, values)),
    storedDecoder: vi.fn(async (values) => (text) => engine.decode(text, values)),
    // A mock function, so a test can make the loader fail at the send seam.
    singleLoop: vi.fn(async (reader, options = {}) =>
      new actual.PrivacyToolLoop(reader, actual.PrivacyLoopScope.single(engine), options)),
  };
});
