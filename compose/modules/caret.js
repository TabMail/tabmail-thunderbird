/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

var TabMail = TabMail || {};

Object.assign(TabMail, {
  /**
   * Creates an arrow element pointing to a position.
   * @param {number} position The position the arrow should point to.
   * @param {string} direction The direction ('up', 'down', 'left', 'right').
   * @returns {HTMLElement} The arrow element.
   */
  createArrow(position, direction = "right") {
    const arrow = document.createElement("div");
    arrow.className = "tm-cursor-arrow";
    arrow.dataset.position = position.toString();
    arrow.dataset.direction = direction;
    arrow.style.cssText = `
      position: absolute;
      width: 0;
      height: 0;
      z-index: 10000;
      pointer-events: none;
    `;

    TabMail.log.debug("dom", "Creating arrow with direction:", direction);

    // Create arrow shape based on direction
    const arrowColor = TabMail.config.colors.cursorJump.arrow;
    switch (direction) {
      case "right":
        arrow.style.borderTop = "6px solid transparent";
        arrow.style.borderBottom = "6px solid transparent";
        arrow.style.borderLeft = `8px solid ${arrowColor}`;
        break;
      case "left":
        arrow.style.borderTop = "6px solid transparent";
        arrow.style.borderBottom = "6px solid transparent";
        arrow.style.borderRight = `8px solid ${arrowColor}`;
        break;
      case "up":
        arrow.style.borderLeft = "6px solid transparent";
        arrow.style.borderRight = "6px solid transparent";
        arrow.style.borderBottom = `8px solid ${arrowColor}`;
        break;
      case "down":
        arrow.style.borderLeft = "6px solid transparent";
        arrow.style.borderRight = "6px solid transparent";
        arrow.style.borderTop = `8px solid ${arrowColor}`;
        break;
    }

    TabMail.log.debug("dom", "Arrow styles applied:", {
      borderLeft: arrow.style.borderLeft,
      borderRight: arrow.style.borderRight,
      borderTop: arrow.style.borderTop,
      borderBottom: arrow.style.borderBottom,
    });

    return arrow;
  },

  /**
   * Creates a fake caret element for visual cursor indication.
   * @param {number} position The position where the caret should appear.
   * @returns {HTMLElement} The fake caret element.
   */
  createFakeCaret(position) {
    const caret = document.createElement("div");
    caret.className = "tm-fake-caret";
    caret.dataset.position = position.toString();
    const caretColor = TabMail.config.colors.cursorJump.caret;
    caret.style.cssText = `
      position: absolute;
      width: 2px;
      height: 1.2em;
      background-color: ${caretColor};
      animation: blink 1s infinite;
      z-index: 10000;
      pointer-events: none;
      top: 0;
    `;

    return caret;
  },

  /**
   * Shows or hides an overlay hint prompting the user to press Tab to jump to
   * the suggested cursor position when that position is outside of the current
   * viewport.
   * @param {HTMLElement} editor The compose editor element.
   * @param {HTMLElement} caretEl The fake caret element that marks the suggested position.
   */
  manageJumpOverlay(editor, caretEl) {
    try {
      if (!caretEl || !editor) {
        return;
      }

      const caretRect = caretEl.getBoundingClientRect();
      const viewportHeight = window.innerHeight || document.documentElement.clientHeight;

      const isAbove = caretRect.bottom < 0;
      const isBelow = caretRect.top > viewportHeight;

      // If caret is visible, remove any overlay and return.
      if (!isAbove && !isBelow) {
        TabMail.removeJumpOverlay();
        return;
      }

      let overlay = document.getElementById("tm-jump-overlay");
      if (!overlay) {
        overlay = document.createElement("div");
        overlay.id = "tm-jump-overlay";
        overlay.setAttribute("contenteditable", "false");
        overlay.setAttribute("aria-hidden", "true");
        overlay.setAttribute("role", "presentation");
        overlay.style.cssText = `
          position: fixed;
          left: 50%;
          transform: translateX(-50%);
          padding: 6px 12px;
          background: var(--tm-preview-bg);
          border: 1px solid var(--tm-preview-border);
          color: var(--tm-preview-text);
          font-size: 12px;
          border-radius: 4px;
          z-index: 10000;
          pointer-events: none;
          user-select: none;
          -moz-user-select: none;
        `;
        // Thunderbird saves the whole document, so the words stay in the shadow tree.
        overlay.attachShadow({ mode: "open" });
        document.documentElement.appendChild(overlay);
      }

      const direction = isAbove ? "up" : "down";
      overlay.shadowRoot.textContent = direction === "down" ? "Press Tab to jump ↓" : "Press Tab to jump ↑";

      if (direction === "down") {
        overlay.style.top = "";
        overlay.style.bottom = "16px";
      } else {
        overlay.style.bottom = "";
        overlay.style.top = "16px";
      }
    } catch (err) {
      console.error("[TabMail] manageJumpOverlay error", err);
    }
  },

  /**
   * Removes the jump overlay hint if it exists.
   */
  removeJumpOverlay() {
    const existing = document.getElementById("tm-jump-overlay");
    if (existing) {
      existing.remove();
    }
  },

  /** Only disabled autocomplete needs a persistent bottom control. */
  _composeHintsBannerText() {
    return TabMail.state.autocompleteDisabled ? 'Enable suggestions' : '';
  },

  showComposeHintsBanner() {
    if (!TabMail.state.autocompleteDisabled) {
      TabMail.hideComposeHintsBanner();
      return;
    }
    if (document.getElementById('tm-compose-hints-banner')) return;
    const banner = document.createElement('div');
    banner.id = 'tm-compose-hints-banner';
    banner.setAttribute('data-tabmail-ui', '');
    banner.contentEditable = 'false';
    banner.style.cssText = 'position:fixed;bottom:0;left:0;right:0;padding:4px 12px;text-align:center;z-index:10000;pointer-events:none';
    const button = document.createElement('button');
    button.type = 'button';
    const key = document.createElement('kbd');
    key.textContent = '⇧Esc';
    key.setAttribute('aria-hidden', 'true');
    button.append(key, document.createTextNode(` ${TabMail._composeHintsBannerText()}`));
    button.setAttribute('aria-label', 'Enable suggestions');
    button.setAttribute('aria-keyshortcuts', 'Shift+Escape');
    button.title = 'Enable suggestions (Shift+Esc)';
    button.style.cssText = 'pointer-events:auto;cursor:pointer;padding:3px 12px;border-radius:999px;background:var(--tm-preview-bg);border:1px solid var(--tm-preview-border);color:var(--tm-preview-context);font:11px/1.4 system-ui';
    button.addEventListener('mousedown', event => event.preventDefault());
    button.addEventListener('click', () => TabMail.setAutocompleteEnabled(true));
    banner.attachShadow({mode: 'open'}).appendChild(button);
    // Thunderbird serializes the document, so UI text must stay in shadow DOM.
    document.documentElement.appendChild(banner);
  },

  /**
   * Hides the compose keyboard hints banner (e.g., when setting is disabled).
   */
  hideComposeHintsBanner() {
    try {
      const existing = document.getElementById("tm-compose-hints-banner");
      if (existing) {
        existing.remove();
      }
    } catch (err) {
      console.error("[TabMail] hideComposeHintsBanner error:", err);
    }
  },
});
