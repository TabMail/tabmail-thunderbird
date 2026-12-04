# ADR-034: Releases Are Built Unsigned and Attested in This Repository

**Status:** Accepted (2026-12-04).

## Context

No public record tied a shipped TabMail file to a commit. The XPI and the macOS launchers were built on a release
maintainer's Mac, the Windows launcher by a private workflow that could build any ref, and the launchers' sources
lived outside this repository (two of them as text inside a build script). The private signing and packaging step
needs an input it can check before it signs anything, and anyone installing TabMail should be able to check what
they got against this repository.

## Decision

- **A release tag builds the release.** `.github/workflows/build-unsigned.yml` runs only when a tag is pushed.
  `scripts/check-release-tag.mjs` refuses, before any build, a tag that is not `vX.Y.Z`, whose commit is not on
  `main`, or whose version is not `manifest.json`'s at that commit. A release never moves a tag; a failed build or a
  later rejection is fixed by a new version.
- **The launchers' sources live here.** `installer/windows/` holds the Windows launcher (`TabMail.cpp`, its `.rc`,
  `.manifest` and icon, `LauncherArgs.h`, which builds Thunderbird's command line, and `InstallerSignature.h`, which
  accepts a downloaded installer only with a verified signature from the expected signer); `installer/macos/` holds the C launcher stub and the Swift add-on helper. One stub source
  serves both macOS apps: the script it runs (`launcher.sh` or `uninstall.sh`) is a compile-time define, and the
  source refuses to compile without it. Built from these files with the define `launcher.sh`, the stub's code and
  strings equal what the old build script generated. `web-ext-config.mjs` leaves `installer/` out of the XPI.
- **The build jobs hold nothing.** Three jobs, each with a read-only token and no secret, environment or Actions
  cache, on an exact runner label:
  - **XPI** (Linux): `npm ci --ignore-scripts`, then the lockfile's `web-ext` (an exact devDependency) builds with
    `web-ext-config.mjs`, then `scripts/check-xpi-contents.mjs` checks the result.
  - **macOS:** an exact Xcode build, checked. The two stubs (`clang`) and the helper (`swiftc`, one slice per
    architecture, joined with `lipo`) are universal, each holding exactly arm64 and x86_64. Every file states its
    lowest macOS: 10.15 for x86_64 and 11 for arm64, which is Thunderbird's own floor on Mac. Without a stated
    target, `clang` takes the build machine's own macOS version.
  - **Windows:** `rc` and `cl` with the flags the private build used, on `windows-2022`, kept for its older MSVC
    (the version is checked). It first builds and runs `test_launcher_args.cpp`, which reads each command line the
    launcher gives Thunderbird back with `CommandLineToArgvW`.
  Each hands on its files and reports their SHA-256 as job outputs.
- **A separate job attests and publishes, and builds and installs nothing.** It receives the files by exact name.
  `scripts/check-release-artifacts.mjs` refuses any extra, missing, nested, linked or changed file: a build step can
  reach the run's artifact token, so the hashes come from each build job's own output. Then
  `scripts/check-xpi-source.mjs` compares the XPI with the tag: its file entries must be exactly the tracked files
  web-ext ships from that commit (web-ext's default ignores plus `ignoreFiles`, read as
  `scripts/xpi-contents.mjs` reads them), each byte-equal to the commit's blob, with no entry named twice. The XPI
  is the one file published as built, neither signed nor rebuilt later, and web-ext's npm packages run in the build
  job, so this check runs where those packages never ran: on a fresh checkout, with Node built-ins and git only
  (`scripts/release-checks.mjs` reads the zip itself). The job then attests the files and creates the tag's
  Release as a pre-release holding `tabmail-<ver>.xpi`, the `-unsigned` launchers and the attestation bundle.
- **The workflow's text is tested.** `test/buildUnsignedWorkflow.test.js` pins the tag-only trigger, no secrets,
  environment or cache (setup-node's cache is turned off), the expression allow-list, no expression inside a `run:`
  script (values reach scripts only through `env:`), each job's permissions, the exact labels and toolchains, the
  stated macOS target, the lockfile's `web-ext` as the only npm use, the order of the attest job's steps, the
  release file names and full-SHA action pins. `test/releaseChecks.test.js` covers the three checks, each refusal
  beside its passing case, and `test/webExtBuild.test.js` builds this commit with the pinned `web-ext` and checks the
  result with `check-xpi-source`'s own comparison.
- **The XPI's zip layout is read strictly.** Thunderbird's zip reader has three ways into a file: the end record (it
  then reads every central record up to the end record, whatever count the end record states, and a later record wins
  for a name), a CRX header (`Cr24` at offset 0, every offset measured after it), and a central directory starting at
  offset 4. `readZip` therefore accepts only the layout web-ext writes: the end record as the last 22 bytes, one disk,
  records filling the central directory exactly; a local header at offset 0 and no central record at offset 4; the
  entries, in central-directory order, covering every byte from offset 0 to the central directory, each local header
  equal to its record (version, flags, method, CRC-32, sizes); inflation capped at the record's size; a folder entry
  only as a folder of a shipped file. No byte is outside what the comparison reads, so a file hidden from it cannot be
  served.
- **Packaging and signing stay private.** The shell scripts the installers run (the macOS app scripts, one of which
  removes files with administrator rights, and the package's install scripts) and the Windows installer's script stay in
  a private repository, unattested, as the native helper's packaging does. That surface is larger here than for
  the native helper. The signed apps, installers and update feed are made from this run's files by a separate run
  that verifies the attestation first. The CDN keeps the names clients read today.

## Consequences

- Every release names the commit and workflow it was built from, and anyone can check the XPI and the launchers
  against it with `gh attestation verify`, and the XPI against the tag's files.
- The exact Node, Xcode and MSVC versions are checked, not installed: when a runner image drops one, the run stops
  and the pin is moved in a reviewed change.
- The Release stays a pre-release until the signed files are attached.
- The scripts inside the installers are not part of the attestation; their review stays with the private
  repository.

## Related

ADR-NF-027 in tabmail-native-fts (the same shape for the native helper).
