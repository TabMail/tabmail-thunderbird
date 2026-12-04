// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// TabMail Launcher for Windows
// Handles email, calendar, and feed URLs/files
// Forwards to Thunderbird with appropriate parameters (LauncherArgs.h)

#include <windows.h>
#include <tlhelp32.h>
#include <commctrl.h>
#include <urlmon.h>
#include <wininet.h>
#include <string>
#include <fstream>
#include <sstream>
#include <vector>
#include "LauncherArgs.h"
#include "InstallerSignature.h"

#pragma comment(lib, "comctl32.lib")
#pragma comment(lib, "urlmon.lib")
#pragma comment(lib, "wininet.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(linker, "\"/manifestdependency:type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'\"")

// Configuration
const wchar_t* ADDON_ID = L"thunderbird@tabmail.ai";
const wchar_t* INSTALLER_URL = L"https://cdn.tabmail.ai/releases/windows-x86_64/TabMail-latest-Setup.exe";
// Room for a GUID in braces.
const int GUID_TEXT_CHARS = 39;

// Get Thunderbird installation directory
std::wstring GetThunderbirdInstallDir() {
    const wchar_t* possiblePaths[] = {
        L"C:\\Program Files\\Mozilla Thunderbird",
        L"C:\\Program Files (x86)\\Mozilla Thunderbird"
    };
    
    for (const auto& path : possiblePaths) {
        std::wstring exePath = std::wstring(path) + L"\\thunderbird.exe";
        DWORD attrs = GetFileAttributesW(exePath.c_str());
        if (attrs != INVALID_FILE_ATTRIBUTES && !(attrs & FILE_ATTRIBUTE_DIRECTORY)) {
            return path;
        }
    }
    return L"";
}

// Check if policies.json exists and contains TabMail config
bool IsPolicyValid() {
    std::wstring tbDir = GetThunderbirdInstallDir();
    if (tbDir.empty()) return false;
    
    std::wstring policyPath = tbDir + L"\\distribution\\policies.json";
    
    // Check if file exists
    DWORD attrs = GetFileAttributesW(policyPath.c_str());
    if (attrs == INVALID_FILE_ATTRIBUTES || (attrs & FILE_ATTRIBUTE_DIRECTORY)) {
        return false;
    }
    
    // Check if it contains our addon ID
    std::wifstream file(policyPath);
    if (!file.is_open()) return false;
    
    std::wstringstream buffer;
    buffer << file.rdbuf();
    std::wstring content = buffer.str();
    file.close();
    
    return content.find(ADDON_ID) != std::wstring::npos;
}

std::wstring GetThunderbirdPath() {
    // Check common installation locations
    const wchar_t* possiblePaths[] = {
        L"C:\\Program Files\\Mozilla Thunderbird\\thunderbird.exe",
        L"C:\\Program Files (x86)\\Mozilla Thunderbird\\thunderbird.exe"
    };
    
    for (const auto& path : possiblePaths) {
        DWORD attrs = GetFileAttributesW(path);
        if (attrs != INVALID_FILE_ATTRIBUTES && !(attrs & FILE_ATTRIBUTE_DIRECTORY)) {
            return path;
        }
    }
    
    // Fallback: assume it's in PATH
    return L"thunderbird.exe";
}

std::wstring GetExeDirectory() {
    wchar_t path[MAX_PATH];
    GetModuleFileNameW(NULL, path, MAX_PATH);
    std::wstring exePath(path);
    size_t lastSlash = exePath.find_last_of(L"\\/");
    if (lastSlash != std::wstring::npos) {
        return exePath.substr(0, lastSlash);
    }
    return L"";
}

// Check if Thunderbird process is already running
bool IsThunderbirdRunning() {
    HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot == INVALID_HANDLE_VALUE) {
        return false;
    }
    
    PROCESSENTRY32W pe32;
    pe32.dwSize = sizeof(PROCESSENTRY32W);
    
    bool found = false;
    if (Process32FirstW(snapshot, &pe32)) {
        do {
            if (_wcsicmp(pe32.szExeFile, L"thunderbird.exe") == 0) {
                found = true;
                break;
            }
        } while (Process32NextW(snapshot, &pe32));
    }
    
    CloseHandle(snapshot);
    return found;
}

