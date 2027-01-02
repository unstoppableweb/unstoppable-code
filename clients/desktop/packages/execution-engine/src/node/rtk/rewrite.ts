import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { findExecutableOnPath } from '@canopy/core-platform/windows-shells';
import { mkdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { spawn } from 'node:child_process';

const DEFAULT_RTK_TIMEOUT_MS = 2_000;

export interface RtkRewriteOptions {
  rtkBinaryPath: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  commandEnv?: Readonly<NodeJS.ProcessEnv>;
  timeoutMs?: number;
}

function rtkOnPath(env: Readonly<NodeJS.ProcessEnv>): string | null {
  const os = hostOperatingSystem();
  const read = (name: string): string | undefined =>
    os === 'win32'
      ? Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1]
      : env[name];
  const pathExt = read('PATHEXT');
  return findExecutableOnPath('rtk', {
    os,
    pathEnv: read('PATH') ?? '',
    ...(pathExt !== undefined && { pathExt }),
  });
}

async function canRunRewrittenCommand(
  options: RtkRewriteOptions,
): Promise<boolean> {
  if (!options.commandEnv) return true;
  const executable = rtkOnPath(options.commandEnv);
  if (!executable) return false;
  if (isAbsolute(options.rtkBinaryPath))
    return executable === (await realpath(options.rtkBinaryPath));
  return (
    (options.rtkBinaryPath === 'rtk' || options.rtkBinaryPath === 'rtk.exe') &&
    executable === rtkOnPath(options.env ?? process.env)
  );
}

function buildSpawnEnv(
  env: Record<string, string | undefined> | undefined,
): Record<string, string> | undefined {
  if (env === undefined) {
    return undefined;
  }

  const spawnEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') {
      spawnEnv[key] = value;
    }
  }
  return spawnEnv;
}

function trimTrailingNewlines(text: string): string {
  return text.replace(/[\r\n]+$/, '');
}

async function ensureRtkManagedDirs(
  env: Record<string, string | undefined> | undefined,
): Promise<void> {
  const dbPath = env?.RTK_DB_PATH;
  if (typeof dbPath === 'string' && dbPath.length > 0) {
    await mkdir(dirname(dbPath), { recursive: true });
  }

  const teeDir = env?.RTK_TEE_DIR;
  if (typeof teeDir === 'string' && teeDir.length > 0) {
    await mkdir(teeDir, { recursive: true });
  }
}

function terminateChild(child: ReturnType<typeof spawn>): void {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  try {
    child.kill('SIGTERM');
  } catch {
    return;
  }

  const forceKillTimer = setTimeout((): void => {
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }

    try {
      child.kill('SIGKILL');
    } catch {}
  }, 250);

  forceKillTimer.unref();
  child.once('close', (): void => {
    clearTimeout(forceKillTimer);
  });
}

export async function runRtkRewrite(
  command: string,
  options: RtkRewriteOptions,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (signal.aborted || /\bsudo\b/.test(command)) {
    return undefined;
  }

  try {
    if (!(await canRunRewrittenCommand(options))) return undefined;
    await ensureRtkManagedDirs(options.env);
  } catch {
    return undefined;
  }

  if (signal.aborted) {
    return undefined;
  }

  const spawnEnv = buildSpawnEnv(options.env);
  const cwd = isAbsolute(options.rtkBinaryPath) ? options.cwd : undefined;

  const rewriting = new Promise<string | undefined>((resolve) => {
    let settled = false;
    const stdoutChunks: Uint8Array[] = [];
    const timeoutMs = options.timeoutMs ?? DEFAULT_RTK_TIMEOUT_MS;
    const child = spawn(options.rtkBinaryPath, ['rewrite', command], {
      ...(cwd === undefined ? {} : { cwd }),
      ...(spawnEnv ? { env: spawnEnv } : {}),
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: hostOperatingSystem() === 'win32',
    });

    const finish = (value: string | undefined): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutId);
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    };

    const onAbort = (): void => {
      terminateChild(child);
      finish(undefined);
    };

    const timeoutId = setTimeout((): void => {
      terminateChild(child);
      finish(undefined);
    }, timeoutMs);

    signal.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk: Uint8Array): void => {
      stdoutChunks.push(chunk);
    });

    child.once('error', (): void => {
      finish(undefined);
    });

    child.once('close', (code: number | null): void => {
      const stdout = trimTrailingNewlines(
        Buffer.concat(stdoutChunks).toString(),
      );
      if (!stdout) {
        finish(undefined);
        return;
      }

      if (code === 0 || code === 3) {
        finish(stdout);
        return;
      }

      finish(undefined);
    });
  });
  return await rewriting.catch(() => undefined);
}
