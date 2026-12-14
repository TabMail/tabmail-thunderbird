/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { getSession, signOut } from "../../agent/modules/supabaseAuth.js";
import { $ } from "./dom.js";

/**
 * Updates the UI based on debug mode state.
 * Shows/hides debug-only sections and the debug warning.
 */
export function updateDebugModeUI(isDebugMode) {
  // Get all debug-only elements (sections and other elements with class)
  const debugOnlyElements = document.querySelectorAll(".debug-only");

  debugOnlyElements.forEach((el) => {
    el.style.display = isDebugMode ? "" : "none";
  });

  // Show/hide the debug warning box
  const debugWarning = $("debug-warning");
  if (debugWarning) {
    debugWarning.style.display = isDebugMode ? "block" : "none";
  }

  console.log(
    `[Config] Debug mode UI updated: ${isDebugMode ? "debug" : "simple"} mode`,
  );
}

export async function loadDebugSettings() {
  try {
    const stored = await browser.storage.local.get({
      debugModeDevProject: false,
    });
    const isDebugMode = stored.debugModeDevProject;
    $("debug-mode").checked = isDebugMode;

    // Update UI based on debug mode
    updateDebugModeUI(isDebugMode);
  } catch (e) {
    console.warn("[TMDBG Config] loadDebugSettings failed", e);
  }
}

export async function handleDebugChange(e, getBackendUrl) {
  // Auto-save debug settings checkbox
  if (e.target.id === "debug-mode") {
    const enabled = e.target.checked;
    // Debug mode moves the add-on to the other environment (servers and sign-in project). The session belongs
    // to the project that issued it, so it is signed out first: its tokens never go to the other environment.
    const { debugModeDevProject: debugMode } = await browser.storage.local.get({ debugModeDevProject: false });
    const changed = (debugMode === true) !== enabled;
    if (changed) {
      // signOut reports a failed session write as done, so the stored session is read back.
      if (!(await signOut()) || (await getSession())) {
        e.target.checked = !enabled;
        $("status").textContent = "Could not sign out, so debug mode was not changed.";
        return;
      }
      browser.runtime.sendMessage({ command: "update-icon-auth-state", authState: false }).catch(() => {});
    }
    await browser.storage.local.set({ debugModeDevProject: enabled });

    // Update UI to show/hide debug-only sections
    updateDebugModeUI(enabled);

    // Only show status message when enabling debug mode
    if (enabled) {
      const backendUrl = await getBackendUrl();
      console.log(
        `[TMDBG Config] Debug mode enabled, backend: ${backendUrl}, chat logs: enabled`,
      );
      $("status").textContent = `Debug mode enabled. Backend: ${backendUrl}, Chat logs: enabled. Signed out: sign in again.`;
    } else {
      console.log(`[TMDBG Config] Debug mode disabled`);
      $("status").textContent = changed ? "Signed out: sign in again." : "";
    }
  }
}

