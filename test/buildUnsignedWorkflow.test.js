/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// buildUnsignedWorkflow.test.js — the release build workflow
// (.github/workflows/build-unsigned.yml) runs in this public repository.
//
// It may only start from a tag push, may never see a secret, an environment or
// a cache, uses only actions pinned to a full commit SHA, builds with an exact
// toolchain on exact runner labels, and keeps the jobs that build apart from the
// one that attests and publishes. That job installs no package, checks it got
// exactly the files the build jobs reported, and compares the XPI with the tag's
// own files before it attests anything. The file is read as text, as the
// workflow's own rules are about its text.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TEXT = readFileSync(join(ROOT, ".github/workflows/build-unsigned.yml"), "utf8");

const BUILD_JOBS = ["build-xpi", "build-macos", "build-windows"];
const RUNNER_LABELS = {
  "check-tag": "ubuntu-24.04",
  "build-xpi": "ubuntu-24.04",
  "build-macos": "macos-15",
  "build-windows": "windows-2022",
  attest: "ubuntu-24.04",
};
const ALLOWED_EXPRESSIONS = [
  "env.NODE_VERSION",
  "github.ref",
  "github.ref_name",
  "github.token",
  "needs.build-macos.outputs.helper-sha256",
  "needs.build-macos.outputs.launcher-sha256",
  "needs.build-macos.outputs.uninstaller-sha256",
  "needs.build-windows.outputs.sha256",
  "needs.build-xpi.outputs.sha256",
  "runner.temp",
  "steps.attest.outputs.bundle-path",
  "steps.hash.outputs.helper-sha256",
  "steps.hash.outputs.launcher-sha256",
  "steps.hash.outputs.sha256",
  "steps.hash.outputs.uninstaller-sha256",
];
// The only keys whose value may hold an expression: env names, `with:` inputs,
// job outputs and the concurrency group. A run script never may, in any YAML
// form (`run: |`, `- run:`, `|+`, `|2`, a header comment, a multi-line plain or
// quoted value), so the rule is checked line by line on the raw text, comment
// lines included: a `#` line inside a script is script text, and GitHub
// evaluates any expression in it.
const EXPRESSION_KEYS = [
  "TAG",
  "GH_TOKEN",
  "BUNDLE",
  "XPI_SHA256",
  "LAUNCHER_SHA256",
  "UNINSTALLER_SHA256",
  "HELPER_SHA256",
  "WINDOWS_SHA256",
  "sha256",
  "launcher-sha256",
  "uninstaller-sha256",
  "helper-sha256",
  "node-version",
  "path",
  "subject-path",
  "group",
];
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const EXPRESSION_LINE = new RegExp(`^\\s*(- )?(${EXPRESSION_KEYS.map(escape).join("|")}): \\S.*$`);
// The one line the no-cache rule allows: it turns setup-node's cache off.
const CACHE_OFF = "          package-manager-cache: false";

/** The lines, trailing spaces removed, without the comment lines. */
const LINES = TEXT.split("\n")
  .filter((line) => !line.trim().startsWith("#"))
  .map((line) => line.trimEnd());
const BODY = LINES.join("\n");

/** Every raw line holding an expression that is not the value of an allowed key. */
function misplacedExpressions(text) {
  return text.split("\n").filter((line) => line.includes("${{") && !EXPRESSION_LINE.test(line));
}

/** Each job's lines, keyed by its name. */
function jobsOf(lines) {
  const result = {};
  let name = null;
  for (const line of lines.slice(lines.indexOf("jobs:") + 1)) {
    const match = /^ {2}([A-Za-z0-9_-]+):$/.exec(line);
    if (match) {
      name = match[1];
      result[name] = [];
    } else if (name !== null) {
      result[name].push(line);
    }
  }
  return result;
}
const JOBS = jobsOf(LINES);

/** Each step's lines, in order. */
function stepsOf(jobLines) {
  const result = [];
  for (const line of jobLines) {
    if (line.startsWith("      - ")) result.push([line]);
    else if (result.length > 0 && (line.startsWith("        ") || !line.trim())) result.at(-1).push(line);
  }
  return result;
}

function blockPermissions(jobLines) {
  const granted = [];
  for (const line of jobLines.slice(jobLines.indexOf("    permissions:") + 1)) {
    if (!line.startsWith("      ")) break;
    granted.push(line.trim());
  }
  return granted;
}

const jobText = (name) => JOBS[name].join("\n");