// Find and activate Thunderbird window
bool ActivateThunderbirdWindow() {
    HWND hwnd = NULL;
    
    // Try to find Thunderbird window by class name
    hwnd = FindWindowW(L"MozillaWindowClass", NULL);
    if (hwnd == NULL) {
        // Try alternative: find any window belonging to thunderbird.exe
        EnumWindows([](HWND hwnd, LPARAM lParam) -> BOOL {
            DWORD processId;
            GetWindowThreadProcessId(hwnd, &processId);
            
            HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if (snapshot != INVALID_HANDLE_VALUE) {
                PROCESSENTRY32W pe32;
                pe32.dwSize = sizeof(PROCESSENTRY32W);
                if (Process32FirstW(snapshot, &pe32)) {
                    do {
                        if (pe32.th32ProcessID == processId && 
                            _wcsicmp(pe32.szExeFile, L"thunderbird.exe") == 0) {
                            *reinterpret_cast<HWND*>(lParam) = hwnd;
                            CloseHandle(snapshot);
                            return FALSE; // Stop enumeration
                        }
                    } while (Process32NextW(snapshot, &pe32));
                }
                CloseHandle(snapshot);
            }
            return TRUE; // Continue enumeration
        }, reinterpret_cast<LPARAM>(&hwnd));
    }
    
    if (hwnd != NULL) {
        // Restore if minimized
        if (IsIconic(hwnd)) {
            ShowWindow(hwnd, SW_RESTORE);
        }
        // Bring to foreground
        SetForegroundWindow(hwnd);
        ShowWindow(hwnd, SW_SHOW);
        return true;
    }
    
    return false;
}

void LaunchThunderbird(const std::wstring& tbPath, const std::vector<std::wstring>& args) {
    std::wstring commandLine = CommandLine(tbPath, args);
    
    STARTUPINFOW si = { sizeof(si) };
    PROCESS_INFORMATION pi;
    
    if (CreateProcessW(
        NULL,
        const_cast<LPWSTR>(commandLine.c_str()),
        NULL, NULL, FALSE, 0, NULL, NULL,
        &si, &pi
    )) {
        CloseHandle(pi.hProcess);
        CloseHandle(pi.hThread);
    } else {
        MessageBoxW(NULL, 
            L"Failed to launch Thunderbird.\n\nPlease ensure Thunderbird is installed.",
            L"TabMail Error", 
            MB_OK | MB_ICONERROR);
    }
}

// Check if Thunderbird is installed
bool IsThunderbirdInstalled() {
    std::wstring tbPath = GetThunderbirdPath();
    DWORD attrs = GetFileAttributesW(tbPath.c_str());
    return (attrs != INVALID_FILE_ATTRIBUTES && !(attrs & FILE_ATTRIBUTE_DIRECTORY));
}

// Button IDs for dialogs
#define BTN_LAUNCH 1001
#define BTN_REINSTALL 1002
#define BTN_CLOSE 1003

// Show the "TabMail is Ready" dialog using TaskDialogIndirect for modern look
// Returns: BTN_LAUNCH, BTN_REINSTALL, or BTN_CLOSE
int ShowReadyDialog() {
    // Load TabMail icon from the exe directory
    std::wstring exeDir = GetExeDirectory();
    std::wstring iconPath = exeDir + L"\\TabMail.ico";
    HICON hIcon = (HICON)LoadImageW(NULL, iconPath.c_str(), IMAGE_ICON, 0, 0, LR_LOADFROMFILE | LR_DEFAULTSIZE);
    
    // Define buttons: Close, Reinstall, Launch Thunderbird (right-to-left order in Windows)
    TASKDIALOG_BUTTON buttons[] = {
        { BTN_LAUNCH, L"Launch Thunderbird" },
        { BTN_REINSTALL, L"Reinstall" },
        { BTN_CLOSE, L"Close" }
    };
    
    TASKDIALOGCONFIG config = { sizeof(config) };
    config.hwndParent = NULL;
    config.hInstance = GetModuleHandleW(NULL);
    config.dwFlags = TDF_ALLOW_DIALOG_CANCELLATION;
    config.pszWindowTitle = L"TabMail";
    config.pszMainInstruction = L"TabMail is ready!";
    config.pszContent = L"TabMail is powered by Thunderbird.";
    config.pszFooter = L"*TabMail is not affiliated with or endorsed by Thunderbird or Mozilla.";
    config.cButtons = 3;
    config.pButtons = buttons;
    config.nDefaultButton = BTN_LAUNCH;
    
    // Use custom icon if loaded, otherwise use info icon
    if (hIcon) {
        config.dwFlags |= TDF_USE_HICON_MAIN;
        config.hMainIcon = hIcon;
    } else {
        config.pszMainIcon = TD_INFORMATION_ICON;
    }
    
    config.pszFooterIcon = TD_INFORMATION_ICON;
    
    int buttonClicked = 0;
    HRESULT hr = TaskDialogIndirect(&config, &buttonClicked, NULL, NULL);
    
    if (hIcon) {
        DestroyIcon(hIcon);
    }
    
    if (SUCCEEDED(hr)) {
        if (buttonClicked == BTN_LAUNCH) return BTN_LAUNCH;
        if (buttonClicked == BTN_REINSTALL) return BTN_REINSTALL;
        return BTN_CLOSE;
    }
    
    // Fallback to simple MessageBox if TaskDialog fails (only Launch/Cancel)
    int result = MessageBoxW(NULL, 
        L"TabMail is ready!\n\nTabMail is powered by Thunderbird.\n\n*TabMail is not affiliated with or endorsed by Thunderbird or Mozilla.",
        L"TabMail", MB_OKCANCEL | MB_ICONINFORMATION);
    return (result == IDOK) ? BTN_LAUNCH : BTN_CLOSE;
}

