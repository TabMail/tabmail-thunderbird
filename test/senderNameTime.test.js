/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The name is taken out of `Name <address>` the same way in the message lists and in a reply's recipients, in time that
// grows with the text's length.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { timed } from './helpers/cpuTime.js';

/** One function of a script. */
function fromSource(file, start, end) {
  const source = readFileSync(resolve(import.meta.dirname, '..', file), 'utf8');
  const from = source.indexOf(start);
  expect(from, `${start} in ${file}`).toBeGreaterThan(-1);
  return new Function(`return (${source.slice(from, source.indexOf(end, from) + end.length).replace(/^const \w+ = /, '').replace(/;$/, '')});`)();
}
const cardName = fromSource('theme/experiments/tmMessageListCardView/tmMessageListCardView.sys.mjs', 'function _stripEmailFromSender', '\n    }');
const tableName = fromSource('theme/experiments/tmMessageListTableView/tmMessageListTableView.sys.mjs', 'function stripEmailFromText_MLTV', '\n    }');
const recipient = fromSource('compose/background.js', 'const toRecipient = ', '\n      };');
const written = fromSource('agent/modules/llm.js', 'function splitNameAndEmail', '\n}');

// The same functions with a blank run of any length spelled out before the address.
const listName = (text) => { const m = text.match(/^([^<]+)\s*<[^>]+>\s*$/); return m ? m[1].trim() : text; };
const person = (text) => {
  const trimmed = text.trim();
  const m = trimmed.match(/^(.*?)\s*<([^<>]+)>\s*$/);
  if (!m) return { name: '', email: trimmed };
  const name = m[1].trim();
  return { name: name.length >= 2 && name.startsWith('"') && name.endsWith('"') ? name.slice(1, -1) : name, email: m[2].trim() };
};

describe('the name in `Name <address>`', () => {
  it('is the same as before', () => {
    const parts = [' ', '  ', '\t', '\n', '\u00a0', '"', '<', '>', '<kim@example.com>', 'Kim', 'kim@example.com', ','];
    let seed = 7;
    const next = (n) => (seed = (seed * 48271) % 2147483647) % n;
    let named = 0;
    for (let i = 0; i < 20000; i++) {
      const text = Array.from({ length: 1 + next(7) }, () => parts[next(parts.length)]).join('');
      if (listName(text) !== text) named++;
      expect(cardName(text), JSON.stringify(text)).toBe(listName(text));
      expect(tableName(text), JSON.stringify(text)).toBe(listName(text.trim()));
      if (text.trim()) expect(recipient(text), JSON.stringify(text)).toEqual(person(text));
      expect(written(text), JSON.stringify(text)).toEqual(person(text));
    }
    expect(named).toBeGreaterThan(500);
  });

  it.each([['card list', cardName], ['table list', tableName], ['reply', recipient], ['written address', written]])(
    'is found in time that grows with the length: %s', (_name, read) => {
      for (const text of [`"a${' '.repeat(100000)}b"@example.com`, `Kim${' '.repeat(100000)}<x`, `Kim ${'<'.repeat(100000)}`, 'a '.repeat(50000)]) {
        const { elapsed } = timed(() => read(text));
        expect(elapsed, text.slice(0, 8)).toBeLessThan(200);
      }
    });
});
