import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const JEST_RUN_DATA_ROOT_ENV = 'CANOPY_JEST_RUN_DATA_ROOT';

const SOCKET_PATH_LIMIT_BYTES = 103;

const LONGEST_WORKER_SOCKET = join(
  'w99999-9999999',
  'data',
  'runtime',
  '.000000000000',
);

function canonical(directory) {
  try {
    return realpathSync.native(directory);
  } catch {
    return directory;
  }
}

export function createJestRunDataRoot(
  env = process.env,
  temporaryDirectory = tmpdir(),
  platform = process.platform,
) {
  const preferred = canonical(temporaryDirectory);
  const fits =
    platform === 'win32' ||
    Buffer.byteLength(
      join(preferred, 'canopy-jest-XXXXXX', LONGEST_WORKER_SOCKET),
    ) <= SOCKET_PATH_LIMIT_BYTES;
  const root = mkdtempSync(
    join(fits ? preferred : canonical('/tmp'), 'canopy-jest-'),
  );
  env[JEST_RUN_DATA_ROOT_ENV] = root;
  return root;
}

function makeWritable(directory) {
  try {
    chmodSync(directory, 0o700);
    for (const entry of readdirSync(directory, { withFileTypes: true }))
      if (entry.isDirectory()) makeWritable(join(directory, entry.name));
  } catch {}
}

export function removeJestRunDataRoot(root, env = process.env) {
  if (env[JEST_RUN_DATA_ROOT_ENV] === root) delete env[JEST_RUN_DATA_ROOT_ENV];
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    makeWritable(root);
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
