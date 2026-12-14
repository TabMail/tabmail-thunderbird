/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The chat window's tool executor (converse.js `onToolExecution`) runs only inside the chat window, so its part of the
// privacy filter's tool round is pinned on its source: it takes the round's recorder from the send function and gives
// it, with the call's model-form arguments for a third party, to every call it runs. Without the recorder a tool that
// cuts a text fails closed; without the forwarded arguments the marketplace search would get restored values.

import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const source = fs.readFileSync(path.resolve(import.meta.dirname, '../chat/modules/converse.js'), 'utf8');

describe('the chat executor passes the tool round on', () => {
  it('takes the round\'s privacy scope as the executor\'s third argument', () => {
    expect(source).toMatch(/const onToolExecution = async \(toolCalls, tokenUsage, round\) => \{/);
  });

  it('gives every call the recorder and its forwarded arguments', () => {
    const calls = [...source.matchAll(/executeToolByName\(name, processedArgs, \{([^}]*)\}\)/g)].map((m) => m[1]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/privacyRound: round,/);
    expect(calls[0]).toMatch(/forwardedArguments: tc\.forwardedArguments,/);
  });

  it('labels the call with the arguments the tool runs with (restored on the device)', () => {
    expect(source).toMatch(/getToolActivityLabel\(name, args\)/);
    expect(source).toMatch(/args = JSON\.parse\(argsJson\);/);
  });
});

// A pending FSM session holds the round its tool ran in (the planner filters on it), and a compose edit a chat tool
// starts gets the round on its options. Both run only in the chat window, so they are pinned on their source.
describe('the round reaches what a chat tool starts', () => {
  it('holds the round on the pending FSM session when a tool returns its marker', () => {
    const marker = source.slice(source.indexOf('if (resultObj && typeof resultObj === "object" && resultObj.fsm) {'));
    expect(marker.slice(0, marker.indexOf('ctx.fsmWaiters[pid] = { resolve };'))).toMatch(/\(ctx\.fsmSessions\[pid\] \|\|= \{\}\)\.privacyRound = round;/);
  });

  it.each(['email_compose', 'email_reply', 'email_forward'])('%s gives its compose edit the round', (tool) => {
    const text = fs.readFileSync(path.resolve(import.meta.dirname, `../chat/tools/${tool}.js`), 'utf8');
    const edits = [...text.matchAll(/runComposeEdit\(\{([^}]*)\}\)/g)].map((m) => m[1]);
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatch(/privacyRound: options\.privacyRound,/);
    expect(text).toMatch(/async function _run\w+\(args = \{\}, options = \{\}\)/);
  });
});