// Show reinstall dialog for invalid policy state
// Returns: BTN_REINSTALL or BTN_CLOSE
int ShowReinstallDialog() {
    // Load TabMail icon from the exe directory
    std::wstring exeDir = GetExeDirectory();
    std::wstring iconPath = exeDir + L"\\TabMail.ico";
    HICON hIcon = (HICON)LoadImageW(NULL, iconPath.c_str(), IMAGE_ICON, 0, 0, LR_LOADFROMFILE | LR_DEFAULTSIZE);
    
    // Define buttons: Close, Reinstall
    TASKDIALOG_BUTTON buttons[] = {
        { BTN_REINSTALL, L"Reinstall" },
        { BTN_CLOSE, L"Close" }
    };
    
    TASKDIALOGCONFIG config = { sizeof(config) };
    config.hwndParent = NULL;
    config.hInstance = GetModuleHandleW(NULL);
    config.dwFlags = TDF_ALLOW_DIALOG_CANCELLATION;
    config.pszWindowTitle = L"TabMail";
    config.pszMainInstruction = L"TabMail needs to be reinstalled";
    config.pszContent = L"The TabMail configuration is missing or incomplete.\nClick 'Reinstall' to download and run the installer.";
    config.pszFooter = L"*TabMail is not affiliated with or endorsed by Thunderbird or Mozilla.";
    config.cButtons = 2;
    config.pButtons = buttons;
    config.nDefaultButton = BTN_REINSTALL;
    
    // Use custom icon if loaded, otherwise use warning icon
    if (hIcon) {
        config.dwFlags |= TDF_USE_HICON_MAIN;
        config.hMainIcon = hIcon;
    } else {
        config.pszMainIcon = TD_WARNING_ICON;
    }
    
    config.pszFooterIcon = TD_INFORMATION_ICON;
    
    int buttonClicked = 0;
    HRESULT hr = TaskDialogIndirect(&config, &buttonClicked, NULL, NULL);
    
    if (hIcon) {
        DestroyIcon(hIcon);
    }
    
    if (SUCCEEDED(hr)) {
        return (buttonClicked == BTN_REINSTALL) ? BTN_REINSTALL : BTN_CLOSE;
    }
    
    // Fallback to simple MessageBox
    int result = MessageBoxW(NULL, 
        L"TabMail needs to be reinstalled.\n\nThe TabMail configuration is missing or incomplete.\nClick 'Yes' to download and run the installer.\n\n*TabMail is not affiliated with or endorsed by Thunderbird or Mozilla.",
        L"TabMail", MB_YESNO | MB_ICONWARNING);
    return (result == IDYES) ? BTN_REINSTALL : BTN_CLOSE;
}

// Show error dialog if Thunderbird is not installed
void ShowThunderbirdNotInstalledError() {
    MessageBoxW(NULL,
        L"Thunderbird is not installed.\n\n"
        L"TabMail requires Thunderbird to function.\n"
        L"Please install Thunderbird and run the TabMail installer again.",
        L"TabMail - Thunderbird Not Found",
        MB_OK | MB_ICONERROR);
}

// A new folder in the user's temp folder, named by a fresh GUID, so no file can
// already stand where the installer is written. Empty when it cannot be made.
std::wstring NewPrivateFolder() {
    wchar_t temp[MAX_PATH + 1];
    DWORD length = GetTempPathW(ARRAYSIZE(temp), temp);
    if (length == 0 || length > MAX_PATH) return L"";
    GUID guid;
    wchar_t guidText[GUID_TEXT_CHARS];
    if (FAILED(CoCreateGuid(&guid)) || StringFromGUID2(guid, guidText, ARRAYSIZE(guidText)) == 0) return L"";
    std::wstring folder = std::wstring(temp) + L"TabMail-" + guidText;
    return CreateDirectoryW(folder.c_str(), NULL) ? folder : L"";
}

