/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// DS-CAPTURE with entries: an edit that carries entries (a typed line encoded, an AI write) commits against the labels
// it showed. A shown bullet deleted since stays deleted, with or without entries: an older screen never brings back a
// newer deletion. A kept bullet gains the entries for the ids standing in it, and a new one is added with its own.

import { describe, expect, it } from 'vitest';
import { commitCapture } from '../agent/modules/bullets.js';

const NAME = '0123456789abcdef';
const WRITER = 'fedcba9876543210';
const CODE = { kind: 'CODE', id: 'a1b2c3d4e5', value: '482193' };
const NEW = { kind: 'CODE', id: 'c3d4e5f6g7', value: '555123' };

const KEPT = { section: '', text: 'Kept [CODE_a1b2c3d4e5].', name: NAME, n: 1, values: [CODE] };
const DELETED = { section: '', text: 'Deleted since.', name: NAME, n: 2 };
const ADDED = 'Added [CODE_c3d4e5f6g7].';

const state = (bullets) => ({ head: [], tail: [], bullets, seen: new Map([[NAME, 2]]) });
const writerLabels = () => {
  let n = 0;
  return { next: () => ({ name: WRITER, n: ++n }) };
};

describe('commitCapture with entries', () => {
  for (const values of [undefined, [CODE, NEW]]) {
    it(`keeps a shown bullet deleted since the capture deleted (entries ${values ? 'given' : 'none'})`, () => {
      const result = [KEPT, DELETED, { section: '', text: ADDED }].map(({ section, text }) => (values ? { section, text, values } : { section, text }));
      const next = commitCapture(state([KEPT]), [KEPT, DELETED], result, writerLabels());
      expect(next.bullets.map((bullet) => bullet.text)).toEqual([KEPT.text, ADDED]);
      expect(next.bullets[0]).toMatchObject({ name: NAME, n: 1, values: [CODE] });
      if (values) expect(next.bullets[1].values).toEqual([NEW]);
    });
  }

  it('gives a kept live bullet the entries for the ids standing in it that it lacked', () => {
    const bare = { section: '', text: 'Bare [CODE_c3d4e5f6g7].', name: NAME, n: 1 };
    const next = commitCapture(state([bare]), [bare], [{ section: '', text: bare.text, values: [CODE, NEW] }], writerLabels());
    expect(next.bullets).toEqual([{ ...bare, values: [NEW] }]);
  });
});
