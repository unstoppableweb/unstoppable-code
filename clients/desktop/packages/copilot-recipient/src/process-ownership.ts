import { execFile } from 'node:child_process';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';

const WINDOWS_PROCESS_INSPECTION_TIMEOUT_MS = 5000;
const WINDOWS_PROCESS_KILL_TIMEOUT_MS = 3000;

function startCommand<T>(
  start: () => T,
  callback: (error: Error, output: string) => void,
): T | undefined {
  try {
    return start();
  } catch (error) {
    callback(
      error instanceof Error ? error : new Error('Command could not start.'),
      '',
    );
    return undefined;
  }
}

function failure(message: string, cause: Error): Error {
  const error = new Error(message);
  Object.defineProperty(error, 'cause', {
    value: cause,
    configurable: true,
    writable: true,
  });
  return error;
}

const errno = (value: unknown): string | undefined => {
  if (!value || typeof value !== 'object') return undefined;
  if ('code' in value && typeof value.code === 'string')
    return 'syscall' in value && typeof value.syscall === 'string'
      ? `${value.syscall} ${value.code}`
      : value.code;
  return 'signal' in value && typeof value.signal === 'string'
    ? value.signal
    : undefined;
};

export function describeCopilotProcessFailure(
  error: unknown,
): string | undefined {
  return (
    errno(error) ??
    (error && typeof error === 'object' && 'cause' in error
      ? errno(error.cause)
      : undefined)
  );
}

export async function withCopilotCleanupDeadline<T>(
  operation: Promise<T>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('Copilot process cleanup did not finish.')),
          1500,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface ProcessIdentity {
  pid: number;
  parent: number;
  group: number;
  started: string;
}

function processes(): Promise<ProcessIdentity[]> {
  if (hostOperatingSystem() === 'win32') {
    return new Promise((resolve, reject) => {
      const settle = (error: Error | null, output: string): void => {
        if (error) {
          reject(
            failure('Copilot process ownership could not be inspected.', error),
          );
          return;
        }
        resolve(
          output.split('\n').flatMap((line) => {
            const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
            return match
              ? [
                  {
                    pid: Number(match[1]),
                    parent: Number(match[2]),
                    group: 0,
                    started: match[3],
                  },
                ]
              : [];
          }),
        );
      };
      startCommand(
        () =>
          execFile(
            'powershell.exe',
            [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              "$ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process | ForEach-Object { if ($_.CreationDate) { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $_.CreationDate.ToUniversalTime().ToString('yyyyMMddHHmmssffffff', [Globalization.CultureInfo]::InvariantCulture) } }",
            ],
            {
              windowsHide: true,
              timeout: WINDOWS_PROCESS_INSPECTION_TIMEOUT_MS,
              maxBuffer: 4 * 1024 * 1024,
              encoding: 'utf8',
            },
            settle,
          ),
        settle,
      );
    });
  }
  return new Promise((resolve, reject) => {
    const settle = (error: Error | null, output: string): void => {
      if (error) {
        reject(
          failure('Copilot process ownership could not be inspected.', error),
        );
        return;
      }
      resolve(
        output.split('\n').flatMap((line) => {
          const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
          return match
            ? [
                {
                  pid: Number(match[1]),
                  parent: Number(match[2]),
                  group: Number(match[3]),
                  started: match[4],
                },
              ]
            : [];
        }),
      );
    };
    startCommand(
      () =>
        execFile(
          '/bin/ps',
          ['-axo', 'pid=,ppid=,pgid=,lstart='],
          {
            timeout: 2000,
            maxBuffer: 4 * 1024 * 1024,
            encoding: 'utf8',
            env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
          },
          settle,
        ),
      settle,
    );
  });
}

export async function snapshotCopilotDescendants(
  pid: number,
  includeRoot = false,
): Promise<readonly ProcessIdentity[]> {
  const rows = await processes();
  const root = rows.find((row) => row.pid === pid);
  if (!root) return [];
  const children = new Map<number, ProcessIdentity[]>();
  for (const row of rows)
    children.set(row.parent, [...(children.get(row.parent) ?? []), row]);
  const found: ProcessIdentity[] = includeRoot ? [root] : [];
  const queue = [pid];
  const seen = new Set(queue);
  const parentStarts = new Map([[pid, root.started]]);
  for (let index = 0; index < queue.length; index++) {
    for (const child of children.get(queue[index]) ?? []) {
      if (seen.has(child.pid)) continue;
      const parentStarted = parentStarts.get(queue[index]);
      if (
        hostOperatingSystem() === 'win32' &&
        (!parentStarted || child.started < parentStarted)
      )
        continue;
      seen.add(child.pid);
      parentStarts.set(child.pid, child.started);
      queue.push(child.pid);
      found.push(child);
    }
  }
  return found;
}

export async function terminateCopilotDescendants(
  owned: readonly ProcessIdentity[],
): Promise<void> {
  if (!owned.length) return;
  if (hostOperatingSystem() === 'win32') {
    const identities = [...owned].reverse().map((row) => {
      if (
        !Number.isSafeInteger(row.pid) ||
        row.pid <= 0 ||
        !/^\d+$/.test(row.started)
      )
        throw new Error('Copilot process ownership is invalid.');
      return `@{Id=${row.pid};Started='${row.started}'}`;
    });
    const script = `$ErrorActionPreference = 'Stop'; foreach ($identity in @(${identities.join(',')})) { $p = Get-Process -Id $identity.Id -ErrorAction SilentlyContinue; if ($p) { try { try { $null = $p.Handle; $started = $p.StartTime.ToUniversalTime().ToString('yyyyMMddHHmmssffffff', [Globalization.CultureInfo]::InvariantCulture) } catch { $started = $null }; if ($started -eq $identity.Started -and !$p.HasExited) { try { $p.Kill() } catch { if (!$p.WaitForExit(500)) { throw } } } } finally { $p.Dispose() } } }; exit 0\n`;
    await new Promise<void>((resolve, reject) => {
      const settle = (error: Error | null): void =>
        error
          ? reject(failure('Copilot process termination failed.', error))
          : resolve();
      const command = startCommand(
        () =>
          execFile(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-Command', '-'],
            { windowsHide: true, timeout: WINDOWS_PROCESS_KILL_TIMEOUT_MS },
            settle,
          ),
        settle,
      );
      command?.stdin?.on('error', () => undefined);
      command?.stdin?.end(script);
    });
    return;
  }
  const current = new Map((await processes()).map((row) => [row.pid, row]));
  for (const ownedProcess of [...owned].reverse()) {
    const actual = current.get(ownedProcess.pid);
    if (!actual || actual.started !== ownedProcess.started) continue;
    try {
      process.kill(
        actual.group === actual.pid ? -actual.pid : actual.pid,
        'SIGKILL',
      );
    } catch (error) {
      if (
        !error ||
        typeof error !== 'object' ||
        !('code' in error) ||
        error.code !== 'ESRCH'
      )
        throw error;
    }
  }
}

export async function remainingCopilotProcesses(
  owned: readonly ProcessIdentity[],
): Promise<readonly ProcessIdentity[]> {
  if (!owned.length) return [];
  const rows = new Map(
    (await processes()).map((row) => [row.pid, row.started]),
  );
  return owned.filter((row) => rows.get(row.pid) === row.started);
}
