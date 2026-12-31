import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';

export function startWindowsProcessTreeKill(
  pid: number,
  force: boolean,
  onFailure: () => void,
): void {
  const args = ['/pid', String(pid), '/t'];
  if (force) {
    args.push('/f');
  }
  let failed = false;
  const fail = (): void => {
    if (failed) return;
    failed = true;
    try {
      onFailure();
    } catch {}
  };
  let taskkill: ChildProcess;
  try {
    taskkill = spawn('taskkill', args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
  } catch {
    fail();
    return;
  }
  taskkill.once('error', fail);
  taskkill.once('exit', (code) => {
    if (code !== 0) fail();
  });
}

export async function killProcessGroupByPid(
  pid: number,
  signal: NodeJS.Signals = 'SIGTERM',
  options: { timeoutMs?: number } = {},
): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return;
  }

  if (hostOperatingSystem() === 'win32') {
    const args = ['/pid', String(pid), '/t'];
    if (signal === 'SIGKILL') {
      args.push('/f');
    }
    const terminated = await new Promise<boolean>((resolve) => {
      try {
        execFile(
          'taskkill',
          args,
          { windowsHide: true, timeout: options.timeoutMs },
          (error) => {
            resolve(error === null);
          },
        );
      } catch {
        resolve(false);
      }
    });
    if (terminated) {
      return;
    }
    try {
      process.kill(pid, signal);
    } catch {
      return;
    }
    return;
  }

  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      return;
    }
  }
}

export function signalExitedProcessGroup(
  pid: number,
  signal: NodeJS.Signals,
): void {
  if (!Number.isInteger(pid) || pid <= 0 || hostOperatingSystem() === 'win32') {
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {}
}

export function hasExitedProcessGroupMembers(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || hostOperatingSystem() === 'win32') {
    return false;
  }
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return !(
      error instanceof Error &&
      'code' in error &&
      error.code === 'ESRCH'
    );
  }
}

export function killChildProcessGroup(
  child: ChildProcess,
  signal: NodeJS.Signals = 'SIGTERM',
): void {
  if (child.pid === undefined) {
    return;
  }

  if (hostOperatingSystem() === 'win32') {
    startWindowsProcessTreeKill(child.pid, signal === 'SIGKILL', () =>
      child.kill(signal),
    );
    return;
  }

  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      return;
    }
  }
}
