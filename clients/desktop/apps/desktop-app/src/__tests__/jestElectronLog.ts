import type { MainLogger } from 'electron-log';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

const JEST_FILE_LOGGING_ENV = 'CANOPY_JEST_FILE_LOGGING';
const JEST_LOG_DIR_ENV = 'CANOPY_JEST_LOG_DIR';

function safePathSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, '_');
}

export function configureJestElectronLog(
  log: MainLogger,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  workerId: string = env.JEST_WORKER_ID ?? String(process.pid),
): string | null {
  if (env[JEST_FILE_LOGGING_ENV] !== '1') {
    log.transports.file.level = false;
    return null;
  }

  const worktreeHash = createHash('sha256')
    .update(resolve(cwd))
    .digest('hex')
    .slice(0, 12);
  const requestedBaseDirectory = env[JEST_LOG_DIR_ENV]?.trim();
  const baseDirectory = requestedBaseDirectory
    ? resolve(cwd, requestedBaseDirectory)
    : join(
        tmpdir(),
        'canopy-jest-logs',
        `${safePathSegment(basename(cwd))}-${worktreeHash}`,
      );
  const logPath = join(
    baseDirectory,
    `worker-${safePathSegment(workerId)}`,
    'main.log',
  );

  log.transports.file.resolvePathFn = (): string => logPath;
  log.transports.file.level = 'silly';
  return logPath;
}

const log = jest.requireActual<MainLogger>('electron-log/src/main/index.js');
configureJestElectronLog(log);

export default log;
