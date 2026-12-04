/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// releaseChecks.test.js — the checks the release build workflow runs
// (scripts/release-checks.mjs and the three check-*.mjs scripts). Properties:
//  1. A tag is built only when it is vX.Y.Z, its commit is on the main branch,
//     and manifest.json at that commit names the same version.
//  2. The attest job accepts only exactly the files its build jobs reported,
//     each with the SHA-256 that job reported: no extra, missing, nested or
//     linked file, and no file whose bytes changed.
//  3. An XPI passes only when its file entries are exactly the tracked files
//     web-ext ships from the commit, each byte-equal to the commit's blob: a
//     changed byte, an extra, duplicate, ignored or missing entry, a shipped link,
//     or a zip the reader cannot read exactly is refused.
//  4. Each script exits 0 on a pass and 1 with its reasons on a refusal.

import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  artifactProblems,
  readZip,
  sha256Of,
  shippedTree,
  tagProblem,
  xpiSourceProblems,
} from "../scripts/release-checks.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPTS = join(ROOT, "scripts");

// Git for the test repositories only: no user or system configuration (so no
// commit signing), a fixed identity, and no network.
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

const temps = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "release-checks-"));
  temps.push(dir);
  return dir;
}

function git(repo, ...args) {
  return execFileSync("git", args, { cwd: repo, env: GIT_ENV, encoding: "utf8" }).trim();
}

function write(repo, path, content) {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), content);
}

const manifest = (version) => JSON.stringify({ manifest_version: 3, version });

/** A repository on branch main with `files` committed; returns its path. */
function repoWith(files) {
  const repo = tempDir();
  git(repo, "init", "--quiet", "--initial-branch=main");
  for (const [path, content] of Object.entries(files)) write(repo, path, content);
  git(repo, "add", "--all");
  git(repo, "commit", "--quiet", "-m", "first");
  return repo;
}

/**
 * A zip file of `entries`: `{ name, data, method (0 stored, 8 deflate), flags,
 * crc, size, localName }`, the last three overriding the true values; `local`
 * overrides the local header's `{ version, flags, method, crc, compressedSize,
 * size }` alone, and `gap` follows the entry's data. `before` precedes the
 * first entry (every offset counts it). The end record states `count` records
 * (default: all of them), carries `comment`, and `after` follows it.
 */
