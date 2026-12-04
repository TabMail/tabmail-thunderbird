// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// Tests for LauncherArgs.h: the command line TabMail.exe gives Thunderbird must
// read back as exactly the arguments it means, whatever the link or file name holds.
//
// Any platform: clang++ -std=c++14 test_launcher_args.cpp -o test_launcher_args
// Windows (cl.exe): it also reads each command line back with CommandLineToArgvW.
// Exits 0 when every case passes, 1 with each failure printed otherwise.

#include "LauncherArgs.h"

#include <cstdio>
#include <string>
#include <vector>

#ifdef _WIN32
#include <windows.h>
#include <shellapi.h>
#pragma comment(lib, "shell32.lib")
#endif

static int failures = 0;

static std::string Narrow(const std::wstring& text) {
    std::string out;
    for (wchar_t c : text) out += (c >= 0x20 && c < 0x7f) ? static_cast<char>(c) : '?';
    return out;
}

static std::string Show(const std::vector<std::wstring>& args) {
    std::string out = "[";
    for (size_t i = 0; i < args.size(); i++) out += (i ? ", <" : "<") + Narrow(args[i]) + ">";
    return out + "]";
}

static void Expect(bool ok, const std::string& what) {
    if (!ok) {
        failures++;
        std::printf("FAIL: %s\n", what.c_str());
    }
}

// The Windows argument rules for every argument after the program, as the MSVC
// runtime and CommandLineToArgvW apply them: 2n backslashes and a quote give n
// backslashes and open or close quoting; 2n+1 backslashes and a quote give n
// backslashes and a quote; other backslashes are literal; a space or tab outside
// quoting ends an argument; "" inside quoting is a quote.
static std::vector<std::wstring> ReadArguments(const std::wstring& line) {
    std::vector<std::wstring> args;
    size_t i = 0;
    // The program: up to the closing quote, read without escapes.
    if (i < line.size() && line[i] == L'"') {
        i = line.find(L'"', 1);
        i = (i == std::wstring::npos) ? line.size() : i + 1;
    } else {
        while (i < line.size() && line[i] != L' ' && line[i] != L'\t') i++;
    }
    for (;;) {
        while (i < line.size() && (line[i] == L' ' || line[i] == L'\t')) i++;
        if (i >= line.size()) return args;
        std::wstring arg;
        bool quoted = false;
        while (i < line.size()) {
            wchar_t c = line[i];
            if (c == L'\\') {
                size_t run = 0;
                while (i < line.size() && line[i] == L'\\') {
                    run++;
                    i++;
                }
                if (i < line.size() && line[i] == L'"') {
                    arg.append(run / 2, L'\\');
                    if (run % 2 == 1) {
                        arg += L'"';
                        i++;
                    }
                } else {
                    arg.append(run, L'\\');
                }
                continue;
            }
            if (c == L'"') {
                if (quoted && i + 1 < line.size() && line[i + 1] == L'"') {
                    arg += L'"';
                    i += 2;
                    continue;
                }
                quoted = !quoted;
                i++;
                continue;
            }
            if (!quoted && (c == L' ' || c == L'\t')) break;
            arg += c;
            i++;
        }
        args.push_back(arg);
    }
}

static const std::wstring THUNDERBIRD = L"C:\\Program Files\\Mozilla Thunderbird\\thunderbird.exe";

// The launcher's whole path: its argument becomes Thunderbird's command line,
// which must read back as exactly `expected`.
static void ExpectCommandLine(const std::wstring& launcherArg, const std::vector<std::wstring>& expected) {
    std::wstring line = CommandLine(THUNDERBIRD, ThunderbirdArguments(launcherArg));
    std::vector<std::wstring> read = ReadArguments(line);
    Expect(read == expected, "<" + Narrow(launcherArg) + "> read back as " + Show(read) + ", not " + Show(expected));
#ifdef _WIN32
    int count = 0;
    LPWSTR* argv = CommandLineToArgvW(line.c_str(), &count);
    bool read_ok = argv != NULL && count > 0;
    std::wstring program = read_ok ? argv[0] : L"";
    std::vector<std::wstring> windows;
    for (int n = 1; read_ok && n < count; n++) windows.push_back(argv[n]);
    // The strings live in argv's one block: everything is copied out before it is freed.
    if (argv) LocalFree(argv);
    Expect(read_ok && windows == expected,
           "<" + Narrow(launcherArg) + "> CommandLineToArgvW read " + Show(windows) + ", not " + Show(expected));
    Expect(read_ok && program == THUNDERBIRD, "the program is not read back");
#endif
}

int main() {
    // What each kind of link or file becomes.
    ExpectCommandLine(L"mailto:user@example.com?subject=Hello", { L"--compose", L"mailto:user@example.com?subject=Hello" });
    ExpectCommandLine(L"webcal://example.com/calendar.ics", { L"http://example.com/calendar.ics" });
    ExpectCommandLine(L"webcals://example.com/calendar.ics", { L"https://example.com/calendar.ics" });
    ExpectCommandLine(L"feed://example.com/rss.xml", { L"feed://example.com/rss.xml" });
    ExpectCommandLine(L"C:\\Users\\Test User\\Downloads\\message.eml", { L"C:\\Users\\Test User\\Downloads\\message.eml" });

    // Quotes and backslashes in a link stay inside its one argument.
    ExpectCommandLine(L"mailto:a@example.com\" -P \"other", { L"--compose", L"mailto:a@example.com\" -P \"other" });
    ExpectCommandLine(L"mailto:a@example.com\\\" -jsconsole \\\"", { L"--compose", L"mailto:a@example.com\\\" -jsconsole \\\"" });
    ExpectCommandLine(L"webcal://example.com/x\" --headless \"", { L"http://example.com/x\" --headless \"" });
    ExpectCommandLine(L"feed://example.com/a\\\\\"b", { L"feed://example.com/a\\\\\"b" });
    ExpectCommandLine(L"\"", { L"\"" });
    ExpectCommandLine(L"\"\"", { L"\"\"" });

    // A trailing backslash does not swallow the closing quote.
    ExpectCommandLine(L"mailto:a@example.com\\", { L"--compose", L"mailto:a@example.com\\" });
    ExpectCommandLine(L"\\\\server\\share\\folder\\", { L"\\\\server\\share\\folder\\" });
    ExpectCommandLine(L"C:\\folder\\\\\\", { L"C:\\folder\\\\\\" });

    // Spaces, tabs and an empty argument.
    ExpectCommandLine(L"mailto:a@example.com?subject=two words\tand a tab", { L"--compose", L"mailto:a@example.com?subject=two words\tand a tab" });
    ExpectCommandLine(L"", { L"" });

    // The quoting on its own.
    Expect(QuoteArgument(L"plain") == L"\"plain\"", "a plain argument is quoted as it is");
    Expect(QuoteArgument(L"a\\b") == L"\"a\\b\"", "a backslash before another character stays single");
    Expect(QuoteArgument(L"a\\") == L"\"a\\\\\"", "a trailing backslash is doubled");
    Expect(QuoteArgument(L"a\\\"b") == L"\"a\\\\\\\"b\"", "a backslash before a quote is doubled and the quote escaped");

    if (failures > 0) {
        std::printf("%d failure(s)\n", failures);
        return 1;
    }
    std::printf("launcher argument tests passed\n");
    return 0;
}
