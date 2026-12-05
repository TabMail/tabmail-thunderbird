// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// TabMail Launcher for Windows: whether a downloaded installer is ours.
//
// Included by TabMail.cpp (the Reinstall button) and by the checker the installer release
// runs on real signed and unsigned files.

#pragma once

#include <windows.h>
#include <softpub.h>
#include <wintrust.h>
#include <wincrypt.h>
#include <string>

#pragma comment(lib, "wintrust.lib")
#pragma comment(lib, "crypt32.lib")

// The common name of the certificate TabMail's Windows releases are signed with.
const wchar_t* const INSTALLER_SIGNER = L"Lisem AI LTD";
// Room for the signer's common name.
const int SIGNER_NAME_CHARS = 256;

// True when `path` has a valid Authenticode signature whose certificate chain is
// trusted and not revoked, and the signing certificate is ours (INSTALLER_SIGNER).
inline bool IsSignedByUs(const std::wstring& path) {
    WINTRUST_FILE_INFO file = {};
    file.cbStruct = sizeof(file);
    file.pcwszFilePath = path.c_str();

    WINTRUST_DATA data = {};
    data.cbStruct = sizeof(data);
    data.dwUIChoice = WTD_UI_NONE;
    data.fdwRevocationChecks = WTD_REVOKE_WHOLECHAIN;
    data.dwUnionChoice = WTD_CHOICE_FILE;
    data.pFile = &file;
    data.dwStateAction = WTD_STATEACTION_VERIFY;

    GUID action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    HWND noWindow = static_cast<HWND>(INVALID_HANDLE_VALUE);
    bool ours = false;
    if (WinVerifyTrust(noWindow, &action, &data) == ERROR_SUCCESS) {
        CRYPT_PROVIDER_DATA* provider = WTHelperProvDataFromStateData(data.hWVTStateData);
        CRYPT_PROVIDER_SGNR* signer = provider ? WTHelperGetProvSignerFromChain(provider, 0, FALSE, 0) : NULL;
        CRYPT_PROVIDER_CERT* cert = signer ? WTHelperGetProvCertFromChain(signer, 0) : NULL;
        if (cert && cert->pCert) {
            wchar_t name[SIGNER_NAME_CHARS] = L"";
            CertGetNameStringW(cert->pCert, CERT_NAME_ATTR_TYPE, 0,
                const_cast<char*>(szOID_COMMON_NAME), name, ARRAYSIZE(name));
            ours = wcscmp(name, INSTALLER_SIGNER) == 0;
        }
    }
    data.dwStateAction = WTD_STATEACTION_CLOSE;
    WinVerifyTrust(noWindow, &action, &data);
    return ours;
}
