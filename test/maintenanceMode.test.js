/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Whether the API is in maintenance mode, which the popup asks before a sign-in (agent/modules/accessAuth.js): only
// the server's own word turns it on, and one answer serves the next half minute.

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const server = { asked: [], answer: null };
vi.mock('../agent/modules/config.js', () => ({ getBackendUrl: async (endpoint) => `https://${endpoint}.example.com` }));
vi.mock('../agent/modules/utils.js', () => ({ log: () => {} }));
vi.mock('../agent/modules/ownServerFetch.js', () => ({ ownServerFetch: async (url) => { server.asked.push(url); return server.answer(); } }));

const says = (body, ok = true) => () => ({ ok, status: ok ? 200 : 500, json: async () => body });
let isMaintenanceMode;
beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  server.asked = [];
  ({ isMaintenanceMode } = await import('../agent/modules/accessAuth.js'));
});
afterEach(() => vi.useRealTimers());

it.each([
  ['the server says so', says({ block_all_api: true }), true],
  ['the server says it is not', says({ block_all_api: false }), false],
  ['the server says nothing about it', says({}), false],
  ['the server answers with an error', says({ block_all_api: true }, false), false],
  ['the server cannot be reached', () => { throw new TypeError('Failed to fetch'); }, false],
])('when %s', async (_, answer, on) => {
  server.answer = answer;
  expect(await isMaintenanceMode()).toBe(on);
  expect(server.asked).toEqual(['https://whoami.example.com/config/public']);
});

it('asks again only after half a minute', async () => {
  server.answer = says({ block_all_api: true });
  expect(await isMaintenanceMode()).toBe(true);
  server.answer = says({ block_all_api: false });
  vi.advanceTimersByTime(29_999);
  expect(await isMaintenanceMode()).toBe(true);
  expect(server.asked).toHaveLength(1);
  vi.advanceTimersByTime(1);
  expect(await isMaintenanceMode()).toBe(false);
  expect(server.asked).toHaveLength(2);
});