// Download the TabMail installer and run it once its signature is checked
bool DownloadAndRunInstaller() {
    std::wstring folder = NewPrivateFolder();
    std::wstring installerPath = folder + L"\\TabMail-Setup.exe";

    // Fetch it from the CDN, not from a copy an earlier download left in the cache.
    DeleteUrlCacheEntryW(INSTALLER_URL);
    if (folder.empty() || FAILED(URLDownloadToFileW(NULL, INSTALLER_URL, installerPath.c_str(), 0, NULL))) {
        MessageBoxW(NULL,
            L"Failed to download the TabMail installer.\n\n"
            L"Please check your internet connection and try again,\n"
            L"or download manually from tabmail.ai",
            L"TabMail",
            MB_OK | MB_ICONERROR);
        return false;
    }

    if (!IsSignedByUs(installerPath)) {
        DeleteFileW(installerPath.c_str());
        MessageBoxW(NULL,
            L"The downloaded TabMail installer could not be verified as signed by TabMail, so it was not run.\n\n"
            L"Please try again later, or download it manually from tabmail.ai",
            L"TabMail",
            MB_OK | MB_ICONERROR);
        return false;
    }

    // Run the installer
    HINSTANCE result = ShellExecuteW(NULL, L"open", installerPath.c_str(), NULL, NULL, SW_SHOWNORMAL);
    if ((intptr_t)result <= 32) {
        MessageBoxW(NULL,
            L"Failed to run the TabMail installer.\n\n"
            L"Please download it manually from tabmail.ai",
            L"TabMail",
            MB_OK | MB_ICONERROR);
        return false;
    }
    
    // Exit this app since installer will reinstall it
    ExitProcess(0);
    return true; // Never reached
}

int WINAPI wWinMain(HINSTANCE hInstance, HINSTANCE hPrevInstance, LPWSTR lpCmdLine, int nCmdShow) {
    // Get command line arguments
    int argc;
    LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    
    // Check if Thunderbird is already running
    bool tbRunning = IsThunderbirdRunning();
    
    // If Thunderbird is running and no arguments, just activate it
    if (tbRunning && argc <= 1) {
        ActivateThunderbirdWindow();
        LocalFree(argv);
        return 0;
    }
    
    // Verify Thunderbird is installed
    if (!IsThunderbirdInstalled()) {
        ShowThunderbirdNotInstalledError();
        LocalFree(argv);
        return 1;
    }
    
    // Check policy status
    bool policyOk = IsPolicyValid();
    
    // Show dialog if no arguments (normal launch from Start Menu / Desktop)
    if (argc <= 1 && !tbRunning) {
        while (true) {
            int result;
            
            if (policyOk) {
                // Policy is valid - show Launch/Reinstall/Close dialog
                result = ShowReadyDialog();
            } else {
                // Policy is missing/invalid - show Reinstall/Close dialog
                result = ShowReinstallDialog();
            }
            
            if (result == BTN_CLOSE) {
                LocalFree(argv);
                return 0; // User closed, don't launch
            }
            
            if (result == BTN_REINSTALL) {
                // Download and run installer (exits on success, returns false on failure)
                if (!DownloadAndRunInstaller()) {
                    // Download failed - loop back to show dialog again
                    continue;
                }
                // If we get here, something went wrong
                LocalFree(argv);
                return 1;
            }
            
            // BTN_LAUNCH was clicked - break out of loop to launch Thunderbird
            break;
        }
    }
    
    std::wstring tbPath = GetThunderbirdPath();
    
    if (argc > 1) {
        // We have arguments - process the first one
        LaunchThunderbird(tbPath, ThunderbirdArguments(argv[1]));
    } else {
        // No arguments - normal launch
        LaunchThunderbird(tbPath, {});
    }
    
    // If we just launched Thunderbird, wait a moment then try to activate it
    if (!tbRunning) {
        Sleep(300); // Small delay to ensure Thunderbird has started
        ActivateThunderbirdWindow();
    } else {
        // If it was already running, activate it after passing arguments
        Sleep(100);
        ActivateThunderbirdWindow();
    }
    
    LocalFree(argv);
    return 0;
}
