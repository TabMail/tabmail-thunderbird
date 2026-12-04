/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The pinned web-ext's own build of this commit, run as the release build runs
// it, is exactly what check-xpi-source accepts: its entries are the commit's
// shipped files (shippedTree), in a zip layout readZip reads. A web-ext update
// that changes its default ignores or its zip format, or a config edit that
// shippedTree reads differently, fails here rather than in a release run.

import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { shippedTree, xpiSourceProblems } from "../scripts/release-checks.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WEB_EXT = join(ROOT, "node_modules", "web-ext", "bin", "web-ext.js");
// Two full builds of the add-on; each takes a few seconds.
const BUILD_TIMEOUT_MS = 120_000;
// git with no user or system configuration, as in releaseChecks.test.js.
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

const temps = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "web-ext-build-"));
  temps.push(dir);
  return dir;
}

/** The files of `commit`, as a fresh checkout of the tag holds them. */
function exportOf(commit) {
  const dir = tempDir();
  const tar = join(dir, "source.tar");
  const source = join(dir, "source");
  mkdirSync(source);
  execFileSync("git", ["archive", "--format=tar", "-o", tar, commit], { cwd: ROOT, env: GIT_ENV });
  execFileSync("tar", ["-xf", tar, "-C", source]);
  return source;
}

/** The XPI web-ext builds from `source`, with the release build's command line. */
function build(source) {
  const out = tempDir();
  const home = tempDir();
  const result = spawnSync(
    process.execPath,
    [WEB_EXT, "build", "--source-dir", ".", "--config", "web-ext-config.mjs", "--artifacts-dir", out, "--filename", "tabmail.xpi"],
    // A home of its own: no user configuration is discovered. No update check.
    { cwd: source, env: { PATH: process.env.PATH, HOME: home, NO_UPDATE_NOTIFIER: "1", CI: "1" }, encoding: "utf8" },
  );
  expect(result.status, result.stderr).toBe(0);
  return readFileSync(join(out, "tabmail.xpi"));
}

describe("the pinned web-ext's build of this commit", () => {
  it(
    "holds exactly the commit's shipped files, and a changed file is refused",
    () => {
      const shipped = [...shippedTree("HEAD", undefined, ROOT).keys()];
      expect(shipped).toContain("manifest.json");
      expect(xpiSourceProblems(build(exportOf("HEAD")), "HEAD", undefined, ROOT)).toEqual([]);

      const changed = shipped.find((path) => path.endsWith(".js"));
      const source = exportOf("HEAD");
      appendFileSync(join(source, changed), "\n// changed after the tag\n");
      expect(xpiSourceProblems(build(source), "HEAD", undefined, ROOT)).toEqual([`differs from HEAD: ${changed}`]);
    },
    BUILD_TIMEOUT_MS,
  );
});
