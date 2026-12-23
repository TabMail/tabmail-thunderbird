/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { $ } from "./dom.js";

export function updatePrivacyOptOutUI(enabled) {
  const warning = $("privacy-opt-out-warning");
  if (warning) {
    warning.style.display = enabled ? "block" : "none";
  }
}

function updateDeviceSyncUI(enabled) {
  const warning = $("privacy-device-sync-warning");
  if (warning) {
    warning.style.display = enabled ? "none" : "block";
  }
}

export async function loadPrivacySettings(getPrivacyOptOutAllAiEnabled, log) {
  try {
    const enabled = await getPrivacyOptOutAllAiEnabled();
    const cb = $("privacy-opt-out-all-ai");
    if (cb) cb.checked = enabled;
    updatePrivacyOptOutUI(enabled);

    const stored = await browser.storage.local.get({ device_sync_auto_enabled: true });
    const syncEnabled = !!stored.device_sync_auto_enabled;
    const syncCb = $("privacy-device-sync");
    if (syncCb) syncCb.checked = syncEnabled;
    updateDeviceSyncUI(syncEnabled);

    log(`[TMDBG Config] Privacy settings loaded: optOutAllAi=${enabled}, deviceSync=${syncEnabled}`);
  } catch (e) {
    log(`[TMDBG Config] loadPrivacySettings failed: ${e}`, "error");
  }
}

export async function handlePrivacyChange(e, setPrivacyOptOutAllAiEnabled) {
  if (e.target.id === "privacy-opt-out-all-ai") {
    const enabled = e.target.checked === true;
    updatePrivacyOptOutUI(enabled);
    const ok = await setPrivacyOptOutAllAiEnabled(enabled);
    if (ok) {
      console.log(
        `[TMDBG Config] Privacy opt-out ${enabled ? "enabled" : "disabled"}`,
      );
      $("status").textContent = enabled
        ? "Privacy opt-out enabled: ALL AI features are disabled."
        : "";
    } else {
      $("status").textContent = "Error saving privacy setting";
    }
  }

  if (e.target.id === "privacy-device-sync") {
    const enabled = e.target.checked === true;
    updateDeviceSyncUI(enabled);
    // What the line says of the choice before is over.
    $("status").textContent = "";
    const result = await browser.runtime.sendMessage({
      command: enabled ? "device-sync-enable" : "device-sync-disable",
    });
    if (!result?.ok) throw new Error(result?.error || "Could not change Device Sync");
    console.log(`[TMDBG Config] Device sync ${enabled ? "enabled" : "disabled"}`);
    // Turning it on answers only once its connection settles: the user may have changed the choice since.
    if (e.target.checked !== enabled) return;
    $("status").textContent = enabled
      ? "Device sync enabled."
      : "Device sync disabled: AI results will not sync between devices.";
  }
}
