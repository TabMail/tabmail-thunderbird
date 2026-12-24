/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// confirmedTool.js: a tool that asks before it saves, for the tests of what it saves. Each call is answered with yes,
// as the chat does after the user confirmed the card; test/saveConfirm.test.js covers the card itself.

/** `tool` with a `run` that confirms: the answer of the save, or the tool's own when it did not ask. */
export function confirmedTool(tool, ctx) {
  globalThis.requestAnimationFrame ??= () => 0;
  let calls = 0;
  return {
    ...tool,
    async run(args, options = {}) {
      const answer = await tool.run(args, { callId: `call-${++calls}`, ...options });
      return answer?.fsm ? await ctx.fsmSessions[answer.pid].save() : answer;
    },
  };
}

/** The open card of a call that asked: `card`, and `yes()`, which saves as confirming it does. */
export async function askedBy(tool, ctx, args, options = {}) {
  globalThis.requestAnimationFrame ??= () => 0;
  const answer = await tool.run(args, { callId: 'call-asked', ...options });
  if (!answer?.fsm) throw new Error(`did not ask: ${JSON.stringify(answer)}`);
  const { card, save } = ctx.fsmSessions[answer.pid];
  return { card, yes: save };
}
