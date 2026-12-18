import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, readdir, readFile, stat } from 'node:fs/promises';
import { userInfo } from 'node:os';
import path from 'node:path';
import type {
  UserAccount,
  UserEnvironmentDiagnostic,
  UserEnvironmentIo,
  UserEnvironmentRunRequest,
  UserEnvironmentRunResult,
} from './types';

const ETC_PATHS = '/etc/paths';
const ETC_PATHS_D = '/etc/paths.d';

/** Root-owned and not group/world-writable, so no user can inject an entry. */
async function rootOwned(file: string, directory: boolean): Promise<boolean> {
  try {
    const stats = await lstat(file);
    return (
      (directory ? stats.isDirectory() : stats.isFile()) &&
      stats.uid === 0 &&
      (stats.mode & 0o022) === 0
    );
  } catch {
    return false;
  }
}

async function trustedLines(file: string): Promise<string[]> {
  if (!(await rootOwned(file, false))) return [];
  const text = await readFile(file, 'utf8');
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
}

/** [SEC] path_helper's sources, only from root-owned, non-writable files. */
async function trustedSystemPaths(): Promise<readonly string[] | null> {
  try {
    if (!(await rootOwned(ETC_PATHS, false))) return null;
    const entries = await trustedLines(ETC_PATHS);
    if (await rootOwned(ETC_PATHS_D, true)) {
      const names = (await readdir(ETC_PATHS_D)).sort();
      for (const name of names)
        entries.push(...(await trustedLines(path.join(ETC_PATHS_D, name))));
    }
    return entries;
  } catch {
    return null;
  }
}

function killChild(child: ChildProcess, processGroup: boolean): void {
  try {
    if (processGroup && child.pid !== undefined)
      process.kill(-child.pid, 'SIGKILL');
    else child.kill('SIGKILL');
  } catch {
    // Already gone.
  }
}

/**
 * [SEC] One bounded child: stdin closed (a prompting rc gets EOF), stdout
 * capped, stderr drained and discarded, a hard SIGKILL at the timeout. With
 * `processGroup` it leads its own group and the whole group is killed at the
 * timeout and after exit, so an rc that forks or loops dies with it.
 */
function run(
  request: UserEnvironmentRunRequest,
): Promise<UserEnvironmentRunResult> {
  return new Promise((resolve) => {
    const { signal } = request;
    if (signal?.aborted) {
      resolve({ kind: 'timeout' });
      return;
    }
    let child: ChildProcess;
    try {
      child = spawn(request.file, [...request.args], {
        ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
        env: { ...request.env },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: request.processGroup,
        windowsHide: true,
        shell: false,
      });
    } catch {
      resolve({ kind: 'spawn_failed' });
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (result: UserEnvironmentRunResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    // CAN-10348: the resolver's dispose ends a capture the daemon outlives.
    const onAbort = (): void => {
      killChild(child, request.processGroup);
      finish({ kind: 'timeout' });
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      killChild(child, request.processGroup);
      finish({ kind: 'timeout' });
    }, request.timeoutMs);
    timer.unref();
    child.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > request.maxBytes) {
        killChild(child, request.processGroup);
        finish({ kind: 'too_large' });
        return;
      }
      chunks.push(chunk);
    });
    child.stderr?.resume();
    child.on('error', () => {
      killChild(child, request.processGroup);
      finish({ kind: 'spawn_failed' });
    });
    child.on('close', (code) => {
      if (request.processGroup) killChild(child, true);
      finish({
        kind: 'exit',
        code,
        stdout: Buffer.concat(chunks).toString('utf8'),
      });
    });
  });
}

function account(): UserAccount | null {
  try {
    const info = userInfo();
    return {
      username: info.username,
      shell:
        typeof info.shell === 'string' && info.shell !== '' ? info.shell : null,
      homedir: info.homedir,
    };
  } catch {
    return null;
  }
}

/** The real I/O the daemon binds the resolver to. */
export function createHostUserEnvironmentIo(options: {
  readonly diagnostic: (record: UserEnvironmentDiagnostic) => void;
}): UserEnvironmentIo {
  return {
    now: () => Date.now(),
    wait: (ms) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms).unref();
      }),
    nonce: () => randomBytes(16).toString('hex'),
    account,
    readShells: async () => {
      try {
        return await readFile('/etc/shells', 'utf8');
      } catch (error) {
        // Absent: no list to check. Unreadable: an empty list refuses every shell.
        return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : '';
      }
    },
    isExecutableFile: async (file) => {
      try {
        if (!(await stat(file)).isFile()) return false;
        await access(file, constants.X_OK);
        return true;
      } catch {
        return false;
      }
    },
    trustedSystemPaths,
    run,
    diagnostic: options.diagnostic,
  };
}

/** [SEC] One JSON line on daemon stderr: enums and counts, never values. */
export function writeUserEnvironmentDiagnostic(
  record: UserEnvironmentDiagnostic,
): void {
  try {
    process.stderr.write(`${JSON.stringify(record)}\n`);
  } catch {
    // Diagnostics never fail a probe.
  }
}
