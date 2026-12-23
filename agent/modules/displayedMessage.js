/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * Sends `payload` to the scripts in the message shown in a tab, only while that is still the message it was made for.
 * A tab keeps its id from one email to the next, and what is sent can take seconds to make. While the user is
 * switching, Thunderbird answers once the next message is shown.
 *
 * @returns {Promise<boolean>} false when the tab shows something else: nothing was sent
 */
export async function sendToDisplayedMessage(tabId, messageId, payload) {
  const { messages } = await browser.messageDisplay.getDisplayedMessages(tabId);
  // More than one: a reply that just arrived made its row a collapsed thread, or the user selected several.
  if (!messages.some((message) => message.id === messageId)) return false;
  await browser.tabs.sendMessage(tabId, payload);
  return true;
}
