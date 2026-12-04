/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The checks the release build workflow (.github/workflows/build-unsigned.yml)
// runs: the release tag, the files its attest job receives, and the XPI against
// the tag's own files. The check-*.mjs scripts run them; the tests import this
// file. Node built-ins and git only: the attest job installs no package, so a
// package that ran in a build job cannot change these checks.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { crc32, inflateRawSync } from "node:zlib";
import webExtConfig from "../web-ext-config.mjs";
import { WEB_EXT_DEFAULT_IGNORES, isIgnored } from "./xpi-contents.mjs";

const TAG_PATTERN = /^v(\d+\.\d+\.\d+)$/;
const SHA256 = /^[0-9a-f]{64}$/;

function git(args, cwd, { binary = false } = {}) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: binary ? "buffer" : "utf8",
    maxBuffer: 1 << 30,
  });
  return { code: result.status, out: result.stdout ?? (binary ? Buffer.alloc(0) : "") };
}

/**
 * The reason `tag` must not be built from `mainRef`, or null when it may be: the
 * tag must be vX.Y.Z, its commit on `mainRef`, and manifest.json's version at
 * that commit X.Y.Z (read from the commit, not the working tree). `cwd` is the
 * repository.
 */
export function tagProblem(tag, mainRef, cwd = process.cwd()) {
  const match = TAG_PATTERN.exec(tag ?? "");
  if (!match) return `'${tag}' is not a release tag (vX.Y.Z)`;
  const version = match[1];

  const commit = git(["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`], cwd);
  if (commit.code !== 0) return `tag ${tag} does not exist`;
  const sha = commit.out.trim();
  if (git(["merge-base", "--is-ancestor", sha, mainRef], cwd).code !== 0) {
    return `the commit of ${tag} is not on ${mainRef}`;
  }

  const manifest = git(["show", `${sha}:manifest.json`], cwd);
  if (manifest.code !== 0) return "manifest.json is missing at the tagged commit";
  let parsed;
  try {
    parsed = JSON.parse(manifest.out);
  } catch {
    return "manifest.json at the tagged commit is not valid JSON";
  }
  if (parsed?.version !== version) return `manifest.json's version is ${parsed?.version}, not ${version}`;
  return null;
}

export function sha256Of(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * The problems with `folder` as the attest job received it: it must hold exactly
 * the named files (nothing else, nothing in a subfolder, no link), each with the
 * SHA-256 its build job reported (64 lowercase hex characters). A build step can
 * reach the run's artifact token, so it could replace or add an artifact; the
 * hashes come from each build job's own output, so one job cannot change
 * another's file unseen.
 */
export function artifactProblems(folder, pairs) {
  if (pairs.length === 0 || pairs.length % 2 !== 0) return ["expected <name> <sha256> pairs"];
  let isFolder = false;
  try {
    isFolder = statSync(folder).isDirectory();
  } catch {
    // reported below
  }
  if (!isFolder) return [`${folder} is not a folder`];

  const expected = new Map();
  for (let i = 0; i < pairs.length; i += 2) {
    const [name, digest] = [pairs[i], pairs[i + 1]];
    if (!name || name.includes("/") || name.includes("\\") || name === "." || name === "..") {
      return [`'${name}' is not a plain file name`];
    }
    if (!SHA256.test(digest ?? "")) return [`the reported SHA-256 of ${name} is not 64 lowercase hex characters`];
    if (expected.has(name)) return [`${name} is named twice`];
    expected.set(name, digest);
  }

  const problems = [];
  const found = new Set();
  for (const name of readdirSync(folder)) {
    const entry = lstatSync(join(folder, name));
    if (entry.isSymbolicLink() || !entry.isFile()) problems.push(`${name} is not a plain file`);
    else found.add(name);
  }
  if (problems.length > 0) return problems;
  const extra = [...found].filter((name) => !expected.has(name)).sort();
  const missing = [...expected.keys()].filter((name) => !found.has(name)).sort();
  if (extra.length > 0) problems.push(`unexpected files: ${extra.join(", ")}`);
  if (missing.length > 0) problems.push(`missing files: ${missing.join(", ")}`);
  if (problems.length > 0) return problems;
  for (const [name, digest] of [...expected].sort(([a], [b]) => a.localeCompare(b))) {
    const actual = sha256Of(readFileSync(join(folder, name)));
    if (actual !== digest) problems.push(`${name} has SHA-256 ${actual}, but its build job reported ${digest}`);
  }
  return problems;
}

/**
 * Every entry of the zip file `bytes`, from its central directory: `{ name,
 * data }` with the data inflated and its CRC-32 and size checked. Throws on
 * anything it does not read exactly: zip64, encryption, a compression other than
 * stored or deflate, a size or CRC-32 that does not match its record, a local
 * header that names another file, or a damaged record.
 *
 * Only a layout every zip reader reads alike is accepted. Thunderbird's reader
 * reads every central record up to the end record, whatever count the end
 * record states, and a later record wins for a name; so a record hidden past
 * the stated count would be served but not compared. The end record must be
 * the file's last 22 bytes (no comment, nothing after it), on one disk, and its
 * records must fill the central directory exactly, up to the end record.
 */
export function readZip(bytes) {
  const end = bytes.length - 22;
  if (end < 0 || bytes.readUInt32LE(end) !== 0x06054b50) {
    throw new Error("not a zip file: its last 22 bytes are not an end of central directory record");
  }
  if (bytes.readUInt16LE(end + 20) !== 0) throw new Error("the end record has a comment");
  const count = bytes.readUInt16LE(end + 10);
  const dirSize = bytes.readUInt32LE(end + 12);
  const dirOffset = bytes.readUInt32LE(end + 16);
  if (count === 0xffff || dirSize === 0xffffffff || dirOffset === 0xffffffff) throw new Error("zip64 is not read");
  if (bytes.readUInt16LE(end + 4) !== 0 || bytes.readUInt16LE(end + 6) !== 0 || bytes.readUInt16LE(end + 8) !== count) {
    throw new Error("the zip file spans disks");
  }
  if (dirOffset + dirSize !== end) throw new Error("the central directory does not end at its end record");

  const entries = [];
  let at = dirOffset;
  for (let n = 0; n < count; n++) {
    if (bytes.readUInt32LE(at) !== 0x02014b50) throw new Error(`central directory record ${n} is damaged`);
    const flags = bytes.readUInt16LE(at + 8);
    const method = bytes.readUInt16LE(at + 10);
    const crc = bytes.readUInt32LE(at + 16);
    const compressedSize = bytes.readUInt32LE(at + 20);
    const size = bytes.readUInt32LE(at + 24);
    const nameLength = bytes.readUInt16LE(at + 28);
    const extraLength = bytes.readUInt16LE(at + 30);
    const commentLength = bytes.readUInt16LE(at + 32);
    const localOffset = bytes.readUInt32LE(at + 42);
    const name = bytes.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    at += 46 + nameLength + extraLength + commentLength;

    if (flags & 0x1) throw new Error(`${name} is encrypted`);
    if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error(`${name}: zip64 is not read`);
    }
    if (bytes.readUInt32LE(localOffset) !== 0x04034b50) throw new Error(`${name}: local header is damaged`);
    const localName = bytes.subarray(
      localOffset + 30,
      localOffset + 30 + bytes.readUInt16LE(localOffset + 26),
    ).toString("utf8");
    if (localName !== name) throw new Error(`${name}: local header names ${localName}`);
    const dataStart = localOffset + 30 + bytes.readUInt16LE(localOffset + 26) + bytes.readUInt16LE(localOffset + 28);
    const raw = bytes.subarray(dataStart, dataStart + compressedSize);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = inflateRawSync(raw);
    else throw new Error(`${name}: compression method ${method} is not read`);
    if (data.length !== size) throw new Error(`${name}: ${data.length} bytes, but its record says ${size}`);
    if (crc32(data) !== crc) throw new Error(`${name}: CRC-32 does not match its record`);
    entries.push({ name, data });
  }
  if (at !== end) throw new Error("the records do not fill the central directory its end record names");
  return entries;
}

/**
 * The files web-ext puts in the XPI from `commit`: every tracked file its
 * default ignores and `ignoreFiles` keep, as `Map<path, { mode, sha }>`.
 */
export function shippedTree(commit, ignoreFiles = webExtConfig.ignoreFiles, cwd = process.cwd()) {
  const tree = git(["ls-tree", "-r", "-z", "--full-tree", commit], cwd);
  if (tree.code !== 0) throw new Error(`cannot list the files of ${commit}`);
  const patterns = [...WEB_EXT_DEFAULT_IGNORES, ...ignoreFiles];
  const files = new Map();
  for (const record of tree.out.split("\0").filter(Boolean)) {
    const tab = record.indexOf("\t");
    const [mode, , sha] = record.slice(0, tab).split(" ");
    const path = record.slice(tab + 1);
    if (!isIgnored(path, patterns)) files.set(path, { mode, sha });
  }
  return files;
}

/**
 * The problems with the XPI `bytes` against `commit`: its file entries must be
 * exactly the files web-ext ships from that commit (shippedTree), each
 * byte-equal to its blob, with no entry name twice. Folder entries are ignored.
 * A shipped link or submodule is refused, since web-ext would not ship its blob.
 */
export function xpiSourceProblems(bytes, commit, ignoreFiles = webExtConfig.ignoreFiles, cwd = process.cwd()) {
  let entries;
  try {
    entries = readZip(bytes);
  } catch (error) {
    return [`the XPI cannot be read: ${error.message}`];
  }
  const expected = shippedTree(commit, ignoreFiles, cwd);
  const problems = [];
  const seen = new Map();
  for (const { name, data } of entries) {
    if (name.endsWith("/")) continue;
    if (seen.has(name)) {
      problems.push(`entry named twice: ${name}`);
      continue;
    }
    seen.set(name, data);
  }
  for (const [path, { mode }] of expected) {
    if (mode !== "100644" && mode !== "100755") problems.push(`${path} is not a regular file in ${commit}`);
  }
  for (const name of [...seen.keys()].sort()) {
    if (!expected.has(name)) problems.push(`not a file of ${commit}: ${name}`);
  }
  for (const [path, { sha, mode }] of [...expected].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (!seen.has(path)) {
      problems.push(`missing from the XPI: ${path}`);
      continue;
    }
    if (mode !== "100644" && mode !== "100755") continue;
    const blob = git(["cat-file", "blob", sha], cwd, { binary: true });
    if (blob.code !== 0) {
      problems.push(`cannot read ${path} at ${commit}`);
      continue;
    }
    if (!blob.out.equals(seen.get(path))) problems.push(`differs from ${commit}: ${path}`);
  }
  return problems;
}
