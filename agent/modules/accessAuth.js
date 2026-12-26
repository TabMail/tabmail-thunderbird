/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// accessAuth.js – whether the API is in maintenance mode (sign-in is in supabaseAuth.js)
import { getBackendUrl } from "./config.js";
import { log } from "./utils.js";
import { ownServerFetch } from "./ownServerFetch.js";

// Cache for maintenance mode check (avoid repeated requests)
let _maintenanceMode = null;
let _maintenanceModeCheckedAt = 0;
const MAINTENANCE_CACHE_MS = 30000; // Cache for 30 seconds

/**
 * Check if the API is in maintenance mode
 * 
 * @returns {Promise<boolean>} true if maintenance mode is active
 */
export async function isMaintenanceMode() {
  // Use cached value if recent
  if (_maintenanceMode !== null && Date.now() - _maintenanceModeCheckedAt < MAINTENANCE_CACHE_MS) {
    return _maintenanceMode;
  }

  try {
    const baseUrl = await getBackendUrl("whoami");
    const configUrl = `${baseUrl}/config/public`;
    
    const resp = await ownServerFetch(configUrl, {
      method: "GET",
      headers: { "Accept": "application/json" },
    });
    
    if (!resp.ok) {
      log(`[Auth] Maintenance check failed: status=${resp.status}`);
      _maintenanceMode = false;
      _maintenanceModeCheckedAt = Date.now();
      return false;
    }
    
    const data = await resp.json();
    _maintenanceMode = data.block_all_api === true;
    _maintenanceModeCheckedAt = Date.now();
    
    log(`[Auth] Maintenance mode check: ${_maintenanceMode}`);
    return _maintenanceMode;
  } catch (e) {
    log(`[Auth] Maintenance mode check failed: ${e}`);
    _maintenanceMode = false;
    _maintenanceModeCheckedAt = Date.now();
    return false;
  }
}
