/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// taskChainStandIn.js - for a test that stands in for `sendChat` while it runs the scheduled task: the run's privacy
// chain and its round step, standing in as no filter at all. The chain hands each record back as it is, and the round
// step runs the executor on the calls as given. test/scheduledTaskPrivacy.test.js runs the real ones.

/** A chain whose `handBack` returns the record it is given. */
export function sendChatLoop() {
  return { handBack: (message) => message };
}

/** The round's calls run by the executor, with no round scope. */
export async function executedToolRound(toolCalls, tokenUsage, onToolExecution) {
  return onToolExecution(toolCalls, tokenUsage, null);
}

/** The run's settings: none of the user's own. */
export async function requestSettings() {
  return { webSearchEnabled: false, byok: null };
}
