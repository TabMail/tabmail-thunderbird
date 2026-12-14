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
  it('takes the recorder as the executor\'s third argument', () => {
    expect(source).toMatch(/const onToolExecution = async \(toolCalls, tokenUsage, recorder\) => \{/);
  });

  it('gives every call the recorder and its forwarded arguments', () => {
    const calls = [...source.matchAll(/executeToolByName\(name, processedArgs, \{([^}]*)\}\)/g)].map((m) => m[1]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/privacyRound: recorder,/);
    expect(calls[0]).toMatch(/forwardedArguments: tc\.forwardedArguments,/);
  });

  it('labels the call with the arguments the tool runs with (restored on the device)', () => {
    expect(source).toMatch(/getToolActivityLabel\(name, args\)/);
    expect(source).toMatch(/args = JSON\.parse\(argsJson\);/);
  });
});