function zipOf(entries, { count = entries.length, comment = "", after = "", before = "" } = {}) {
  const locals = [Buffer.from(before)];
  const centrals = [];
  let offset = Buffer.byteLength(before);
  for (const entry of entries) {
    const data = Buffer.from(entry.data ?? "");
    const method = entry.method ?? 0;
    const stored = method === 8 ? deflateRawSync(data) : data;
    const crc = entry.crc ?? crc32(data);
    const size = entry.size ?? data.length;
    const name = Buffer.from(entry.name);
    const localName = Buffer.from(entry.localName ?? entry.name);
    const flags = entry.flags ?? 0;

    const own = entry.local ?? {};
    const gap = Buffer.from(entry.gap ?? "");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(own.version ?? 20, 4);
    local.writeUInt16LE(own.flags ?? flags, 6);
    local.writeUInt16LE(own.method ?? method, 8);
    local.writeUInt32LE(own.crc ?? crc, 14);
    local.writeUInt32LE(own.compressedSize ?? stored.length, 18);
    local.writeUInt32LE(own.size ?? size, 22);
    local.writeUInt16LE(localName.length, 26);
    locals.push(local, localName, stored, gap);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + localName.length + stored.length + gap.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(Buffer.byteLength(comment), 20);
  return Buffer.concat([...locals, directory, end, Buffer.from(comment), Buffer.from(after)]);
}

/** One zip of `entries` with `change(bytes, end, directory)` applied to it, the offsets of its end record and central directory given. */
function changedZip(entries, change) {
  const bytes = zipOf(entries);
  const end = bytes.length - 22;
  change(bytes, end, bytes.readUInt32LE(end + 16));
  return bytes;
}

function runScript(script, args, cwd = ROOT) {
  return spawnSync(process.execPath, [join(SCRIPTS, script), ...args], { cwd, env: GIT_ENV, encoding: "utf8" });
}

describe("tagProblem", () => {
  function taggedRepo(version = "1.2.3", tag = `v${version}`) {
    const repo = repoWith({ "manifest.json": manifest(version) });
    git(repo, "tag", "-a", "-m", "release", tag);
    return repo;
  }

  it("accepts a vX.Y.Z tag on main whose manifest names its version", () => {
    expect(tagProblem("v1.2.3", "main", taggedRepo())).toBeNull();
  });

  it("accepts a lightweight tag as well as an annotated one", () => {
    const repo = repoWith({ "manifest.json": manifest("2.0.10") });
    git(repo, "tag", "v2.0.10");
    expect(tagProblem("v2.0.10", "main", repo)).toBeNull();
  });

  it.each(["1.2.3", "v1.2", "v1.2.3-rc1", "v1.2.3.4", "V1.2.3", "", undefined])("refuses the tag name %j", (tag) => {
    expect(tagProblem(tag, "main", taggedRepo())).toMatch(/is not a release tag/);
  });

  it("refuses a tag that does not exist", () => {
    expect(tagProblem("v9.9.9", "main", taggedRepo())).toMatch(/does not exist/);
  });

  it("refuses a tag whose commit is not on main", () => {
    const repo = repoWith({ "manifest.json": manifest("1.0.0") });
    git(repo, "switch", "--quiet", "-c", "side");
    write(repo, "manifest.json", manifest("1.2.3"));
    git(repo, "commit", "--quiet", "-am", "side");
    git(repo, "tag", "v1.2.3");
    expect(tagProblem("v1.2.3", "main", repo)).toMatch(/is not on main/);
  });

  it("refuses a manifest version other than the tag's", () => {
    expect(tagProblem("v1.2.4", "main", taggedRepo("1.2.3", "v1.2.4"))).toMatch(/version is 1\.2\.3, not 1\.2\.4/);
  });

  it("reads the manifest from the tagged commit, not the working tree", () => {
    const repo = taggedRepo("1.2.3", "v1.2.4");
    write(repo, "manifest.json", manifest("1.2.4"));
    expect(tagProblem("v1.2.4", "main", repo)).toMatch(/version is 1\.2\.3/);
  });

  it("refuses a commit without manifest.json or with a damaged one", () => {
    const missing = repoWith({ "README.md": "notes" });
    git(missing, "tag", "v1.0.0");
    expect(tagProblem("v1.0.0", "main", missing)).toMatch(/manifest\.json is missing/);

    const damaged = repoWith({ "manifest.json": "{ not json" });
    git(damaged, "tag", "v1.0.0");
    expect(tagProblem("v1.0.0", "main", damaged)).toMatch(/not valid JSON/);
  });

  it("check-release-tag.mjs exits 0 on a buildable tag and 1 with the reason otherwise", () => {
    const repo = taggedRepo();
    const pass = runScript("check-release-tag.mjs", ["v1.2.3", "main"], repo);
    expect(pass.status).toBe(0);
    expect(pass.stdout).toContain("v1.2.3 is on main");

    const fail = runScript("check-release-tag.mjs", ["v9.9.9", "main"], repo);
    expect(fail.status).toBe(1);
    expect(fail.stderr).toContain("check-release-tag: tag v9.9.9 does not exist");

    expect(runScript("check-release-tag.mjs", ["v1.2.3"], repo).status).toBe(1);
  });
});

describe("artifactProblems", () => {
  const A = "first artifact";
  const B = "second artifact";

  function folderWith(files) {
    const folder = tempDir();
    for (const [name, content] of Object.entries(files)) writeFileSync(join(folder, name), content);
    return folder;
  }

  const pairsFor = (files) => Object.entries(files).flatMap(([name, content]) => [name, sha256Of(Buffer.from(content))]);

  it("accepts exactly the named files with their reported SHA-256", () => {
    const files = { "a.xpi": A, "b.exe": B };
    expect(artifactProblems(folderWith(files), pairsFor(files))).toEqual([]);
  });

  it("refuses a file whose bytes differ from what its job reported", () => {
    const folder = folderWith({ "a.xpi": A, "b.exe": `${B}!` });
    const problems = artifactProblems(folder, pairsFor({ "a.xpi": A, "b.exe": B }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^b\.exe has SHA-256 [0-9a-f]{64}, but its build job reported/);
  });

  it("refuses an extra file and a missing file", () => {
    expect(artifactProblems(folderWith({ "a.xpi": A, "b.exe": B }), pairsFor({ "a.xpi": A }))).toEqual([
      "unexpected files: b.exe",
    ]);
    expect(artifactProblems(folderWith({ "a.xpi": A }), pairsFor({ "a.xpi": A, "b.exe": B }))).toEqual([
      "missing files: b.exe",
    ]);
  });

  it("refuses a subfolder and a link, even one pointing at a named file", () => {
    const folder = folderWith({ "a.xpi": A });
    mkdirSync(join(folder, "nested"));
    expect(artifactProblems(folder, pairsFor({ "a.xpi": A }))).toEqual(["nested is not a plain file"]);

    const linked = folderWith({ "a.xpi": A });
    symlinkSync(join(linked, "a.xpi"), join(linked, "b.exe"));
    expect(artifactProblems(linked, pairsFor({ "a.xpi": A, "b.exe": A }))).toEqual(["b.exe is not a plain file"]);
  });

  it("refuses malformed arguments", () => {
    const folder = folderWith({ "a.xpi": A });
    const digest = sha256Of(Buffer.from(A));
    expect(artifactProblems(folder, [])).toEqual(["expected <name> <sha256> pairs"]);
    expect(artifactProblems(folder, ["a.xpi"])).toEqual(["expected <name> <sha256> pairs"]);
    expect(artifactProblems(folder, ["a.xpi", digest.toUpperCase()])[0]).toMatch(/not 64 lowercase hex/);
    expect(artifactProblems(folder, ["a.xpi", digest.slice(1)])[0]).toMatch(/not 64 lowercase hex/);
    for (const name of ["sub/a.xpi", "sub\\a.xpi", ".", "..", ""]) {
      expect(artifactProblems(folder, [name, digest])[0]).toMatch(/is not a plain file name/);
    }
    expect(artifactProblems(folder, ["a.xpi", digest, "a.xpi", digest])).toEqual(["a.xpi is named twice"]);
    expect(artifactProblems(join(folder, "a.xpi"), ["a.xpi", digest])[0]).toMatch(/is not a folder/);
    expect(artifactProblems(join(folder, "absent"), ["a.xpi", digest])[0]).toMatch(/is not a folder/);
  });

  it("check-release-artifacts.mjs exits 0 on a match and 1 with each problem otherwise", () => {
    const files = { "a.xpi": A, "b.exe": B };
    const folder = folderWith(files);
    const pass = runScript("check-release-artifacts.mjs", [folder, ...pairsFor(files)]);
    expect(pass.status).toBe(0);
    expect(pass.stdout).toContain("2 files match");

    const fail = runScript("check-release-artifacts.mjs", [folder, ...pairsFor({ "a.xpi": A })]);
    expect(fail.status).toBe(1);
    expect(fail.stderr).toContain("check-release-artifacts: unexpected files: b.exe");

    expect(runScript("check-release-artifacts.mjs", [folder, "a.xpi"]).status).toBe(1);
  });
});

describe("readZip", () => {
  it("reads stored and deflated entries", () => {
    const bytes = zipOf([
      { name: "a.txt", data: "stored text" },
      { name: "dir/", data: "" },
      { name: "dir/b.txt", data: "deflated text ".repeat(20), method: 8 },
    ]);
    expect(readZip(bytes).map(({ name, data }) => [name, data.toString()])).toEqual([
      ["a.txt", "stored text"],
      ["dir/", ""],
      ["dir/b.txt", "deflated text ".repeat(20)],
    ]);
  });

  // Thunderbird's zip reader reads every central record up to the end record,
  // whatever count the end record states, and a later record wins for a name.
  // So only a layout every reader reads alike is accepted: the end record is
  // the file's last 22 bytes, on one disk, and its records fill the central
  // directory exactly.
  it("refuses a record hidden past the end record's count", () => {
    const hidden = zipOf(
      [
        { name: "a", data: "honest" },
        { name: "a", data: "hidden" },
      ],
      { count: 1 },
    );
    expect(() => readZip(hidden)).toThrow(/records do not fill the central directory/);
  });

  // Thunderbird's reader has two more ways into a file: it skips a CRX header
  // ("Cr24" at offset 0) and measures every offset after it, and on 140 ESR it
  // reads a central directory that starts at offset 4. Both can reach records
  // the end record never names. So every byte before the central directory
  // must be the entries themselves, from offset 0, in order, with no gap, each
  // local header agreeing with its record.
  it("refuses a CRX header before the entries", () => {
    const crx = Buffer.alloc(16);
    crx.write("Cr24", 0, "latin1");
    crx.writeUInt32LE(3, 4);
    crx.writeUInt32LE(4, 8);
    expect(() => readZip(zipOf([{ name: "a", data: "x" }], { before: crx }))).toThrow(/does not start with a local header/);
  });

  it("refuses a central record at offset 4", () => {
    const bytes = zipOf([{ name: "a", data: "x" }]);
    bytes.writeUInt32LE(0x02014b50, 4);
    expect(() => readZip(bytes)).toThrow(/central directory record at offset 4/);
  });

  it.each([
    ["any bytes before the first entry", () => zipOf([{ name: "a", data: "x" }], { before: "PK" }), /does not start with a local header/],
    [
      "a gap after an entry",
      () => zipOf([{ name: "a", data: "x", gap: "hidden" }, { name: "b", data: "y" }]),
      /a: the next entry does not follow it/,
    ],
    [
      "a gap before the central directory",
      () => zipOf([{ name: "a", data: "x", gap: "hidden" }]),
      /a: the next entry does not follow it/,
    ],
    [
      "entries out of the central directory's order",
      () => {
        const bytes = zipOf([{ name: "a", data: "x" }, { name: "b", data: "y" }]);
        const end = bytes.length - 22;
        const directory = bytes.readUInt32LE(end + 16);
        const second = directory + 46 + 1;
        const first = bytes.readUInt32LE(directory + 42);
        bytes.writeUInt32LE(bytes.readUInt32LE(second + 42), directory + 42);
        bytes.writeUInt32LE(first, second + 42);
        return bytes;
      },
      /a: the first entry is not at offset 0/,
    ],
    ["a local version other than its record's", () => zipOf([{ name: "a", data: "x", local: { version: 10 } }]), /a: local header differs from its record/],
    ["local flags other than its record's", () => zipOf([{ name: "a", data: "x", local: { flags: 8 } }]), /a: local header differs from its record/],
    ["a local method other than its record's", () => zipOf([{ name: "a", data: "x", local: { method: 8 } }]), /a: local header differs from its record/],
    ["a local CRC-32 other than its record's", () => zipOf([{ name: "a", data: "x", local: { crc: 1 } }]), /a: local header differs from its record/],
    [
      "a local compressed size other than its record's",
      () => zipOf([{ name: "a", data: "x", local: { compressedSize: 2 } }]),
      /a: local header differs from its record/,
    ],
    ["a local size other than its record's", () => zipOf([{ name: "a", data: "x", local: { size: 2 } }]), /a: local header differs from its record/],
    [
      "data running past the file",
      () =>
        changedZip([{ name: "a", data: "x" }], (bytes, end, directory) => {
          bytes.writeUInt32LE(0x7fffffff, directory + 20);
          bytes.writeUInt32LE(0x7fffffff, 18);
        }),
      /a: its data runs past/,
    ],
  ])("refuses %s", (_label, make, message) => {
    expect(() => readZip(make())).toThrow(message);
  });

  it.each([
    ["no end record", () => Buffer.from("not a zip at all, just text"), /^not a zip file/],
    ["fewer than 22 bytes", () => Buffer.from("PK"), /^not a zip file/],
    ["a comment after the end record", () => zipOf([{ name: "a", data: "x" }], { comment: "note" }), /^not a zip file/],
    ["bytes after the end record", () => zipOf([{ name: "a", data: "x" }], { after: "x" }), /^not a zip file/],
    [
      "a comment length with no comment",
      () => changedZip([{ name: "a", data: "x" }], (bytes, end) => bytes.writeUInt16LE(1, end + 20)),
      /end record has a comment/,
    ],
    [
      "another disk number",
      () => changedZip([{ name: "a", data: "x" }], (bytes, end) => bytes.writeUInt16LE(1, end + 4)),
      /spans disks/,
    ],
    [
      "another disk holding the central directory",
      () => changedZip([{ name: "a", data: "x" }], (bytes, end) => bytes.writeUInt16LE(1, end + 6)),
      /spans disks/,
    ],
    [
      "a disk count other than the total",
      () => changedZip([{ name: "a", data: "x" }], (bytes, end) => bytes.writeUInt16LE(2, end + 8)),
      /spans disks/,
    ],
    [
      "a zip64 central directory size",
      () => changedZip([{ name: "a", data: "x" }], (bytes, end) => bytes.writeUInt32LE(0xffffffff, end + 12)),
      /^zip64 is not read/,
    ],
    [
      "a zip64 central directory offset",
      () => changedZip([{ name: "a", data: "x" }], (bytes, end) => bytes.writeUInt32LE(0xffffffff, end + 16)),
      /^zip64 is not read/,
    ],
    [
      "a central directory running past its end record",
      () => changedZip([{ name: "a", data: "x" }], (bytes, end) => bytes.writeUInt32LE(bytes.readUInt32LE(end + 12) + 1, end + 12)),
      /central directory does not end at its end record/,
    ],
    [
      "a gap between the central directory and its end record",
      () => changedZip([{ name: "a", data: "x" }], (bytes, end) => bytes.writeUInt32LE(bytes.readUInt32LE(end + 12) - 1, end + 12)),
      /central directory does not end at its end record/,
    ],
    [
      "fewer records than the end record counts",
      () => zipOf([{ name: "a", data: "x" }], { count: 2 }),
      /central directory record 1 is damaged/,
    ],
    [
      "a damaged central record",
      () => changedZip([{ name: "a", data: "x" }], (bytes, end, directory) => bytes.writeUInt32LE(0, directory)),
      /central directory record 0 is damaged/,
    ],
    [
      "a zip64 compressed size in a record",
      () => changedZip([{ name: "a", data: "x" }], (bytes, end, directory) => bytes.writeUInt32LE(0xffffffff, directory + 20)),
      /^a: zip64 is not read/,
    ],
    [
      "a zip64 size in a record",
      () => changedZip([{ name: "a", data: "x" }], (bytes, end, directory) => bytes.writeUInt32LE(0xffffffff, directory + 24)),
      /^a: zip64 is not read/,
    ],
    [
      "a zip64 local header offset in a record",
      () => changedZip([{ name: "a", data: "x" }], (bytes, end, directory) => bytes.writeUInt32LE(0xffffffff, directory + 42)),
      /^a: zip64 is not read/,
    ],
    ["encryption", () => zipOf([{ name: "a", data: "x", flags: 1 }]), /is encrypted/],
    ["another compression", () => zipOf([{ name: "a", data: "x", method: 12 }]), /compression method 12/],
    ["a wrong CRC-32", () => zipOf([{ name: "a", data: "x", crc: 1 }]), /CRC-32 does not match/],
    ["a wrong size", () => zipOf([{ name: "a", data: "x", size: 2 }]), /1 bytes, but its record says 2/],
    ["a local header naming another file", () => zipOf([{ name: "a", data: "x", localName: "b" }]), /local header names b/],
    [
      "a damaged local header",
      () => {
        const bytes = zipOf([{ name: "a", data: "x" }, { name: "b", data: "y" }]);
        bytes.writeUInt32LE(0, 30 + 1 + 1);
        return bytes;
      },
      /b: local header is damaged/,
    ],
    [
      "data that inflates past its record's size",
      () => zipOf([{ name: "a", data: "x".repeat(1000), method: 8, size: 10 }]),
      /a: inflates past its record's size/,
    ],
    [
      "data that does not inflate",
      () => changedZip([{ name: "a", data: "x", method: 8 }], (bytes) => bytes.writeUInt8(0xff, 30 + 1)),
      /invalid block type/,
    ],
    [
      "a zip64 marker",
      () => {
        const bytes = zipOf([{ name: "a", data: "x" }]);
        bytes.writeUInt16LE(0xffff, bytes.length - 12);
        return bytes;
      },
      /zip64/,
    ],
  ])("refuses %s", (_label, make, message) => {
    expect(() => readZip(make())).toThrow(message);
  });
});

describe("xpiSourceProblems", () => {
  // A small add-on: shipped files (one executable, one binary), plus files
  // web-ext leaves out (a repository document, the test folder, a dotfile).
  const BINARY = Buffer.from([0, 1, 2, 255, 254, 10, 13]);
  const SOURCE = {
    "manifest.json": manifest("1.0.0"),
    LICENSE: "license text",
    "agent/main.js": "export const main = 1;\n",
    "icons/icon.bin": BINARY,
    "tools/run.sh": "#!/bin/sh\n",
    "README.md": "repository notes",
    "test/main.test.js": "test",
    ".gitignore": "node_modules\n",
  };
  const SHIPPED = ["LICENSE", "agent/main.js", "icons/icon.bin", "manifest.json", "tools/run.sh"];

  function sourceRepo() {
    const repo = repoWith(SOURCE);
    chmodSync(join(repo, "tools/run.sh"), 0o755);
    git(repo, "add", "--all");
    git(repo, "commit", "--quiet", "-m", "executable");
    return repo;
  }

  const shippedEntries = () => SHIPPED.map((name) => ({ name, data: SOURCE[name], method: 8 }));

  it("lists the files web-ext ships from the commit", () => {
    const tree = shippedTree("HEAD", undefined, sourceRepo());
    expect([...tree.keys()].sort()).toEqual(SHIPPED);
    expect(tree.get("tools/run.sh").mode).toBe("100755");
  });

  it("accepts an XPI holding exactly the shipped files, stored or deflated, with folder entries", () => {
    const entries = shippedEntries();
    entries[0].method = 0;
    entries.push({ name: "agent/", data: "" });
    expect(xpiSourceProblems(zipOf(entries), "HEAD", undefined, sourceRepo())).toEqual([]);
  });

  it("refuses a folder entry that holds no shipped file", () => {
    const entries = [...shippedEntries(), { name: "agent/", data: "" }, { name: "hidden/", data: "" }, { name: "test/", data: "" }];
    expect(xpiSourceProblems(zipOf(entries), "HEAD", undefined, sourceRepo())).toEqual([
      "not a folder of HEAD's shipped files: hidden/",
      "not a folder of HEAD's shipped files: test/",
    ]);
  });

  it("refuses a changed byte", () => {
    const entries = shippedEntries();
    const changed = Buffer.from(BINARY);
    changed[3] = 0;
    entries[2].data = changed;
    expect(xpiSourceProblems(zipOf(entries), "HEAD", undefined, sourceRepo())).toEqual([
      "differs from HEAD: icons/icon.bin",
    ]);
  });

  it("refuses an extra entry and an entry web-ext leaves out", () => {
    const entries = [...shippedEntries(), { name: "agent/extra.js", data: "x" }, { name: "README.md", data: "repository notes" }];
    expect(xpiSourceProblems(zipOf(entries), "HEAD", undefined, sourceRepo())).toEqual([
      "not a file of HEAD: README.md",
      "not a file of HEAD: agent/extra.js",
    ]);
  });

  it("refuses an entry named twice, even with the same bytes", () => {
    const entries = [...shippedEntries(), { name: "agent/main.js", data: SOURCE["agent/main.js"] }];
    expect(xpiSourceProblems(zipOf(entries), "HEAD", undefined, sourceRepo())).toEqual([
      "entry named twice: agent/main.js",
    ]);
  });

  it("refuses an XPI that lacks a tracked file", () => {
    const entries = shippedEntries().filter(({ name }) => name !== "LICENSE");
    expect(xpiSourceProblems(zipOf(entries), "HEAD", undefined, sourceRepo())).toEqual([
      "missing from the XPI: LICENSE",
    ]);
  });

  it("refuses a shipped link", () => {
    const repo = sourceRepo();
    symlinkSync("main.js", join(repo, "agent/alias.js"));
    git(repo, "add", "--all");
    git(repo, "commit", "--quiet", "-m", "link");
    const entries = [...shippedEntries(), { name: "agent/alias.js", data: SOURCE["agent/main.js"] }];
    expect(xpiSourceProblems(zipOf(entries), "HEAD", undefined, repo)).toEqual([
      "agent/alias.js is not a regular file in HEAD",
    ]);
  });

  it("compares with the named commit, not the working tree", () => {
    const repo = sourceRepo();
    write(repo, "agent/main.js", "changed in the working tree\n");
    const entries = shippedEntries();
    entries[1].data = "changed in the working tree\n";
    expect(xpiSourceProblems(zipOf(entries), "HEAD", undefined, repo)).toEqual(["differs from HEAD: agent/main.js"]);
  });

  it("refuses an XPI hiding a second copy of a shipped file past the end record's count", () => {
    const entries = [...shippedEntries(), { name: "agent/main.js", data: "export const main = 2;\n" }];
    expect(xpiSourceProblems(zipOf(entries, { count: SHIPPED.length }), "HEAD", undefined, sourceRepo())).toEqual([
      "the XPI cannot be read: the records do not fill the central directory its end record names",
    ]);
  });

  it("refuses an XPI it cannot read", () => {
    expect(xpiSourceProblems(Buffer.from("not a zip"), "HEAD", undefined, sourceRepo())[0]).toMatch(
      /^the XPI cannot be read: not a zip file/,
    );
  });

  it("throws on a commit it cannot list", () => {
    expect(() => shippedTree("no-such-commit", undefined, sourceRepo())).toThrow(/cannot list the files/);
  });

  it("check-xpi-source.mjs exits 0 on a matching XPI and 1 with each problem otherwise", () => {
    const repo = sourceRepo();
    const folder = tempDir();
    const good = join(folder, "good.xpi");
    const bad = join(folder, "bad.xpi");
    writeFileSync(good, zipOf(shippedEntries()));
    writeFileSync(bad, zipOf([...shippedEntries(), { name: "agent/extra.js", data: "x" }]));

    const pass = runScript("check-xpi-source.mjs", [good, "HEAD"], repo);
    expect(pass.status).toBe(0);
    expect(pass.stdout).toContain("holds exactly the shipped files of HEAD");

    const fail = runScript("check-xpi-source.mjs", [bad, "HEAD"], repo);
    expect(fail.status).toBe(1);
    expect(fail.stderr).toContain("check-xpi-source: not a file of HEAD: agent/extra.js");

    expect(runScript("check-xpi-source.mjs", [good], repo).status).toBe(1);
  });
});
