/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <limits.h>
#include <libgen.h>
#include <stdint.h>
#include <stdio.h>
#include <mach-o/dyld.h>

/* The script this stub runs, from <App>/Contents/Resources; given at build
 * time: -DTABMAIL_SCRIPT_NAME="\"launcher.sh\"" for TabMail.app and
 * "uninstall.sh" for Uninstall TabMail.app. */
#ifndef TABMAIL_SCRIPT_NAME
#error "TABMAIL_SCRIPT_NAME must be defined"
#endif

int main(int argc, char *argv[]) {
    char exec_path[PATH_MAX];
    uint32_t size = (uint32_t)sizeof(exec_path);
    if (_NSGetExecutablePath(exec_path, &size) != 0) return 1;

    char resolved[PATH_MAX];
    if (realpath(exec_path, resolved) == NULL) return 1;

    /* resolved = <App>/Contents/MacOS/<exe>; climb two levels to <App>/Contents */
    char a[PATH_MAX];
    strncpy(a, resolved, sizeof(a) - 1); a[sizeof(a) - 1] = '\0';
    char *macos_dir = dirname(a);
    char b[PATH_MAX];
    strncpy(b, macos_dir, sizeof(b) - 1); b[sizeof(b) - 1] = '\0';
    char *contents_dir = dirname(b);

    char script[PATH_MAX];
    snprintf(script, sizeof(script), "%s/Resources/" TABMAIL_SCRIPT_NAME, contents_dir);

    char **new_argv = (char **)malloc(sizeof(char *) * (size_t)(argc + 2));
    if (new_argv == NULL) return 1;
    new_argv[0] = "/bin/bash";
    new_argv[1] = script;
    for (int i = 1; i < argc; i++) new_argv[i + 1] = argv[i];
    new_argv[argc + 1] = NULL;

    execv("/bin/bash", new_argv);
    return 127; /* execv returns only on failure */
}
