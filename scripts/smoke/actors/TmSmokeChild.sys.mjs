/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The release smoke's window actor, child side. harness.mjs registers it for the add-on's chat page only, so checks
// f and g can drive that page, which runs in the extension process where Marionette's chrome scripts cannot reach.
// The reply text goes back to the harness process only, which prints counts and booleans, never the text.
export class TmSmokeChild extends JSWindowActorChild {
  receiveMessage(msg) {
    const doc = this.document;
    const send = doc.getElementById("send-btn");
    if (msg.name === "state") {
      return { input: !!doc.getElementById("user-input"), send: !!send };
    }
    if (msg.name === "send") {
      const input = doc.getElementById("user-input");
      input.focus();
      input.textContent = msg.data.text;
      input.dispatchEvent(new this.contentWindow.InputEvent("input", { bubbles: true }));
      send.click();
      return true;
    }
    if (msg.name === "replies") {
      // msg.data: { noticeChars }, from the harness's settings (this file runs in Thunderbird, where they cannot be read).
      // Finished when the send button is back in send mode (it is a stop button while the turn runs).
      const busy = !!send && (send.classList.contains("stop-mode") || send.disabled);
      const replies = [...doc.querySelectorAll(".agent-message:not(.tool):not(.loading)")]
        .map((b) => (b.querySelector(".bubble-content") || b).textContent || "");
      // The add-on's own notices (a privacy stop, a lost connection, an error) are system bubbles: app text, not mail.
      const notices = [...doc.querySelectorAll(".system-message")].map((b) => (b.textContent || "").trim().slice(0, msg.data.noticeChars));
      return { busy, replies, notices };
    }
    return null;
  }
}
