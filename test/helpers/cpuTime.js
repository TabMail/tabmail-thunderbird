/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * Starts counting the CPU time this thread spends; the function returned gives it so far, in milliseconds. A bound on
 * the work code does is checked with it: a clock also counts the time a busy machine gives to other processes.
 */
export function cpuTimer() {
  const started = process.threadCpuUsage();
  return () => {
    const spent = process.threadCpuUsage(started);
    return (spent.user + spent.system) / 1000;
  };
}

/** `run()`'s result and the CPU time it took, in milliseconds. */
export function timed(run) {
  const elapsed = cpuTimer();
  const result = run();
  return { result, elapsed: elapsed() };
}
