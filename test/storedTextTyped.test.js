/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A line the user types into the knowledge base or the rules is stored as stored AI text is: each value the field
// already holds as an id gets that id back, each value the send-time detection finds becomes this account's id with
// its entry, and a value with no cue stays as typed. The bundled engine is the test setup's (a fixed account key).

import { describe, expect, it, vi } from 'vitest';

vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn(), normalizeUnicode: (text) => (typeof text === 'string' ? text.normalize('NFKC') : text) }));
vi.mock('../agent/modules/config.js', () => ({ SETTINGS: { debugMode: false, logFolder: 'logs' } }));

const { bundledEngine } = await import('../agent/modules/privacyLoop.js');
const { PrivacyFilterError } = await import('../agent/modules/privacyFilter/config.js');
const { encodedText, encodedTyped } = await import('../agent/modules/storedText.js');

/** An entry minted under another key (a peer's, or this device's before it adopted the account key): its id is not the
 * one this account's key gives the same value. */
const HELD = { kind: 'CODE', id: 'q7r8s9t0vw', value: '777111' };
const HELD_TEXT = 'Bank code [CODE_q7r8s9t0vw].';

const decode = async (stored) => (await bundledEngine()).decode(stored.text, stored.values);

describe('encodedTyped: a typed line as it is stored', () => {
  it('stores a cued code as its id with one entry, and decodes back to the typed line', async () => {
    const typed = 'My verification code is 482913 for the bank.';
    const stored = await encodedTyped(typed, '', []);
    expect(stored.text).not.toContain('482913');
    expect(stored.text).toMatch(/^My verification code is \[CODE_[0-9a-z]{10}\] for the bank\.$/);
    expect(stored.values).toEqual([{ kind: 'CODE', id: stored.text.match(/\[CODE_([0-9a-z]{10})\]/)[1], value: '482913' }]);
    expect(await decode(stored)).toBe(typed);
  });

  it('gives a value the field holds under an id from another key that same id back, cue or none', async () => {
    for (const typed of ['remember 777111', 'Bank code 777111 again']) {
      const stored = await encodedTyped(typed, HELD_TEXT, [HELD]);
      expect(stored.text).toBe(typed.replace('777111', '[CODE_q7r8s9t0vw]'));
      expect(stored.values).toEqual([HELD]);
    }
  });

  it('matches a held value only whole, never inside a longer word or number', async () => {
    const stored = await encodedTyped('ref 1777111 and x777111y', HELD_TEXT, [HELD]);
    expect(stored.text).toBe('ref 1777111 and x777111y');
    expect(stored.values).toEqual([]);
  });

  it('gives the longest held value its id where a shorter one stands inside it', async () => {
    const LONG = { kind: 'PASSWORD', id: 'a1b2c3d4e5', value: '777111 blue' };
    const stored = await encodedTyped('keys 777111 blue', `${HELD_TEXT} Key [PASSWORD_a1b2c3d4e5].`, [HELD, LONG]);
    expect(stored.text).toBe('keys [PASSWORD_a1b2c3d4e5]');
    expect(stored.values).toEqual([LONG]);
  });

  it('writes a held link with the site its token carries in the field', async () => {
    const LINK = { kind: 'LINK', id: 'b2c3d4e5f6', value: 'https://example.com/u?t=Zx81Qp' };
    const stored = await encodedTyped(`open ${LINK.value} later`, 'Unsubscribe at [LINK_b2c3d4e5f6 example.com].', [LINK]);
    expect(stored.text).toBe('open [LINK_b2c3d4e5f6 example.com] later');
    expect(stored.values).toEqual([LINK]);
  });

  it('leaves a held value inside a link the filter hides to that link, so the line decodes back exactly', async () => {
    const typed = 'open https://example.com/open?code=777111 now';
    const stored = await encodedTyped(typed, HELD_TEXT, [HELD]);
    expect(stored.text).toMatch(/^open \[LINK_[0-9a-z]{10} example\.com\] now$/);
    expect(stored.values).toEqual([{ kind: 'LINK', id: stored.text.match(/\[LINK_([0-9a-z]{10}) /)[1], value: 'https://example.com/open?code=777111' }]);
    expect(await decode(stored)).toBe(typed);
  });

  it('leaves a held value that a longer detected secret runs past to that secret, so no part of it is stored bare', async () => {
    const PASSWORD = { kind: 'PASSWORD', id: 'q7r8s9t0vw', value: '7Kx9mQ2p' };
    const typed = 'New password: 7Kx9mQ2p!Zr4';
    const stored = await encodedTyped(typed, 'Pw [PASSWORD_q7r8s9t0vw].', [PASSWORD]);
    expect(stored.text).toMatch(/^New password: \[PASSWORD_[0-9a-z]{10}\]$/);
    expect(stored.text).not.toContain('Zr4');
    expect(await decode(stored)).toBe(typed);
    const engine = await bundledEngine();
    const sent = engine.filter.filterTexts([encodedText(stored.text, stored.values)], engine.newContext()).texts[0];
    expect(sent).not.toMatch(/7Kx9mQ2p|Zr4/);
  });

  it('reads cues in the line as typed: a held link holding the cue word does not leave the next code bare', async () => {
    const LINK = { kind: 'LINK', id: 'b2c3d4e5f6', value: 'https://example.com/login?code=Zx81Qp' };
    const typed = `Sign in at ${LINK.value} then use 482193`;
    const stored = await encodedTyped(typed, 'Login at [LINK_b2c3d4e5f6 example.com].', [LINK]);
    expect(stored.text).toMatch(/^Sign in at \[LINK_b2c3d4e5f6 example\.com\] then use \[CODE_[0-9a-z]{10}\]$/);
    expect(stored.values).toEqual([LINK, expect.objectContaining({ kind: 'CODE', value: '482193' })]);
    expect(await decode(stored)).toBe(typed);
    const engine = await bundledEngine();
    const sent = engine.filter.filterTexts([encodedText(stored.text, stored.values)], engine.newContext()).texts[0];
    expect(sent).not.toMatch(/482193|Zx81Qp/);
  });

  it('reads cue distance in the line as typed: a long held value replaced by its id does not bring a code into cue reach', async () => {
    const LONG = { kind: 'PASSWORD', id: 'a1b2c3d4e5', value: 'Tr0ub4dor-and-a-very-long-held-passphrase-that-runs-on-and-on-past-the-cue-window-of-the-detector-x' };
    const typed = `code: ${LONG.value} 482193`;
    const stored = await encodedTyped(typed, 'Key [PASSWORD_a1b2c3d4e5].', [LONG]);
    const engine = await bundledEngine();
    const alone = engine.filter.filterTexts([typed], engine.newContext()).texts[0];
    // The code is hidden exactly when a send of the line as typed hides it.
    expect(stored.text.includes('482193')).toBe(alone.includes('482193'));
    expect(await decode(stored)).toBe(typed);
  });

  it('gives a held value outside a hidden link its id, in the same line as the link', async () => {
    const stored = await encodedTyped('Bank code 777111, open https://example.com/open?code=999 now', HELD_TEXT, [HELD]);
    expect(stored.text).toMatch(/^Bank code \[CODE_q7r8s9t0vw\], open \[LINK_[0-9a-z]{10} example\.com\] now$/);
  });

  it('reads the line as the filter does, so a held value split by a deleted control character gets its id', async () => {
    expect(await encodedTyped('remember 777\u0001111', HELD_TEXT, [HELD])).toEqual({ text: 'remember [CODE_q7r8s9t0vw]', values: [HELD] });
  });

  it('hides a link holding a held value whole, as a send of the line beside the field does', async () => {
    const typed = 'see https://example.com/a/777111 ok';
    const engine = await bundledEngine();
    // Control: alone, the filter keeps this link, held value and all.
    expect(engine.filter.filterTexts([typed], engine.newContext()).texts[0]).toBe(typed);
    const stored = await encodedTyped(typed, HELD_TEXT, [HELD]);
    expect(stored.text).toMatch(/^see \[LINK_[0-9a-z]{10} example\.com\] ok$/);
    expect(stored.values).toEqual([expect.objectContaining({ kind: 'LINK', value: 'https://example.com/a/777111' })]);
    expect(await decode(stored)).toBe(typed);
  });

  it('hides a held value whole, under its held id, when a detection stands inside it', async () => {
    const PASSWORD = { kind: 'PASSWORD', id: 'q7r8s9t0vw', value: 'hunter2!Xk9mQ2pZr4vBn7Tq' };
    const typed = `Guest wifi uses ${PASSWORD.value} too`;
    const engine = await bundledEngine();
    // Control: alone, the filter hides only the run after "!", so the start of the held value is bare.
    expect(engine.filter.filterTexts([typed], engine.newContext()).texts[0]).toContain('hunter2!');
    const stored = await encodedTyped(typed, 'Pw [PASSWORD_q7r8s9t0vw].', [PASSWORD]);
    expect(stored).toEqual({ text: 'Guest wifi uses [PASSWORD_q7r8s9t0vw] too', values: [PASSWORD] });
  });

  it('gives no id to a held entry whose id the field text does not show, and hides its value under a new one', async () => {
    const SHOWN = { kind: 'CODE', id: 'q7r8s9t0vw', value: '777111' };
    const UNSHOWN = { kind: 'CODE', id: 'z9y8x7w6v5', value: '888222' };
    const stored = await encodedTyped('codes 777111 and 888222', HELD_TEXT, [SHOWN, UNSHOWN]);
    expect(stored.text).toMatch(/^codes \[CODE_q7r8s9t0vw\] and \[CODE_[0-9a-z]{10}\]$/);
    expect(stored.text).not.toMatch(/undefined|z9y8x7w6v5|888222/);
    expect(await decode(stored)).toBe('codes 777111 and 888222');
  });

  it('keeps a held value and a newly cued one apart, each with its own entry', async () => {
    const stored = await encodedTyped('Bank code 777111 and new code 555123', HELD_TEXT, [HELD]);
    expect(stored.text).toMatch(/^Bank code \[CODE_q7r8s9t0vw\] and new code \[CODE_[0-9a-z]{10}\]$/);
    expect(stored.values).toHaveLength(2);
    expect(await decode(stored)).toBe('Bank code 777111 and new code 555123');
  });

  it('leaves a line with no cued value as typed, with no entries', async () => {
    expect(await encodedTyped('Lunch with Alex at noon, room 4120.', HELD_TEXT, [HELD])).toEqual({ text: 'Lunch with Alex at noon, room 4120.', values: [] });
  });

  it('is carried by a request as its id, the value never bare', async () => {
    const stored = await encodedTyped('Bank code 777111, new code 555123', HELD_TEXT, [HELD]);
    const engine = await bundledEngine();
    const sent = engine.filter.filterTexts([encodedText(stored.text, stored.values)], engine.newContext()).texts[0];
    expect(sent).toContain('[CODE_q7r8s9t0vw]');
    expect(sent).not.toContain('777111');
    expect(sent).not.toContain('555123');
  });

  it('signed out (no key), stores the line as typed', async () => {
    vi.mocked(bundledEngine).mockRejectedValueOnce(new PrivacyFilterError('noKey'));
    expect(await encodedTyped('My verification code is 482913.', HELD_TEXT, [HELD])).toEqual({ text: 'My verification code is 482913.', values: [] });
  });

  it('fails on any other engine failure, so nothing is saved', async () => {
    vi.mocked(bundledEngine).mockRejectedValueOnce(new Error('config unreadable'));
    await expect(encodedTyped('My verification code is 482913.', '', [])).rejects.toThrow('config unreadable');
  });
});
