import { execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { isRecord } from '@canopy/execution-engine/node/lib/type-guards';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';

const execFileAsync = promisify(execFile);

export interface CodexAppServerPidStore {
  read(): Promise<string>;
  write(text: string): Promise<void>;
}

interface CodexAppServerProcessRegistryHost {
  readonly store: CodexAppServerPidStore;
  readonly killChildProcessGroup: (
    child: ChildProcess,
    signal: NodeJS.Signals,
  ) => void;
}

let host: CodexAppServerProcessRegistryHost | undefined;

export function configureCodexAppServerProcessRegistry(
  options: CodexAppServerProcessRegistryHost,
): void {
  host = options;
}

function boundHost(): CodexAppServerProcessRegistryHost {
  if (!host)
    throw new Error('The Codex app-server registry has no host bound.');
  return host;
}

function killChildProcessGroup(
  child: ChildProcess,
  signal: NodeJS.Signals,
): void {
  boundHost().killChildProcessGroup(child, signal);
}

interface CodexAppServerPidsFile {
  version: 1;
  pids: number[];
}

export interface CodexAppServerProcessOps {
  isCodexAppServerProcess(pid: number): Promise<boolean>;
  killProcessTree(pid: number): Promise<void>;
}

const liveProcesses = new Set<ChildProcess>();
const currentRunPids = new Set<number>();
let persistQueue: Promise<void> = Promise.resolve();
let pidPersistenceEnabled = false;

function isCodexAppServerCommand(command: string): boolean {
  const normalized = command.trim().toLowerCase();
  return normalized.includes('codex') && normalized.includes('app-server');
}

function isProcessAlive(proc: ChildProcess): boolean {
  return proc.exitCode === null && proc.signalCode === null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function persistCurrentRunPids(): Promise<void> {
  const data: CodexAppServerPidsFile = {
    version: 1,
    pids: Array.from(currentRunPids).sort((a, b) => a - b),
  };
  await boundHost().store.write(JSON.stringify(data, null, 2));
}

function queuePersist(): void {
  if (!pidPersistenceEnabled) {
    return;
  }
  persistQueue = persistQueue
    .then(persistCurrentRunPids)
    .catch(() => undefined);
}

export function enableCodexAppServerPidPersistence(): void {
  boundHost();
  pidPersistenceEnabled = true;
}

export function registerCodexAppServerProcess(proc: ChildProcess): void {
  liveProcesses.add(proc);
  if (typeof proc.pid === 'number') {
    currentRunPids.add(proc.pid);
    queuePersist();
  }
}

export function unregisterCodexAppServerProcess(proc: ChildProcess): void {
  liveProcesses.delete(proc);
  if (typeof proc.pid === 'number' && currentRunPids.delete(proc.pid)) {
    queuePersist();
  }
}

async function readPersistedPids(): Promise<number[]> {
  try {
    const raw = await boundHost().store.read();
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Array.isArray(parsed.pids)) {
      return [];
    }
    return parsed.pids.filter(
      (pid): pid is number =>
        typeof pid === 'number' && Number.isInteger(pid) && pid > 0,
    );
  } catch {
    return [];
  }
}

async function defaultIsCodexAppServerProcess(pid: number): Promise<boolean> {
  try {
    if (hostOperatingSystem() === 'win32') {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          [
            '$ErrorActionPreference = "Stop"',
            `$process = Get-CimInstance Win32_Process -Filter "ProcessId=${String(
              pid,
            )}"`,
            'if ($null -ne $process) { [string]$process.CommandLine }',
          ].join('; '),
        ],
        { windowsHide: true },
      );
      return isCodexAppServerCommand(stdout);
    }
    const { stdout } = await execFileAsync('ps', [
      '-p',
      String(pid),
      '-o',
      'command=',
    ]);
    return isCodexAppServerCommand(stdout);
  } catch {
    return false;
  }
}

async function defaultKillProcessTree(pid: number): Promise<void> {
  if (hostOperatingSystem() === 'win32') {
    try {
      await execFileAsync('taskkill', ['/pid', String(pid), '/t', '/f'], {
        windowsHide: true,
      });
    } catch {}
    return;
  }

  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
}

const defaultProcessOps: CodexAppServerProcessOps = {
  isCodexAppServerProcess: defaultIsCodexAppServerProcess,
  killProcessTree: defaultKillProcessTree,
};

export async function reapStaleCodexAppServerProcesses(
  ops: CodexAppServerProcessOps = defaultProcessOps,
): Promise<number> {
  const persistedPids = await readPersistedPids();
  let reaped = 0;
  for (const pid of persistedPids) {
    if (currentRunPids.has(pid)) {
      continue;
    }
    if (await ops.isCodexAppServerProcess(pid)) {
      await ops.killProcessTree(pid);
      reaped += 1;
    }
  }
  queuePersist();
  await persistQueue;
  return reaped;
}

export async function terminateAllCodexAppServerProcesses(
  graceMs = 1_500,
): Promise<void> {
  const procs = Array.from(liveProcesses).filter(isProcessAlive);
  if (procs.length === 0) {
    return;
  }

  for (const proc of procs) {
    try {
      killChildProcessGroup(proc, 'SIGTERM');
    } catch {}
  }

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && procs.some(isProcessAlive)) {
    await delay(50);
  }

  for (const proc of procs) {
    if (!isProcessAlive(proc)) {
      continue;
    }
    try {
      killChildProcessGroup(proc, 'SIGKILL');
    } catch {}
  }
}
