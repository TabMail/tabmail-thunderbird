/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The Windows launcher (installer/windows/TabMail.cpp): the Thunderbird command
// line it builds (LauncherArgs.h) reads back as exactly the arguments it means.
// test_launcher_args.cpp is built with this machine's C++ compiler and run;
// the release build's Windows job also runs it, reading each line back with
// CommandLineToArgvW. The launcher starts no shell or script host, quotes
// nothing by hand, and runs a downloaded installer only after IsSignedByUs,
// whose check is strict and names the release's signing certificate. No
// add-on version is written into the launcher.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const LAUNCHER = join(dirname(fileURLToPath(import.meta.url)), "..", "installer", "windows");
const SOURCE = readFileSync(join(LAUNCHER, "TabMail.cpp"), "utf8");
const SIGNATURE = readFileSync(join(LAUNCHER, "InstallerSignature.h"), "utf8");
// The subject name on the certificate the release signs the installers with.
const RELEASE_SIGNER = "Lisem AI LTD";
// One build and one run of the small test program.
const BUILD_TIMEOUT_MS = 120_000;

// The text of the top-level function `name` in `source` (TabMail.cpp), up to its closing brace.
function body(name, source = SOURCE) {
  const match = new RegExp(`^[A-Za-z][^\\n]*\\b${name}\\([^\\n]*\\)\\s*\\{\\n([\\s\\S]*?)^\\}`, "m").exec(source);
  expect(match, `${name} is not defined`).not.toBeNull();
  return match[1];
}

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
    for (const word of ["powershell", "pwsh", "cmd.exe", "cscript", "wscript", "-command", "system(", "_wsystem("]) {
      expect((SOURCE + SIGNATURE).toLowerCase()).not.toContain(word);
    }
    expect(SOURCE).not.toMatch(/L"\\""/);
    expect(SOURCE.split("CreateProcessW(").length - 1).toBe(1);
    expect(SOURCE).toContain("std::wstring commandLine = CommandLine(tbPath, args);");
    expect(SOURCE).toContain("LaunchThunderbird(tbPath, ThunderbirdArguments(argv[1]));");
  });

  it("starts Thunderbird only from its full installation path, never a bare program name", () => {
    // Windows looks for a bare name in the launcher's and the current folder first, so a
    // thunderbird.exe beside an opened file would run. Not found means "not installed".
    // (IsThunderbirdRunning compares process names with the bare name; that runs nothing.)
    const find = body("GetThunderbirdPath");
    expect([...find.matchAll(/L"([^"]*)"/g)].map((m) => m[1])).toEqual([
      "C:\\\\Program Files\\\\Mozilla Thunderbird\\\\thunderbird.exe",
      "C:\\\\Program Files (x86)\\\\Mozilla Thunderbird\\\\thunderbird.exe",
      "",
    ]);
    expect(find.trimEnd().endsWith('return L"";')).toBe(true);
    expect(body("IsThunderbirdInstalled")).toContain("return !GetThunderbirdPath().empty();");
    const main = body("wWinMain");
    expect(main.indexOf("if (!IsThunderbirdInstalled()) {")).toBeGreaterThanOrEqual(0);
    expect(main.indexOf("if (!IsThunderbirdInstalled()) {")).toBeLessThan(
      main.indexOf("std::wstring tbPath = GetThunderbirdPath();"),
    );
  });

  it("reads the arguments only when Windows could split them", () => {
    expect(body("wWinMain")).toContain(
      "    int argc = 0;\n    LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);\n    if (argv == NULL) argc = 0;\n",
    );
  });

  it("runs a downloaded installer only after its signature is ours", () => {
    expect(SOURCE).toContain('#include "InstallerSignature.h"');
    expect(SOURCE.split("ShellExecuteW(").length - 1).toBe(1);
    const start = SOURCE.indexOf("bool DownloadAndRunInstaller() {");
    const install = SOURCE.slice(start, SOURCE.indexOf("\n}\n", start));
    // Downloaded into a folder of its own, not a shared one another program could write to.
    expect(install).toContain("NewPrivateFolder()");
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

  it("checks the installer's signature strictly", () => {
    const verify = body("IsSignedByUs", SIGNATURE);
    expect(verify).toContain("WINTRUST_ACTION_GENERIC_VERIFY_V2");
    expect(verify).toContain("WTD_REVOKE_WHOLECHAIN");
    // Only a verified signature reads a signer: the whole condition is WinVerifyTrust's success.
    expect(verify).toContain("    if (WinVerifyTrust(noWindow, &action, &data) == ERROR_SUCCESS) {\n");
    // The primary signer's own certificate: not a countersigner (the timestamp), not its issuer.
    expect(verify).toContain("WTHelperGetProvSignerFromChain(provider, 0, FALSE, 0)");
    expect(verify).toContain("WTHelperGetProvCertFromChain(signer, 0)");
    expect(verify).toContain("CertGetNameStringW(cert->pCert, CERT_NAME_ATTR_TYPE, 0,");
    expect(verify).toContain("wcscmp(name, INSTALLER_SIGNER) == 0");
    expect(verify).toContain("WTD_STATEACTION_CLOSE");
    expect(verify.trimEnd().endsWith("return ours;")).toBe(true);
  });

  it("expects the name on the release's signing certificate", () => {
    const signer = /const wchar_t\* const INSTALLER_SIGNER = L"([^"]+)";/.exec(SIGNATURE);
    expect(signer, "INSTALLER_SIGNER is not defined").not.toBeNull();
    expect(signer[1]).toBe(RELEASE_SIGNER);
  });

  it("writes no add-on version into the launcher", () => {
    // 6.0.0.0 is the Common Controls version the manifest dependency names.
    expect(SOURCE.replace("6.0.0.0", "").match(/\d+\.\d+\.\d+/g)).toBeNull();
  });
});
