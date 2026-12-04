/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The Windows launcher (installer/windows/TabMail.cpp): the Thunderbird command
// line it builds (LauncherArgs.h) reads back as exactly the arguments it means.
// test_launcher_args.cpp is built with this machine's C++ compiler and run;
// the release build's Windows job also runs it, reading each line back with
// CommandLineToArgvW. The launcher starts no shell or script host, quotes
// nothing by hand, and runs a downloaded installer only after IsSignedByUs.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const LAUNCHER = join(dirname(fileURLToPath(import.meta.url)), "..", "installer", "windows");
const SOURCE = readFileSync(join(LAUNCHER, "TabMail.cpp"), "utf8");
// One build and one run of the small test program.
const BUILD_TIMEOUT_MS = 120_000;

function compiler() {
  for (const name of ["clang++", "g++"]) {
    if (spawnSync(name, ["--version"]).status === 0) return name;
  }
  return null;
}

describe("the Windows launcher", () => {
  it(
    "builds a command line that reads back as exactly the arguments it means",
    () => {
      const cxx = compiler();
      expect(cxx, "no C++ compiler (clang++ or g++) on PATH").not.toBeNull();
      const out = mkdtempSync(join(tmpdir(), "launcher-args-"));
      try {
        const program = join(out, "test_launcher_args");
        const build = spawnSync(
          cxx,
          ["-std=c++14", "-Wall", "-Wextra", "-Werror", join(LAUNCHER, "test_launcher_args.cpp"), "-o", program],
          { encoding: "utf8" },
        );
        expect(build.status, build.stderr).toBe(0);
        const run = spawnSync(program, [], { encoding: "utf8" });
        expect(run.status, run.stdout + run.stderr).toBe(0);
      } finally {
        rmSync(out, { recursive: true, force: true });
      }
    },
    BUILD_TIMEOUT_MS,
  );

  it("starts Thunderbird only through LauncherArgs.h, and no shell or script host", () => {
    for (const word of ["powershell", "pwsh", "cmd.exe", "cscript", "wscript", "-command", "system("]) {
      expect(SOURCE.toLowerCase()).not.toContain(word);
    }
    expect(SOURCE).not.toMatch(/L"\\""/);
    expect(SOURCE.split("CreateProcessW(").length - 1).toBe(1);
    expect(SOURCE).toContain("std::wstring commandLine = CommandLine(tbPath, args);");
    expect(SOURCE).toContain("LaunchThunderbird(tbPath, ThunderbirdArguments(argv[1]));");
  });

  it("runs a downloaded installer only after its signature is ours", () => {
    const start = SOURCE.indexOf("bool DownloadAndRunInstaller() {");
    const install = SOURCE.slice(start, SOURCE.indexOf("\n}\n", start));
    const check = install.indexOf("if (!IsSignedByUs(installerPath)) {");
    expect(check).toBeGreaterThan(install.indexOf("URLDownloadToFileW("));
    expect(check).toBeLessThan(install.indexOf("ShellExecuteW("));
    const refusal = install.slice(check, install.indexOf("\n    }\n", check));
    expect(refusal).toContain("DeleteFileW(installerPath.c_str());");
    expect(refusal.trimEnd().endsWith("return false;")).toBe(true);
    const signature = readFileSync(join(LAUNCHER, "InstallerSignature.h"), "utf8");
    expect(signature).toContain("    if (WinVerifyTrust(noWindow, &action, &data) == ERROR_SUCCESS) {\n");
    expect(signature).toContain("WTD_REVOKE_WHOLECHAIN");
    expect(signature).toContain("ours = wcscmp(name, INSTALLER_SIGNER) == 0;");
  });
});
