/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A clock that stands still until the test moves it, for tests about leases, waits in line and retries: with
// a real one, a lease also runs out while a busy machine is slow to reach the test's next line.

import { afterEach, beforeEach, expect, vi } from 'vitest';

/** Real event-loop turns to wait for something before the test fails, far more than any case here needs. */
const TURNS = 5000;

const realSetImmediate = setImmediate;
const turn = () => new Promise((resolve) => { realSetImmediate(resolve); });

/** Stops the clock (`setTimeout` and `Date`) for each test of the file. Devices are started inside the test. */
export function stopTheClock() {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });
}

/** Waits until `check` (which may be async) no longer throws, the clock moving `stepMs` at each try: 0, no
 * time passes. */
export async function until(check, { stepMs = 0 } = {}) {
  for (let i = 0; i < TURNS; i++) {
    try {
      return await check();
    } catch { /* not yet */ }
    if (stepMs > 0) await vi.advanceTimersByTimeAsync(stepMs);
    await turn();
  }
  return check();
}

/** `work`'s result, the clock moving a millisecond at a time until it settles. */
export async function passTime(work) {
  let settled = false;
  const mark = () => { settled = true; };
  work.then(mark, mark);
  await until(() => expect(settled, 'the work ends').toBe(true), { stepMs: 1 });
  return work;
}
