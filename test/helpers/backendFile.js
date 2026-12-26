/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const CHECKOUT = path.resolve(import.meta.dirname, '../..');

/**
 * The path of a file of the backend, whose checkout (`tabmail-backend`) is beside this one, or,
 * when this one is a git worktree kept elsewhere, beside the repository's own checkout.
 */
export function backendFile(file) {
  const besides = [CHECKOUT];
  try {
    const gitDir = execFileSync('git', ['-C', CHECKOUT, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    besides.push(path.dirname(gitDir.trim()));
  } catch { /* Not a git checkout: only the folder beside it. */ }
  const backend = besides.map((checkout) => path.join(path.dirname(checkout), 'tabmail-backend')).find((folder) => fs.existsSync(folder));
  if (!backend) throw new Error('This test reads the backend: it needs a tabmail-backend checkout beside this one.');
  return path.join(backend, file);
}
