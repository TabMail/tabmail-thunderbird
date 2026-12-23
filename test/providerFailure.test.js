/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// #576: the provider's own words, read from the error body the backend passes on (cut at 500 characters).

import { describe, expect, it } from 'vitest';
import { providerFailure } from '../chat/modules/providerFailure.js';

const GENERAL = "Your AI provider couldn't answer this request.";
const shown = (error_detail) => providerFailure({ assistant: null, error_code: 'byok_other', error_detail }).shown;

describe("a provider's refusal", () => {
  it.each([
    ['an OpenAI body', JSON.stringify({ error: { message: 'Synthetic reason.', type: 'invalid_request_error' } }), 'Synthetic reason.'],
    ['an Anthropic body', JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'Synthetic reason.' } }), 'Synthetic reason.'],
    ['a Google body, a list', JSON.stringify([{ error: { code: 400, message: 'Synthetic reason.', details: [{ message: 'Another.' }] } }], null, 2), 'Synthetic reason.'],
    ['a body on one line with a second message', '{"error":{"message":"Synthetic reason.","details":[{"message":"Another."}]}}', 'Synthetic reason.'],
    ['a body cut after the message', '{"error":{"message":"Synthetic reason.","details":[{"quota… [truncated]', 'Synthetic reason.'],
    ['quotes, a line break and a letter written as an escape', '{"message":"The \\"small\\" model\\nis \\u0061way."}', 'The "small" model\nis away.'],
    ['plain text', ' upstream status 418 ', 'upstream status 418'],
    ['a body cut inside the message', '{"error":{"message":"Synthetic rea… [truncated]', '{"error":{"message":"Synthetic rea… [truncated]'],
    ['a message that is not valid JSON text', '{"message":"bad \\x escape"}', '{"message":"bad \\x escape"}'],
  ])('is shown from %s', (_name, detail, reason) => {
    expect(shown(detail)).toBe(`${GENERAL} It said: ${reason}`);
  });

  it.each([[undefined], [null], [''], ['{"message":""}']])('without a reason (%j) is said without one', (detail) => {
    expect(shown(detail)).toBe(GENERAL);
  });

  it('is none for an answer with text, an answer without a code, or no answer', () => {
    for (const resp of [{ assistant: 'Hi', error_code: 'byok_other' }, { assistant: null }, null, undefined]) expect(providerFailure(resp)).toBeNull();
  });

  it('can recover only when the provider was down', () => {
    const codes = ['byok_provider_down', 'byok_key_rejected', 'byok_rate_limited', 'byok_other'];
    expect(codes.filter((error_code) => providerFailure({ error_code }).mayRecover)).toEqual(['byok_provider_down']);
  });
});
