# What the XPI contains: web-ext-config.mjs, and how release builds read it

The add-on package is built with `web-ext build` from a `git archive` export of the release ref, so
the XPI is every tracked file minus what web-ext leaves out. Two sources decide what is left out:

- web-ext's own defaults: dotfiles and dot-folders, `node_modules`, `*.xpi`, `*.zip`.
- `ignoreFiles` in `web-ext-config.mjs`: repository documents (README, CLAUDE, AGENTS, DECISIONS,
  PROJECT_*, TESTS, SECURITY, CONTRIBUTING, CODE_OF_CONDUCT), `Companion/`, `design/`, `test/`,
  `scripts/`, `package*.json`, `vitest.config.js`, the config itself, developer notes inside runtime
  folders (`**/ARCHITECTURE.md`, `**/README*.md`, `**/README.txt`), and local build output.

**web-ext reads a config file only from its working directory (or the home directory), or when given
`--config`.** It never looks in `--source-dir`. A release build runs from elsewhere with
`--source-dir <export>`, so it must pass `--config <export>/web-ext-config.mjs`. A `.web-extignore` file
is not a web-ext feature at all: the one this repo had until 2026-11-06 was never read, and every
release up to 1.11.0 shipped `test/`, `Companion/` and the internal docs (1056 entries, 5.9 MB, against
623 entries, 4.5 MB with the config).

web-ext matches every path, folders included, with multimatch (minimatch, default options) after
resolving the pattern against the source directory. Matching is **case-sensitive**, and `*` or `**` never
match a name that starts with a dot unless the pattern's segment does. A matched folder is skipped with everything in it, so a plain top-level name such as
`test` leaves out the whole folder, while `chat/test` would not be matched by it. The config file may
export only option names web-ext knows: it merges named exports into the config and rejects unknown ones.

**Checks:**
- `test/xpiContents.test.js` applies the same rules to `git ls-files` and pins the shipped top-level
  entries to an explicit list (runtime folders, `manifest.json`, `LICENSE`, `THIRD_PARTY_LICENSES.md`,
  `TRADEMARKS.md`). A new top-level entry fails it until it is added to that list or to `ignoreFiles`.
  It also checks that every file inside a runtime folder ships except developer notes (an explicit
  name pattern in the test, independent of the config), so an ignore line that drops a runtime file
  such as pdf.js's worker fails it; that every file the manifest names ships; and that the config
  module exports only `default` with only `ignoreFiles`.
- `scripts/xpi-contents.mjs` holds the rules: web-ext's defaults, the required notices, and
  `globToRegExp`, a small case-sensitive reader of the `*`/`**` syntax the lists use. It throws on any
  other glob syntax rather than misreading it. **Do not use `node:path` `matchesGlob` here:** on macOS it
  matches case-insensitively (even `path.posix`), so `**/*.log` would match `build.LOG`, which web-ext
  keeps. The test pins the reader to web-ext 9.1.0's own verdicts for case, dot names, folders, and names that only start with a pattern
  (`testing/` is not `test`, `x.log.gz` is not `*.log`).
- `scripts/check-xpi-contents.mjs <xpi>` lists a built XPI (`unzip -Z1`) and fails (exit 1) on any file the
  rules leave out, a missing manifest or license notice, or an unreadable XPI; exit 2 without a path.
  Release builds run it after `web-ext build`. It is a CLI only and runs unconditionally: an "am I the
  main module" guard comparing `process.argv[1]` with `import.meta.url` silently skipped the check
  (exit 0) when run through a symlinked path such as macOS's `/tmp`, because node resolves the module
  URL through symlinks and `path.resolve` does not.

**The public release build (ADR-034, 2026-12-04).** `.github/workflows/build-unsigned.yml` builds the XPI
from a checkout of the tag, not an export: `npm ci --ignore-scripts`, then
`npx --no-install web-ext build --source-dir . --config web-ext-config.mjs`, with `web-ext` an exact
devDependency (10.8.0 at the time; its default ignores were checked equal to `WEB_EXT_DEFAULT_IGNORES`).
`node_modules` is left out by web-ext's defaults. Its attest job, which installs no package, then runs
`scripts/check-xpi-source.mjs <xpi> HEAD`: the XPI's file entries must be exactly the commit's tracked files
that `isIgnored` keeps (`git ls-tree`, so a file a build step wrote or changed is refused), each byte-equal
to its blob, no name twice, no shipped link. It reads the zip itself (`readZip` in
`scripts/release-checks.mjs`: stored and deflate only, CRC-32 and size checked; zip64 and encryption
refused), since the job has only Node built-ins and git. It accepts only the layout web-ext writes, since
Gecko's `nsZipArchive` has three ways in: the end record (it reads every central record up to the end record
whatever count the end record states, and the last record for a name wins), a CRX header (`Cr24` at offset 0,
offsets measured after it) and a central directory at offset 4 (still in esr140). So the end record must be the
file's last 22 bytes (no comment), on one disk, with the records filling the central directory exactly; the file
starts with a local header and has no central record at offset 4; the entries cover every byte from offset 0 to the
central directory in central order, each local header equal to its record; inflation stops at the record's size;
a folder entry must be a folder of a shipped file. Proved on a real web-ext 10.8.0 build (633 entries pass) and refused with one added and one
changed file; `test/webExtBuild.test.js` now runs that build in the suite. `installer/` (the launcher sources) is in
`ignoreFiles`. The release checks follow the same no-guard rule: the logic is in `release-checks.mjs`, which
tests import, and each `check-*.mjs` CLI runs unconditionally and is imported by nothing.
