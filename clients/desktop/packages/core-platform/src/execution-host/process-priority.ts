import { execFile } from 'node:child_process';
import { constants as osConstants, setPriority } from 'node:os';

export interface SpawnedProcessPriorityOptions {
  background?: boolean;
}

const DARWIN_TASKPOLICY_PATH = '/usr/sbin/taskpolicy';
const DARWIN_TASKPOLICY_TIMEOUT_MS = 5_000;

function lowerCpuPriority(pid: number): void {
  try {
    setPriority(pid, osConstants.priority.PRIORITY_LOW);
  } catch {}
}

const darwinPolicyTransitions = new Map<number, Promise<void>>();

function runDarwinTaskpolicy(pid: number, flag: '-b' | '-B'): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      execFile(
        DARWIN_TASKPOLICY_PATH,
        [flag, '-p', String(pid)],
        { timeout: DARWIN_TASKPOLICY_TIMEOUT_MS },
        (error) => resolve(error === null),
      ).unref();
    } catch {
      resolve(false);
    }
  });
}

function queueDarwinPolicyTransition(
  pid: number,
  transition: () => Promise<void>,
): void {
  const previous = darwinPolicyTransitions.get(pid) ?? Promise.resolve();
  const next = previous.then(transition);
  darwinPolicyTransitions.set(pid, next);
  void next.finally(() => {
    if (darwinPolicyTransitions.get(pid) === next) {
      darwinPolicyTransitions.delete(pid);
    }
  });
}

export function leaveBackgroundProcessPolicy(pid: number): void {
  if (process.platform !== 'darwin') return;
  queueDarwinPolicyTransition(pid, async () => {
    await runDarwinTaskpolicy(pid, '-B');
  });
}

export function lowerSpawnedProcessPriority(
  pid: number,
  options: SpawnedProcessPriorityOptions = {},
): void {
  if (options.background !== true || process.platform !== 'darwin') {
    lowerCpuPriority(pid);
    return;
  }
  queueDarwinPolicyTransition(pid, async () => {
    if (!(await runDarwinTaskpolicy(pid, '-b'))) lowerCpuPriority(pid);
  });
}

export interface BackgroundProcessLaunch {
  command: string;
  args: string[];
  lowerPriorityAfterSpawn: boolean;
}

export function prepareBackgroundProcessLaunch(
  command: string,
  args: readonly string[],
  backgroundPriority: boolean,
): BackgroundProcessLaunch {
  if (!backgroundPriority) {
    return { command, args: [...args], lowerPriorityAfterSpawn: false };
  }
  if (process.platform === 'darwin') {
    return {
      command: DARWIN_TASKPOLICY_PATH,
      args: ['-c', 'utility', command, ...args],
      lowerPriorityAfterSpawn: false,
    };
  }
  return { command, args: [...args], lowerPriorityAfterSpawn: true };
}
