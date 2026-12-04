// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// TabMail Launcher for Windows: the Thunderbird command line for the launcher's argument.
//
// Standard C++ only, so test_launcher_args.cpp can run it on any platform. TabMail.cpp
// passes the result to CreateProcessW; Thunderbird splits it with the Windows argument
// rules (CommandLineToArgvW and the MSVC runtime agree on them), so each argument
// must reach it as exactly the one argument it is.

#pragma once

#include <string>
#include <vector>

// `arg` quoted so the Windows argument rules read it back as exactly `arg`: a
// backslash run before a quote, or at the end, is doubled, and a quote is escaped.
inline std::wstring QuoteArgument(const std::wstring& arg) {
    std::wstring quoted = L"\"";
    size_t backslashes = 0;
    for (wchar_t c : arg) {
        if (c == L'\\') {
            backslashes++;
            continue;
        }
        if (c == L'"') {
            quoted.append(backslashes * 2 + 1, L'\\');
        } else {
            quoted.append(backslashes, L'\\');
        }
        backslashes = 0;
        quoted += c;
    }
    quoted.append(backslashes * 2, L'\\');
    quoted += L'"';
    return quoted;
}

inline bool StartsWith(const std::wstring& text, const std::wstring& prefix) {
    return text.compare(0, prefix.size(), prefix) == 0;
}

// Thunderbird's arguments for the launcher's argument: a mailto: link opens a
// message to write, a webcal: or webcals: link its http: or https: address, and
// anything else (a feed link or a file) is passed on as it is.
inline std::vector<std::wstring> ThunderbirdArguments(const std::wstring& arg) {
    const std::wstring webcal = L"webcal:";
    const std::wstring webcals = L"webcals:";
    if (StartsWith(arg, L"mailto:")) return { L"--compose", arg };
    if (StartsWith(arg, webcal)) return { L"http:" + arg.substr(webcal.size()) };
    if (StartsWith(arg, webcals)) return { L"https:" + arg.substr(webcals.size()) };
    return { arg };
}

// The command line that starts `program` with exactly `args`.
inline std::wstring CommandLine(const std::wstring& program, const std::vector<std::wstring>& args) {
    std::wstring line = QuoteArgument(program);
    for (const auto& arg : args) line += L" " + QuoteArgument(arg);
    return line;
}
