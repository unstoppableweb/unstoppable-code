import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SOCKET_PATH_LIMIT_BYTES = 103;

function socketFits(root: string): boolean {
  return (
    Buffer.byteLength(join(root, 'data', 'runtime', '.000000000000')) <=
    SOCKET_PATH_LIMIT_BYTES
  );
}

function canonical(directory: string): string {
  try {
    return realpathSync.native(directory);
  } catch {
    return directory;
  }
}

export function configureJestDataDirIsolation(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  workerId: string = env.JEST_WORKER_ID ?? String(process.pid),
  temporaryDirectory: string = tmpdir(),
  platform: NodeJS.Platform = process.platform,
): string {
  const runRoot = env.CANOPY_JEST_RUN_DATA_ROOT?.trim();
  const root = runRoot
    ? join(runRoot, `w${workerId}-${process.pid}`)
    : standaloneRoot(cwd, workerId, temporaryDirectory, platform);
  if (!env.CANOPY_DATA_DIR?.trim()) {
    env.CANOPY_DATA_DIR = join(root, 'data');
  }
  if (!env.CANOPY_SECURE_DATA_DIR?.trim()) {
    env.CANOPY_SECURE_DATA_DIR = join(root, 'secure');
  }
  return root;
}

function standaloneRoot(
  cwd: string,
  workerId: string,
  temporaryDirectory: string,
  platform: NodeJS.Platform,
): string {
  const name = `canopy-jest-${createHash('sha256')
    .update(`${cwd}\0${process.pid}\0${workerId}`)
    .digest('hex')
    .slice(0, 16)}`;
  const preferred = join(canonical(temporaryDirectory), name);
  return platform === 'win32' || socketFits(preferred)
    ? preferred
    : join(canonical('/tmp'), name);
}

configureJestDataDirIsolation();
