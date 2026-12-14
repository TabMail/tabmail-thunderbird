/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    setupFiles: ['test/setup/privacyEngine.js'],
    // Connected background tests load isolated ES modules with node:vm;
    // --expose-gc lets a test check that a finished run's state is released.
    poolOptions: { forks: { execArgv: ['--experimental-vm-modules', '--expose-gc'] } },
  },
});
