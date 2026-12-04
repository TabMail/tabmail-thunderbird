// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// TabMail Launcher for Windows
// Handles email, calendar, and feed URLs/files
// Injects TabMail XPI into Thunderbird profiles on first run
// Forwards to Thunderbird with appropriate parameters

#include <windows.h>
#include <shlobj.h>
#include <tlhelp32.h>
#include <commctrl.h>
#include <string>
#include <fstream>
#include <sstream>
#include <vector>

#pragma comment(lib, "comctl32.lib")
#pragma comment(linker, "\"/manifestdependency:type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'\"")

// Configuration
const wchar_t* ADDON_ID = L"thunderbird@tabmail.ai";
const wchar_t* XPI_FILENAME = L"tabmail.xpi";
const wchar_t* XPI_CDN_URL = L"https://cdn.tabmail.ai/releases/thunderbird/tabmail-latest.xpi";
const wchar_t* INSTALLER_URL = L"https://cdn.tabmail.ai/releases/windows-x86_64/TabMail-latest-Setup.exe";
const wchar_t* INJECTION_FLAG = L".tabmail_injected"; // Legacy flag file (unused with policy-based install)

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

// Reinstall policies.json (creates distribution folder if needed)
bool ReinstallPolicy() {
    std::wstring tbDir = GetThunderbirdInstallDir();
    if (tbDir.empty()) return false;
    
    std::wstring distDir = tbDir + L"\\distribution";
    std::wstring policyPath = distDir + L"\\policies.json";
    
    // Create distribution directory if it doesn't exist
    CreateDirectoryW(distDir.c_str(), NULL);
    
    // Create policies.json content
    std::wstring policyContent = 
        L"{\r\n"
        L"  \"policies\": {\r\n"
        L"    \"ExtensionSettings\": {\r\n"
        L"      \"*\": {\r\n"
        L"        \"installation_mode\": \"allowed\",\r\n"
        L"        \"install_sources\": [\r\n"
        L"          \"https://addons.thunderbird.net/\",\r\n"
        L"          \"https://tabmail.ai/\"\r\n"
        L"        ]\r\n"
        L"      },\r\n"
        L"      \"thunderbird@tabmail.ai\": {\r\n"
        L"        \"installation_mode\": \"normal_installed\",\r\n"
        L"        \"install_url\": \"https://cdn.tabmail.ai/releases/thunderbird/tabmail-latest.xpi\"\r\n"
        L"      }\r\n"
        L"    }\r\n"
        L"  }\r\n"
        L"}\r\n";
    
    // Write policy file
    std::wofstream file(policyPath);
    if (!file.is_open()) return false;
    
    file << policyContent;
    file.close();
    
    return true;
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

std::wstring GetAppDataPath() {
    wchar_t path[MAX_PATH];
    if (SUCCEEDED(SHGetFolderPathW(NULL, CSIDL_APPDATA, NULL, 0, path))) {
        return path;
    }
    return L"";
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

// Download XPI from CDN using PowerShell (silent, no window)
bool DownloadXpiFromCdn(const std::wstring& destPath) {
    std::wstring psCommand = L"powershell.exe -ExecutionPolicy Bypass -NoProfile -Command \"";
    psCommand += L"$ProgressPreference = 'SilentlyContinue'; ";
    psCommand += L"try { ";
    psCommand += L"Invoke-WebRequest -Uri '";
    psCommand += XPI_CDN_URL;
    psCommand += L"' -OutFile '";
    psCommand += destPath;
    psCommand += L"' -UseBasicParsing; ";
    psCommand += L"if (Test-Path '";
    psCommand += destPath;
    psCommand += L"') { exit 0 } else { exit 1 } ";
    psCommand += L"} catch { exit 1 }\"";
    
    STARTUPINFOW si = { sizeof(si) };
    si.dwFlags = STARTF_USESHOWWINDOW;
    si.wShowWindow = SW_HIDE;
    PROCESS_INFORMATION pi;
    
    if (CreateProcessW(NULL, const_cast<LPWSTR>(psCommand.c_str()),
        NULL, NULL, FALSE, CREATE_NO_WINDOW, NULL, NULL, &si, &pi)) {
        WaitForSingleObject(pi.hProcess, 30000); // 30 second timeout
        DWORD exitCode = 1;
        GetExitCodeProcess(pi.hProcess, &exitCode);
        CloseHandle(pi.hProcess);
        CloseHandle(pi.hThread);
        return exitCode == 0;
    }
    return false;
}

// Generate random 8-character lowercase alphanumeric string
std::wstring GenerateRandomPrefix() {
    const wchar_t charset[] = L"abcdefghijklmnopqrstuvwxyz0123456789";
    std::wstring result;
    srand(static_cast<unsigned>(GetTickCount()));
    for (int i = 0; i < 8; i++) {
        result += charset[rand() % (sizeof(charset)/sizeof(wchar_t) - 1)];
    }
    return result;
}

// Generate a random GUID for extensions.json syncGUID
std::wstring GenerateRandomGUID() {
    const wchar_t hexChars[] = L"0123456789abcdef";
    std::wstring guid = L"{";
    srand(static_cast<unsigned>(GetTickCount()));
    for (int i = 0; i < 8; i++) guid += hexChars[rand() % 16];
    guid += L"-";
    for (int i = 0; i < 4; i++) guid += hexChars[rand() % 16];
    guid += L"-";
    for (int i = 0; i < 4; i++) guid += hexChars[rand() % 16];
    guid += L"-";
    for (int i = 0; i < 4; i++) guid += hexChars[rand() % 16];
    guid += L"-";
    for (int i = 0; i < 12; i++) guid += hexChars[rand() % 16];
    guid += L"}";
    return guid;
}

// Activate TabMail addon in existing extensions.json
// Returns true if TabMail was found and activated
bool ActivateTabMailInExtensionsJson(const std::wstring& extensionsJsonPath) {
    if (GetFileAttributesW(extensionsJsonPath.c_str()) == INVALID_FILE_ATTRIBUTES) {
        return false; // File doesn't exist
    }
    
    // Read the file
    std::wifstream inFile(extensionsJsonPath);
    if (!inFile.is_open()) return false;
    
    std::wstringstream buffer;
    buffer << inFile.rdbuf();
    std::wstring content = buffer.str();
    inFile.close();
    
    // Check if TabMail addon exists in the file
    if (content.find(ADDON_ID) == std::wstring::npos) {
        return false; // TabMail not found
    }
    
    // Replace userDisabled: true with userDisabled: false
    size_t pos;
    while ((pos = content.find(L"\"userDisabled\": true")) != std::wstring::npos) {
        content.replace(pos, 20, L"\"userDisabled\": false");
    }
    while ((pos = content.find(L"\"userDisabled\":true")) != std::wstring::npos) {
        content.replace(pos, 19, L"\"userDisabled\": false");
    }
    
    // Replace active: false with active: true
    while ((pos = content.find(L"\"active\": false")) != std::wstring::npos) {
        content.replace(pos, 15, L"\"active\": true");
    }
    while ((pos = content.find(L"\"active\":false")) != std::wstring::npos) {
        content.replace(pos, 14, L"\"active\": true");
    }
    
    // Replace appDisabled: true with appDisabled: false
    while ((pos = content.find(L"\"appDisabled\": true")) != std::wstring::npos) {
        content.replace(pos, 19, L"\"appDisabled\": false");
    }
    while ((pos = content.find(L"\"appDisabled\":true")) != std::wstring::npos) {
        content.replace(pos, 18, L"\"appDisabled\": false");
    }
    
    // Write back the modified content
    std::wofstream outFile(extensionsJsonPath);
    if (outFile.is_open()) {
        outFile << content;
        outFile.close();
        return true;
    }
    return false;
}

// Create or update extensions.json with TabMail addon pre-enabled
// This prevents the "sideloaded extension disabled" issue
void CreateExtensionsJson(const std::wstring& profilePath, const std::wstring& xpiPath) {
    std::wstring extensionsJsonPath = profilePath + L"\\extensions.json";
    
    // First, try to activate TabMail in existing extensions.json
    if (ActivateTabMailInExtensionsJson(extensionsJsonPath)) {
        return; // TabMail activated in existing file
    }
    
    // If not found or file doesn't exist, create new extensions.json
    std::wstring syncGUID = GenerateRandomGUID();
    DWORD installDate = GetTickCount();
    
    // Convert xpiPath to forward slashes for JSON
    std::wstring xpiPathForward = xpiPath;
    for (size_t i = 0; i < xpiPathForward.length(); i++) {
        if (xpiPathForward[i] == L'\\') xpiPathForward[i] = L'/';
    }
    
    std::wofstream extJson(extensionsJsonPath);
    if (extJson.is_open()) {
        extJson << L"{" << std::endl;
        extJson << L"  \"schemaVersion\": 37," << std::endl;
        extJson << L"  \"addons\": [" << std::endl;
        extJson << L"    {" << std::endl;
        extJson << L"      \"id\": \"" << ADDON_ID << L"\"," << std::endl;
        extJson << L"      \"syncGUID\": \"" << syncGUID << L"\"," << std::endl;
        extJson << L"      \"version\": \"0.5.44\"," << std::endl;
        extJson << L"      \"type\": \"extension\"," << std::endl;
        extJson << L"      \"loader\": null," << std::endl;
        extJson << L"      \"updateURL\": \"https://cdn.tabmail.ai/releases/thunderbird/updates.json\"," << std::endl;
        extJson << L"      \"installOrigins\": null," << std::endl;
        extJson << L"      \"manifestVersion\": 3," << std::endl;
        extJson << L"      \"visible\": true," << std::endl;
        extJson << L"      \"active\": true," << std::endl;
        extJson << L"      \"userDisabled\": false," << std::endl;
        extJson << L"      \"appDisabled\": false," << std::endl;
        extJson << L"      \"embedderDisabled\": false," << std::endl;
        extJson << L"      \"installDate\": " << installDate << L"000," << std::endl;
        extJson << L"      \"updateDate\": " << installDate << L"000," << std::endl;
        extJson << L"      \"applyBackgroundUpdates\": 1," << std::endl;
        extJson << L"      \"path\": \"" << xpiPathForward << L"\"," << std::endl;
        extJson << L"      \"skinnable\": false," << std::endl;
        extJson << L"      \"softDisabled\": false," << std::endl;
        extJson << L"      \"foreignInstall\": true," << std::endl;
        extJson << L"      \"strictCompatibility\": true," << std::endl;
        extJson << L"      \"locales\": []," << std::endl;
        extJson << L"      \"targetApplications\": [{\"id\": \"toolkit@mozilla.org\", \"minVersion\": \"140.0\", \"maxVersion\": \"*\"}]," << std::endl;
        extJson << L"      \"targetPlatforms\": []," << std::endl;
        extJson << L"      \"signedState\": 0," << std::endl;
        extJson << L"      \"seen\": true," << std::endl;
        extJson << L"      \"dependencies\": []," << std::endl;
        extJson << L"      \"incognito\": \"spanning\"," << std::endl;
        extJson << L"      \"userPermissions\": {\"permissions\": [\"storage\", \"nativeMessaging\", \"notifications\", \"activeTab\", \"management\", \"accountsRead\", \"messagesRead\", \"tabs\", \"webNavigation\", \"compose\", \"addressBooks\", \"accountsFolders\", \"scripting\", \"messagesUpdate\", \"messagesTags\", \"messagesTagsList\", \"messagesDelete\", \"messagesMove\", \"menus\", \"downloads\", \"alarms\"], \"origins\": [], \"data_collection\": []}," << std::endl;
        extJson << L"      \"optionalPermissions\": {\"permissions\": [], \"origins\": [\"https://api.tabmail.ai/*\", \"https://dev.tabmail.ai/*\", \"https://auth.tabmail.ai/*\", \"https://tabmail.ai/*\"], \"data_collection\": []}," << std::endl;
        extJson << L"      \"icons\": {\"16\": \"icons/tab.svg\", \"32\": \"icons/tab.svg\", \"48\": \"icons/tab.svg\", \"64\": \"icons/tab.svg\"}," << std::endl;
        extJson << L"      \"hidden\": false," << std::endl;
        extJson << L"      \"installTelemetryInfo\": {\"source\": \"app-profile\", \"method\": \"sideload\"}," << std::endl;
        extJson << L"      \"rootURI\": \"jar:file:///" << xpiPathForward << L"!/\"," << std::endl;
        extJson << L"      \"location\": \"app-profile\"" << std::endl;
        extJson << L"    }" << std::endl;
        extJson << L"  ]" << std::endl;
        extJson << L"}" << std::endl;
        extJson.close();
    }
}

// Seed a new TabMail profile if profiles.ini doesn't exist
void SeedTabMailProfile(const std::wstring& tbDir, const std::wstring& xpiSource) {
    std::wstring profilesIniPath = tbDir + L"\\profiles.ini";
    
    // Only seed if profiles.ini doesn't exist
    if (GetFileAttributesW(profilesIniPath.c_str()) != INVALID_FILE_ATTRIBUTES) {
        return; // Already exists
    }
    
    // Generate random prefix for profile folder name
    std::wstring randomPrefix = GenerateRandomPrefix();
    std::wstring profileFolderName = randomPrefix + L".TabMail";
    std::wstring profilePath = tbDir + L"\\Profiles\\" + profileFolderName;
    std::wstring extensionsDir = profilePath + L"\\extensions";
    
    // Create directories
    CreateDirectoryW(tbDir.c_str(), NULL);
    CreateDirectoryW((tbDir + L"\\Profiles").c_str(), NULL);
    CreateDirectoryW(profilePath.c_str(), NULL);
    CreateDirectoryW(extensionsDir.c_str(), NULL);
    
    // Copy XPI and create extensions.json
    if (GetFileAttributesW(xpiSource.c_str()) != INVALID_FILE_ATTRIBUTES) {
        std::wstring xpiDest = extensionsDir + L"\\" + ADDON_ID + L".xpi";
        CopyFileW(xpiSource.c_str(), xpiDest.c_str(), FALSE);
        
        // Create extensions.json to pre-enable the addon
        CreateExtensionsJson(profilePath, xpiDest);
    }
    
    // Write profiles.ini (simple format - no Install section needed for single-install users)
    std::wofstream profilesIni(profilesIniPath);
    if (profilesIni.is_open()) {
        profilesIni << L"[Profile0]" << std::endl;
        profilesIni << L"Name=TabMail" << std::endl;
        profilesIni << L"IsRelative=1" << std::endl;
        profilesIni << L"Path=Profiles/" << profileFolderName << std::endl;
        profilesIni << L"Default=1" << std::endl;
        profilesIni << std::endl;
        profilesIni << L"[General]" << std::endl;
        profilesIni << L"StartWithLastProfile=1" << std::endl;
        profilesIni << L"Version=2" << std::endl;
        profilesIni.close();
    }
    
    // Note: We don't create installs.ini - it's only needed for multi-TB-install scenarios
}

// Parse profiles.ini and inject XPI into each profile
void InjectXpiToProfiles() {
    std::wstring appData = GetAppDataPath();
    if (appData.empty()) return;
    
    std::wstring exeDir = GetExeDirectory();
    if (exeDir.empty()) return;
    
    std::wstring tbDir = appData + L"\\Thunderbird";
    std::wstring profilesIniPath = tbDir + L"\\profiles.ini";
    std::wstring xpiSource = exeDir + L"\\" + XPI_FILENAME;
    std::wstring flagFile = exeDir + L"\\" + INJECTION_FLAG;
    
    // Check if injection already done
    if (GetFileAttributesW(flagFile.c_str()) != INVALID_FILE_ATTRIBUTES) {
        return; // Already injected
    }
    
    // Check if XPI exists, download from CDN if not
    if (GetFileAttributesW(xpiSource.c_str()) == INVALID_FILE_ATTRIBUTES) {
        // Try to download from CDN
        if (!DownloadXpiFromCdn(xpiSource)) {
            return; // Download failed, can't inject
        }
    }
    
    // First, try to seed a profile if none exist
    SeedTabMailProfile(tbDir, xpiSource);
    
    // Check if profiles.ini exists now
    if (GetFileAttributesW(profilesIniPath.c_str()) == INVALID_FILE_ATTRIBUTES) {
        return; // No profiles yet (seeding may have failed)
    }
    
    // Read profiles.ini
    std::wifstream iniFile(profilesIniPath);
    if (!iniFile.is_open()) return;
    
    std::wstring line;
    std::wstring currentPath;
    bool isRelative = true;
    bool inProfile = false;
    
    auto processProfile = [&]() {
        if (currentPath.empty()) return;
        
        std::wstring profilePath;
        if (isRelative) {
            profilePath = tbDir + L"\\" + currentPath;
        } else {
            profilePath = currentPath;
        }
        
        std::wstring extensionsDir = profilePath + L"\\extensions";
        std::wstring xpiDest = extensionsDir + L"\\" + ADDON_ID + L".xpi";
        
        // Create extensions directory if needed
        CreateDirectoryW(extensionsDir.c_str(), NULL);
        
        // Copy XPI if not already present
        if (GetFileAttributesW(xpiDest.c_str()) == INVALID_FILE_ATTRIBUTES) {
            CopyFileW(xpiSource.c_str(), xpiDest.c_str(), FALSE);
        }
        
        // Always ensure addon is activated in extensions.json
        CreateExtensionsJson(profilePath, xpiDest);
    };
    
    while (std::getline(iniFile, line)) {
        // Trim whitespace
        size_t start = line.find_first_not_of(L" \t\r\n");
        size_t end = line.find_last_not_of(L" \t\r\n");
        if (start == std::wstring::npos) continue;
        line = line.substr(start, end - start + 1);
        
        // Check for profile section
        if (line.length() > 8 && line.substr(0, 8) == L"[Profile") {
            // Process previous profile
            processProfile();
            
            // Reset for new profile
            inProfile = true;
            isRelative = true;
            currentPath.clear();
        } else if (inProfile) {
            if (line.length() > 5 && line.substr(0, 5) == L"Path=") {
                currentPath = line.substr(5);
            } else if (line == L"IsRelative=0") {
                isRelative = false;
            }
        }
    }
    
    // Process last profile
    processProfile();
    
    iniFile.close();
    
    // Create flag file to mark injection complete
    std::wofstream flag(flagFile);
    flag << L"1";
    flag.close();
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

void LaunchThunderbird(const std::wstring& tbPath, const std::wstring& args) {
    std::wstring commandLine = L"\"" + tbPath + L"\" " + args;
    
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

std::wstring ProcessArgument(const std::wstring& arg) {
    // Handle mailto: URLs
    if (arg.find(L"mailto:") == 0) {
        return L"--compose \"" + arg + L"\"";
    }
    
    // Handle calendar URLs (webcal, webcals)
    if (arg.find(L"webcal:") == 0) {
        std::wstring converted = arg;
        converted.replace(0, 6, L"http:");
        return L"\"" + converted + L"\"";
    }
    if (arg.find(L"webcals:") == 0) {
        std::wstring converted = arg;
        converted.replace(0, 7, L"https:");
        return L"\"" + converted + L"\"";
    }
    
    // Handle feed URLs (feed, rss)
    if (arg.find(L"feed:") == 0 || arg.find(L"rss:") == 0) {
        return L"\"" + arg + L"\"";
    }
    
    // Handle files (.eml, .msg, .ics, .xml)
    if (arg.find(L".eml") != std::wstring::npos ||
        arg.find(L".msg") != std::wstring::npos ||
        arg.find(L".ics") != std::wstring::npos ||
        arg.find(L".xml") != std::wstring::npos) {
        return L"\"" + arg + L"\"";
    }
    
    // Fallback: pass as-is (quoted)
    return L"\"" + arg + L"\"";
}

// Check if Thunderbird is installed
bool IsThunderbirdInstalled() {
    std::wstring tbPath = GetThunderbirdPath();
    DWORD attrs = GetFileAttributesW(tbPath.c_str());
    return (attrs != INVALID_FILE_ATTRIBUTES && !(attrs & FILE_ATTRIBUTE_DIRECTORY));
}

// Check if TabMail addon is installed in at least one profile
bool IsAddonInstalled() {
    std::wstring appData = GetAppDataPath();
    if (appData.empty()) return false;
    
    std::wstring tbDir = appData + L"\\Thunderbird";
    std::wstring profilesIniPath = tbDir + L"\\profiles.ini";
    
    // If no profiles.ini, addon not installed
    if (GetFileAttributesW(profilesIniPath.c_str()) == INVALID_FILE_ATTRIBUTES) {
        return false;
    }
    
    // Read profiles.ini and check if any profile has the addon
    std::wifstream iniFile(profilesIniPath);
    if (!iniFile.is_open()) return false;
    
    std::wstring line;
    std::wstring currentPath;
    bool isRelative = true;
    bool inProfile = false;
    
    auto checkProfile = [&]() -> bool {
        if (currentPath.empty()) return false;
        
        std::wstring profilePath;
        if (isRelative) {
            profilePath = tbDir + L"\\" + currentPath;
        } else {
            profilePath = currentPath;
        }
        
        std::wstring xpiPath = profilePath + L"\\extensions\\" + ADDON_ID + L".xpi";
        std::wstring unpackedPath = profilePath + L"\\extensions\\" + ADDON_ID;
        
        // Check for XPI or unpacked addon
        if (GetFileAttributesW(xpiPath.c_str()) != INVALID_FILE_ATTRIBUTES ||
            GetFileAttributesW(unpackedPath.c_str()) != INVALID_FILE_ATTRIBUTES) {
            return true;
        }
        return false;
    };
    
    while (std::getline(iniFile, line)) {
        size_t start = line.find_first_not_of(L" \t\r\n");
        size_t end = line.find_last_not_of(L" \t\r\n");
        if (start == std::wstring::npos) continue;
        line = line.substr(start, end - start + 1);
        
        if (line.length() > 8 && line.substr(0, 8) == L"[Profile") {
            if (checkProfile()) {
                iniFile.close();
                return true;
            }
            inProfile = true;
            isRelative = true;
            currentPath.clear();
        } else if (inProfile) {
            if (line.length() > 5 && line.substr(0, 5) == L"Path=") {
                currentPath = line.substr(5);
            } else if (line == L"IsRelative=0") {
                isRelative = false;
            }
        }
    }
    
    // Check last profile
    if (checkProfile()) {
        iniFile.close();
        return true;
    }
    
    iniFile.close();
    return false;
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

// Show error dialog if addon is not installed
void ShowAddonNotInstalledError() {
    MessageBoxW(NULL,
        L"TabMail addon is not installed in Thunderbird.\n\n"
        L"Please run the TabMail installer to set up the addon,\n"
        L"or install it manually from Thunderbird Add-ons Manager.",
        L"TabMail - Addon Not Found",
        MB_OK | MB_ICONWARNING);
}

// Download and run the TabMail installer
bool DownloadAndRunInstaller() {
    // Get temp directory
    wchar_t tempPath[MAX_PATH];
    GetTempPathW(MAX_PATH, tempPath);
    std::wstring installerPath = std::wstring(tempPath) + L"TabMail-Setup.exe";
    
    // Download installer using PowerShell
    std::wstring psCommand = L"powershell.exe -ExecutionPolicy Bypass -NoProfile -Command \"";
    psCommand += L"$ProgressPreference = 'SilentlyContinue'; ";
    psCommand += L"try { ";
    psCommand += L"Invoke-WebRequest -Uri '";
    psCommand += INSTALLER_URL;
    psCommand += L"' -OutFile '";
    psCommand += installerPath;
    psCommand += L"' -UseBasicParsing; ";
    psCommand += L"if (Test-Path '";
    psCommand += installerPath;
    psCommand += L"') { exit 0 } else { exit 1 } ";
    psCommand += L"} catch { exit 1 }\"";
    
    STARTUPINFOW si = { sizeof(si) };
    si.dwFlags = STARTF_USESHOWWINDOW;
    si.wShowWindow = SW_HIDE;
    PROCESS_INFORMATION pi;
    
    if (!CreateProcessW(NULL, const_cast<LPWSTR>(psCommand.c_str()),
        NULL, NULL, FALSE, CREATE_NO_WINDOW, NULL, NULL, &si, &pi)) {
        return false;
    }
    
    // Wait for download (60 second timeout)
    WaitForSingleObject(pi.hProcess, 60000);
    DWORD exitCode = 1;
    GetExitCodeProcess(pi.hProcess, &exitCode);
    CloseHandle(pi.hProcess);
    CloseHandle(pi.hThread);
    
    if (exitCode != 0) {
        MessageBoxW(NULL,
            L"Failed to download the TabMail installer.\n\n"
            L"Please check your internet connection and try again,\n"
            L"or download manually from tabmail.ai",
            L"TabMail",
            MB_OK | MB_ICONERROR);
        return false;
    }
    
    // Run the installer
    HINSTANCE result = ShellExecuteW(NULL, L"open", installerPath.c_str(), NULL, NULL, SW_SHOWNORMAL);
    if ((intptr_t)result <= 32) {
        MessageBoxW(NULL,
            L"Failed to run the TabMail installer.\n\n"
            L"Please try running it manually from your Downloads folder.",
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
        std::wstring arg = argv[1];
        std::wstring processedArg = ProcessArgument(arg);
        LaunchThunderbird(tbPath, processedArg);
    } else {
        // No arguments - normal launch
        LaunchThunderbird(tbPath, L"");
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
