/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * Prompts page utility functions
 */

import { scheduleStatusHide } from "../../agent/modules/statusLine.js";
import { log } from "../../agent/modules/utils.js";

/**
 * Auto-grow textarea to fit content
 */
export function autoGrowTextarea(textarea) {
    // Reset height to recalculate
    textarea.style.height = "auto";
    // Set to scrollHeight + 2px to ensure there's always room for one more line
    textarea.style.height = `${textarea.scrollHeight + 2}px`;
}

/**
 * Show status message
 */
export function showStatus(message, isError = false) {
    const statusEl = document.getElementById("status-message");
    if (!statusEl) return;
    
    statusEl.textContent = message;
    statusEl.className = isError ? "error" : "success";
    statusEl.style.display = "block";

    scheduleStatusHide(statusEl, () => {
        statusEl.style.display = "none";
    });
}

/**
 * Turns `entries` on or off as `stored` says, the stored map of reminders and tasks ({hash: {enabled, ts}}; one not in
 * it is on), and shows it on their rows in `list`. The rows stay in place, and an entry already so is left alone: its
 * checkbox may hold a click still being saved. `title` is a checkbox's title when its entry is on or off.
 */
export function showOnOff(entries, list, stored, title) {
    const isOn = (hash) => stored[hash]?.enabled !== false;
    const changed = entries.filter((entry) => (entry.enabled !== false) !== isOn(entry.hash));
    for (const entry of changed) entry.enabled = isOn(entry.hash);
    const hashes = new Set(changed.map((entry) => entry.hash));
    for (const row of list.querySelectorAll("[data-hash]")) {
        const { hash } = row.dataset;
        if (!hashes.has(hash)) continue;
        row.classList.toggle("disabled", !isOn(hash));
        const checkbox = row.querySelector("input");
        checkbox.checked = isOn(hash);
        checkbox.title = title(isOn(hash));
    }
}

/**
 * Flash button with color feedback
 */
export function flashButton(button, color = null) {
    if (!button) return;
    
    // Store original styles
    const originalBackground = button.style.background;
    const originalBorder = button.style.border;
    
    // Apply flash based on color
    if (color === "red") {
        button.classList.add("btn-flash-red");
    } else if (color === "blue") {
        button.classList.add("btn-flash-blue");
    } else if (color === "green") {
        button.classList.add("btn-flash-green");
    } else {
        button.classList.add("btn-flash-blue");
    }
    
    // Remove class after animation
    setTimeout(() => {
        button.classList.remove("btn-flash-red", "btn-flash-blue", "btn-flash-green");
        button.style.background = originalBackground;
        button.style.border = originalBorder;
    }, 600);
}

/**
 * Flash element border with color
 */
export function flashBorder(element, color = "blue") {
    if (!element) return;
    
    // Get CSS variable for the color
    let flashClass;
    if (color === "red") {
        flashClass = "border-flash-red";
    } else if (color === "green") {
        flashClass = "border-flash-green";
    } else {
        flashClass = "border-flash-blue";
    }
    
    // Store original outline
    const originalOutline = element.style.outline;
    const originalOutlineOffset = element.style.outlineOffset;
    
    // Apply flash class
    element.classList.add(flashClass);
    
    // Remove after animation
    setTimeout(() => {
        element.classList.remove(flashClass);
        element.style.outline = originalOutline;
        element.style.outlineOffset = originalOutlineOffset;
    }, 600);
}

