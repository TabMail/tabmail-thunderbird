/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A log line names the host only: a URL's path and query can carry what the user asked about.
export function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return "(not a URL)";
  }
}