const NODE_CHECK = [
  '          [ "$(node --version)" = "v$NODE_VERSION" ] || {',
  '            echo "::error::Node $NODE_VERSION is required"',
  "            exit 1",
  "          }",
].join("\n");

describe("build-unsigned.yml", () => {
  it("starts only from a tag push", () => {
    const trigger = [];
    for (const line of LINES.slice(LINES.indexOf("on:") + 1)) {
      if (line && !line.startsWith(" ")) break;
      if (line.trim()) trigger.push(line.trim());
    }
    expect(trigger).toEqual(["push:", "tags:", '- "v*"']);
  });

  it("names no secret, environment or cache", () => {
    const lowered = BODY.toLowerCase();
    expect(lowered).not.toContain("secrets");
    expect(lowered).not.toContain("inherit");
    expect(lowered).not.toContain("environment:");
    expect(LINES.filter((line) => line.toLowerCase().includes("cache") && line !== CACHE_OFF)).toEqual([]);
    // Every setup-node step turns its cache off.
    expect(BODY.split("uses: actions/setup-node@").length - 1).toBe(3);
    expect(LINES.filter((line) => line === CACHE_OFF)).toHaveLength(3);
  });

  it("grants nothing by default", () => {
    expect(LINES).toContain("permissions: {}");
  });

  it("uses only the few expressions it needs", () => {
    // The raw text, comment lines included: an expression in a comment line inside a script is evaluated.
    const found = new Set([...TEXT.matchAll(/\$\{\{(.*?)\}\}/gs)].map((match) => match[1].trim()));
    expect([...found].sort()).toEqual(ALLOWED_EXPRESSIONS);
  });

  it("holds no expression inside a run script", () => {
    expect(misplacedExpressions(TEXT)).toEqual([]);
    expect(TEXT.split("\n").filter((line) => line.includes("${{"))).toHaveLength(26);
  });

  it.each([
    ["a block with a header comment", "        run: | # build\n          # ${{ toJSON(secrets) }}\n"],
    ["a `- run:` step", "      - run: echo ${{ needs.build-xpi.outputs.sha256 }}\n"],
    ["a kept-newline block", "        run: |+\n          echo ${{ github.ref_name }}\n"],
    ["an indented block", "        run: |2\n            echo ${{ github.ref_name }}\n"],
    ["a multi-line plain value", "        run: echo one\n          ${{ github.ref_name }}\n"],
    ["a multi-line quoted value", '        run: "echo one\n          ${{ github.ref_name }}"\n'],
    ["an allowed name in the middle of a line", "          echo TAG: ${{ github.ref_name }}\n"],
  ])("finds an expression in %s", (_name, fixture) => {
    expect(misplacedExpressions(fixture)).toHaveLength(1);
  });

  it.each([
    "          TAG: ${{ github.ref_name }}",
    "      - path: ${{ runner.temp }}/in",
    "  group: build-unsigned-${{ github.ref }}",
  ])("allows the expression in %j", (line) => {
    expect(misplacedExpressions(line)).toEqual([]);
  });

  it("runs no step or job on a condition and never continues on error", () => {
    for (const line of LINES) expect(line).not.toMatch(/^\s*(- )?if\s*:/);
    expect(BODY).not.toContain("continue-on-error");
  });

  it("has the tag check, three builds and the attest job, each with its own permissions", () => {
    expect(Object.keys(JOBS).sort()).toEqual(Object.keys(RUNNER_LABELS).sort());
    // Every job has its own permissions block, so no job hides inside the one above it.
    expect(LINES.filter((line) => line === "    permissions:")).toHaveLength(Object.keys(RUNNER_LABELS).length);
  });

  it("runs every job on its exact runner label", () => {
    for (const [name, label] of Object.entries(RUNNER_LABELS)) expect(JOBS[name]).toContain(`    runs-on: ${label}`);
    expect(LINES.filter((line) => /^\s*runs-on:/.test(line))).toHaveLength(Object.keys(RUNNER_LABELS).length);
  });

  it("checks the tag before every build, and builds before attesting", () => {
    expect(jobText("check-tag")).toContain(`${NODE_CHECK}\n          node scripts/check-release-tag.mjs "$TAG" origin/main`);
    for (const name of BUILD_JOBS) expect(JOBS[name]).toContain("    needs: check-tag");
    expect(JOBS.attest).toContain("    needs: [build-xpi, build-macos, build-windows]");
  });

  it("lets the tag check and the build jobs only read", () => {
    for (const name of ["check-tag", ...BUILD_JOBS]) expect(blockPermissions(JOBS[name])).toEqual(["contents: read"]);
  });

  it("grants the attest job only what publishing needs", () => {
    expect(blockPermissions(JOBS.attest).sort()).toEqual(["attestations: write", "contents: write", "id-token: write"]);
  });

  it("pins the exact Node, Xcode and MSVC, and stops if one differs", () => {
    expect(BODY).toMatch(/\n {2}NODE_VERSION: "\d+\.\d+\.\d+"\n/);
    expect(BODY).toMatch(/\n {2}XCODE_APP: \/Applications\/Xcode_\d+\.\d+(\.\d+)?\.app\n/);
    expect(BODY).toMatch(/\n {2}XCODE_BUILD: "[0-9A-Z]+"\n/);
    expect(BODY).toMatch(/\n {2}MSVC_VERSION: "\d+\.\d+"\n/);
    for (const name of ["check-tag", "build-xpi", "attest"]) {
      expect(JOBS[name]).toContain("          node-version: ${{ env.NODE_VERSION }}");
      expect(jobText(name)).toContain(NODE_CHECK);
    }
    expect(jobText("build-macos")).toContain(
      [
        '          sudo xcode-select -s "$XCODE_APP"',
        "          xcodebuild -version",
        '          xcodebuild -version | grep -qx "Build version $XCODE_BUILD" || {',
        '            echo "::error::Xcode build $XCODE_BUILD is required"',
        "            exit 1",
        "          }",
      ].join("\n"),
    );
    expect(JOBS["build-windows"]).toContain(
      '          cl 2>&1 | findstr /C:"Version %MSVC_VERSION%." || (echo ::error::MSVC %MSVC_VERSION% is required& exit /b 1)',
    );
  });

  it("builds the XPI with the lockfile's web-ext, install scripts off, and checks its contents", () => {
    const text = jobText("build-xpi");
    expect(text).toContain("          npm ci --ignore-scripts");
    // The lockfile's web-ext only: one npm command in the whole file, and npx never downloads.
    expect(BODY.match(/\bnpm\b/g)).toHaveLength(1);
    expect(BODY.match(/\bnpx\b/g)).toHaveLength(1);
    expect(BODY).toContain("npx --no-install web-ext build");
    expect(text).toContain(
      "          npx --no-install web-ext build --source-dir . --config web-ext-config.mjs \\\n" +
        '            --artifacts-dir "$RUNNER_TEMP/out" --filename tabmail.xpi',
    );
    expect(JOBS["build-xpi"]).toContain('        run: node scripts/check-xpi-contents.mjs "$RUNNER_TEMP/out/tabmail.xpi"');

    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    const lock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8"));
    expect(pkg.devDependencies["web-ext"]).toMatch(/^\d+\.\d+\.\d+$/);
    expect(lock.packages["node_modules/web-ext"].version).toBe(pkg.devDependencies["web-ext"]);
  });

  it("builds both macOS stubs from the one source, and every macOS file for both architectures", () => {
    const text = jobText("build-macos");
    for (const [name, script] of [
      ["TabMail-launcher", "launcher.sh"],
      ["UninstallTabMail", "uninstall.sh"],
    ]) {
      expect(text).toContain(
        `          clang -arch arm64 -arch x86_64 -mmacosx-version-min=10.15 -O2 -Wall -Wextra -DTABMAIL_SCRIPT_NAME='"${script}"' \\\n` +
          `            -o "$out/${name}" installer/macos/launcher-stub.c`,
      );
    }
    // Each file states its lowest macOS; without one, clang takes the build machine's own version.
    expect(text.match(/^ {10}clang .*$/gm).every((line) => line.includes(" -mmacosx-version-min=10.15 "))).toBe(true);
    expect(text).toContain("swiftc -O -target arm64-apple-macos11 ");
    expect(text).toContain("swiftc -O -target x86_64-apple-macos10.15 ");
    expect(text).toContain("          for file in TabMail-launcher UninstallTabMail AddTabMailHelper; do");
    expect(text).toContain(
      [
        '            [ "$archs" = "arm64 x86_64" ] || {',
        '              echo "::error::$file does not hold exactly x86_64 and arm64"',
        "              exit 1",
        "            }",
      ].join("\n"),
    );
  });

  it("builds the Windows launcher with the static runtime and its manifest embedded, stopping on any failure", () => {
    // Without /MT the launcher needs a runtime DLL a clean Windows lacks; without
    // the embedded manifest TaskDialogIndirect has no Common Controls v6.
    expect(JOBS["build-windows"].filter((line) => /^ {10}(rc|cl|test_launcher_args)\.exe\b/.test(line))).toEqual([
      // The argument test first, on Windows' own CommandLineToArgvW; a failure stops the build.
      "          cl.exe /nologo /EHsc /Fe:test_launcher_args.exe test_launcher_args.cpp || exit /b 1",
      "          test_launcher_args.exe || exit /b 1",
      "          rc.exe /fo TabMail.res TabMail.rc || exit /b 1",
      "          cl.exe /EHsc /O2 /MT /Fe:TabMail.exe TabMail.cpp TabMail.res /link user32.lib shell32.lib comctl32.lib" +
        " ole32.lib oleaut32.lib /SUBSYSTEM:WINDOWS /ENTRY:wWinMainCRTStartup /MANIFEST:EMBED" +
        " /MANIFESTINPUT:TabMail.manifest || exit /b 1",
    ]);
  });

  it("has each build job hand on its files once, with their hashes", () => {
    expect(JOBS["build-xpi"]).toContain("      sha256: ${{ steps.hash.outputs.sha256 }}");
    expect(JOBS["build-windows"]).toContain("      sha256: ${{ steps.hash.outputs.sha256 }}");
    for (const output of ["launcher-sha256", "uninstaller-sha256", "helper-sha256"]) {
      expect(JOBS["build-macos"]).toContain(`      ${output}: \${{ steps.hash.outputs.${output} }}`);
    }
    for (const name of BUILD_JOBS) {
      expect(jobText(name).split("uses: actions/upload-artifact@").length - 1).toBe(1);
      expect(JOBS[name]).toContain("          retention-days: 1");
      expect(JOBS[name]).toContain("          if-no-files-found: error");
    }
  });

  it("keeps the attest job from building or installing anything", () => {
    const text = jobText("attest");
    for (const command of ["npm", "npx", "web-ext", "clang", "swiftc", "lipo", "xcode", "cl.exe", "rc.exe", "make"]) {
      expect(text).not.toContain(command);
    }
  });

  it("receives each build's files by name and checks them, then the XPI's source, before attesting", () => {
    const steps = stepsOf(JOBS.attest);
    const names = steps.map((step) => step[0]);
    const downloads = steps.filter((step) => step.some((line) => line.includes("actions/download-artifact@")));
    expect(downloads).toHaveLength(3);
    const received = downloads.flatMap((step) => step.filter((line) => line.startsWith("          name: ")));
    const handedOn = BUILD_JOBS.flatMap((job) => JOBS[job].filter((line) => line.startsWith("          name: ")));
    const expected = ["name: tabmail.xpi", "name: macos-universal", "name: TabMail.exe"];
    expect(received.map((line) => line.trim())).toEqual(expected);
    expect(handedOn.map((line) => line.trim())).toEqual(expected);

    const check = names.indexOf("      - name: Check the files are the ones the build jobs reported");
    const compare = names.indexOf("      - name: Compare the XPI with the tag's files");
    const rename = names.indexOf("      - name: Name the release files");
    const attest = names.indexOf("      - name: Attest the release files");
    expect(Math.max(...downloads.map((step) => names.indexOf(step[0])))).toBeLessThan(check);
    expect([check, compare, rename, attest].every((index, i, all) => index >= 0 && (i === 0 || all[i - 1] < index))).toBe(
      true,
    );

    const checkText = steps[check].join("\n").trimEnd();
    expect(
      checkText.endsWith(
        [
          `${NODE_CHECK}`,
          '          node scripts/check-release-artifacts.mjs "$RUNNER_TEMP/in" \\',
          '            tabmail.xpi "$XPI_SHA256" \\',
          '            TabMail-launcher "$LAUNCHER_SHA256" \\',
          '            UninstallTabMail "$UNINSTALLER_SHA256" \\',
          '            AddTabMailHelper "$HELPER_SHA256" \\',
          '            TabMail.exe "$WINDOWS_SHA256"',
        ].join("\n"),
      ),
    ).toBe(true);
    for (const [name, output] of [
      ["XPI_SHA256", "needs.build-xpi.outputs.sha256"],
      ["LAUNCHER_SHA256", "needs.build-macos.outputs.launcher-sha256"],
      ["UNINSTALLER_SHA256", "needs.build-macos.outputs.uninstaller-sha256"],
      ["HELPER_SHA256", "needs.build-macos.outputs.helper-sha256"],
      ["WINDOWS_SHA256", "needs.build-windows.outputs.sha256"],
    ]) {
      expect(steps[check]).toContain(`          ${name}: \${{ ${output} }}`);
    }
    expect(steps[compare]).toContain('        run: node scripts/check-xpi-source.mjs "$RUNNER_TEMP/in/tabmail.xpi" HEAD');
  });

  it("checks the tag against the full history, so origin/main is there to compare with", () => {
    const [checkout] = stepsOf(JOBS["check-tag"]);
    expect(checkout[0]).toBe("      - name: Check out the tagged commit");
    expect(checkout).toContain("          persist-credentials: false");
    expect(checkout).toContain("          fetch-depth: 0");
  });

  it("checks the attest job's commit out afresh, with full history and no credentials", () => {
    const [checkout] = stepsOf(JOBS.attest);
    expect(checkout[0]).toBe("      - name: Check out the tagged commit");
    expect(checkout).toContain("          persist-credentials: false");
    expect(checkout).toContain("          fetch-depth: 0");
  });

  it("attests exactly the named release files", () => {
    const rename = stepsOf(JOBS.attest).find((step) => step[0] === "      - name: Name the release files");
    const copies = rename.filter((line) => line.trim().startsWith("cp "));
    expect(copies.map((line) => line.trim())).toEqual([
      'cp "$RUNNER_TEMP/in/tabmail.xpi" "$RUNNER_TEMP/out/tabmail-$version.xpi"',
      'cp "$RUNNER_TEMP/in/TabMail-launcher" "$RUNNER_TEMP/out/TabMail-$version-macos-universal-launcher-unsigned"',
      'cp "$RUNNER_TEMP/in/UninstallTabMail" "$RUNNER_TEMP/out/TabMail-$version-macos-universal-uninstaller-unsigned"',
      'cp "$RUNNER_TEMP/in/AddTabMailHelper" "$RUNNER_TEMP/out/TabMail-$version-macos-universal-addon-helper-unsigned"',
      'cp "$RUNNER_TEMP/in/TabMail.exe" "$RUNNER_TEMP/out/TabMail-$version-windows-x86_64-launcher-unsigned.exe"',
    ]);
    expect(JOBS.attest).toContain("          subject-path: ${{ runner.temp }}/out/*");
    expect(BODY.split("subject-path:").length - 1).toBe(1);
  });

  it("publishes a pre-release of the existing tag with the attestation beside the files", () => {
    const text = JOBS.attest.filter((line) => line.trim()).join("\n");
    expect(
      text.endsWith(
        [
          '          gh release create "$TAG" \\',
          '            --repo "$GITHUB_REPOSITORY" \\',
          "            --verify-tag \\",
          "            --prerelease \\",
          '            --title "$TAG" \\',
          '            --notes-file "$RUNNER_TEMP/notes.md" \\',
          '            "$RUNNER_TEMP"/out/*',
        ].join("\n"),
      ),
    ).toBe(true);
    expect(BODY.split("gh release create").length - 1).toBe(1);
    expect(BODY).not.toContain("--latest");
    expect(text).toContain('          cp "$BUNDLE" "$RUNNER_TEMP/out/TabMail-$version-unsigned.attestation.jsonl"');
  });

  it("pins every action to a full commit", () => {
    const uses = LINES.filter((line) => /^\s*(- )?uses:/.test(line)).map((line) => line.trim());
    expect(uses).toHaveLength(15);
    for (const line of uses) {
      const reference = line.includes("@") ? line.split("@")[1].split(" ")[0] : "";
      expect(reference, line).toMatch(/^[0-9a-f]{40}$/);
    }
  });

  it("drops the credentials of every checkout", () => {
    const stripped = LINES.map((line) => line.trim());
    const checkouts = stripped.flatMap((line, i) => (line.includes("uses: actions/checkout@") ? [i] : []));
    expect(checkouts).toHaveLength(5);
    for (const index of checkouts) {
      const following = [];
      for (const line of stripped.slice(index + 1)) {
        if (line.startsWith("- ")) break;
        following.push(line);
      }
      expect(following).toContain("persist-credentials: false");
    }
  });
});
