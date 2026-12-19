/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A template's name is the user's text: template_toggle logs the template's id, and its result names the template.

import { describe, expect, it, vi } from 'vitest';

vi.mock('../agent/modules/utils.js', () => ({ log: vi.fn() }));
vi.mock('../agent/modules/templateManager.js', () => ({
  getTemplate: vi.fn(async (id) => ({ id, name: 'Quillfeather follow-up', enabled: true })),
  updateTemplate: vi.fn(async (id, updates) => ({ id, name: 'Quillfeather follow-up', ...updates })),
}));

const { log } = await import('../agent/modules/utils.js');
const { run } = await import('../chat/tools/template_toggle.js');

describe('template_toggle', () => {
  it.each([
    ['a change', false, 'tpl-1 → enabled=false'],
    ['no change', true, null],
  ])('logs no template name on %s', async (_name, enabled, line) => {
    log.mockClear();
    const result = await run({ template_id: 'tpl-1', enabled });

    // Non-vacuous: the name reaches the model, and the change was logged by the template's id.
    expect(result).toMatchObject({ ok: true, template_name: 'Quillfeather follow-up' });
    const logged = log.mock.calls.map(([message]) => String(message));
    if (line) expect(logged.some((message) => message.includes(line))).toBe(true);
    expect(logged.filter((message) => /quillfeather/i.test(message))).toEqual([]);
  });
});
