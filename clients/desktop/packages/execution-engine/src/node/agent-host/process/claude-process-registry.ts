import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { killProcessGroupByPid } from '@canopy/execution-engine/node/lib/process-kill';
import { isRecord } from '@canopy/execution-engine/node/lib/type-guards';

const execFileAsync = promisify(execFile);

export interface ClaudeProcessPidStore {
  read(): Promise<string>;
  write(text: string): Promise<void>;
}

let pidStore: ClaudeProcessPidStore | undefined;

export function configureClaudeProcessRegistry(options: {
  readonly store: ClaudeProcessPidStore;
}): void {
  pidStore = options.store;
}

function boundPidStore(): ClaudeProcessPidStore {
  if (!pidStore)
    throw new Error('The Claude process registry has no PID file store bound.');
  return pidStore;
}

export interface HostedClaudeProcessRecord {
  pid: number;
  startedAtMs: number;
  executable: string;
  sessionKey?: string;
  sessionInstanceId?: string;
  delegationId?: string;
}

interface ClaudeProcessPidsFile {
  version: 1;
  processes: HostedClaudeProcessRecord[];
}

export interface ObservedProcessIdentity {
  commandLine: string;
  startedAtMs: number;
  earliestStartedAtMs?: number;
}

export interface ClaudeProcessIdentityOps {
  readProcessIdentity(pid: number): Promise<ObservedProcessIdentity | null>;
  killProcessTree(pid: number): Promise<void>;
}

const START_TIME_TOLERANCE_MS = 5_000;
const MAX_PERSISTED_RECORDS = 1_024;

const currentRun = new Map<number, HostedClaudeProcessRecord>();
const registeredDuringSweeps = new Set<Set<number>>();
let persistQueue: Promise<void> = Promise.resolve();
let previousRunRecords: Promise<HostedClaudeProcessRecord[]> | null = null;
let pidPersistenceEnabled = false;

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function parseRecord(value: unknown): HostedClaudeProcessRecord | null {
  if (
    !isRecord(value) ||
    !isPositiveInteger(value.pid) ||
    typeof value.startedAtMs !== 'number' ||
    !Number.isFinite(value.startedAtMs) ||
    typeof value.executable !== 'string' ||
    value.executable.length === 0
  ) {
    return null;
  }
  return {
    pid: value.pid,
    startedAtMs: value.startedAtMs,
    executable: value.executable,
    ...(typeof value.sessionKey === 'string'
      ? { sessionKey: value.sessionKey }
      : {}),
    ...(typeof value.sessionInstanceId === 'string'
      ? { sessionInstanceId: value.sessionInstanceId }
      : {}),
    ...(typeof value.delegationId === 'string'
      ? { delegationId: value.delegationId }
      : {}),
  };
}

async function readPersistedRecords(): Promise<HostedClaudeProcessRecord[]> {
  try {
    const raw = await boundPidStore().read();
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Array.isArray(parsed.processes)) return [];
    const records: HostedClaudeProcessRecord[] = [];
    for (const value of parsed.processes.slice(0, MAX_PERSISTED_RECORDS)) {
      const record = parseRecord(value);
      if (record) records.push(record);
    }
    return records;
  } catch {
    return [];
  }
}

async function persistCurrentRun(): Promise<void> {
  const data: ClaudeProcessPidsFile = {
    version: 1,
    processes: Array.from(currentRun.values()).sort((a, b) => a.pid - b.pid),
  };
  await boundPidStore().write(JSON.stringify(data, null, 2));
}

function queuePersist(): void {
  if (!pidPersistenceEnabled) return;
  persistQueue = persistQueue.then(persistCurrentRun).catch(() => undefined);
}

export function enableClaudeProcessPidPersistence(): void {
  if (pidPersistenceEnabled) return;
  boundPidStore();
  pidPersistenceEnabled = true;
  const previous = readPersistedRecords();
  previousRunRecords = previous;
  persistQueue = previous.then(() => undefined);
  if (currentRun.size > 0) queuePersist();
}

export function registerHostedClaudeProcess(
  record: HostedClaudeProcessRecord,
): void {
  if (!isPositiveInteger(record.pid)) return;
  currentRun.set(record.pid, record);
  registeredDuringSweeps.forEach((registered) => registered.add(record.pid));
  queuePersist();
}

export function unregisterHostedClaudeProcess(pid: number): void {
  if (currentRun.delete(pid)) queuePersist();
}

const PROCESS_EXIT_POLL_MS = 500;

const endedByForce = new WeakSet<HostedClaudeProcessRecord>();

async function killHostedClaudeProcess(
  record: HostedClaudeProcessRecord,
): Promise<void> {
  if (endedByForce.has(record)) return;
  endedByForce.add(record);
  const observed = await defaultReadProcessIdentity(record.pid);
  if (
    observed &&
    isSameHostedClaudeProcess(record, observed) &&
    currentRun.get(record.pid) === record
  )
    await defaultProcessOps.killProcessTree(record.pid);
  else endedByForce.delete(record);
}

export async function endHostedClaudeProcesses(
  sessionInstanceId: string,
): Promise<void> {
  for (;;) {
    const left = Array.from(currentRun.values()).filter(
      (record) => record.sessionInstanceId === sessionInstanceId,
    );
    if (left.length === 0) return;
    await Promise.all(left.map(killHostedClaudeProcess));
    await new Promise<void>((resolve) => {
      setTimeout(resolve, PROCESS_EXIT_POLL_MS);
    });
  }
}

function commandLineStartsWithExecutable(
  commandLine: string,
  executable: string,
  windows: boolean,
): boolean {
  const normalize = (value: string): string =>
    windows ? value.toLowerCase() : value;
  const line = normalize(commandLine.trim());
  const exe = normalize(executable);
  if (exe.length === 0) return false;
  if (line === exe || line.startsWith(`${exe} `)) return true;
  return windows && (line === `"${exe}"` || line.startsWith(`"${exe}" `));
}

export function isSameHostedClaudeProcess(
  record: HostedClaudeProcessRecord,
  observed: ObservedProcessIdentity,
  platform: NodeJS.Platform | null = hostOperatingSystem(),
): boolean {
  const earliest = observed.earliestStartedAtMs ?? observed.startedAtMs;
  if (
    !Number.isFinite(observed.startedAtMs) ||
    !Number.isFinite(earliest) ||
    record.startedAtMs < earliest - START_TIME_TOLERANCE_MS ||
    record.startedAtMs > observed.startedAtMs + START_TIME_TOLERANCE_MS
  ) {
    return false;
  }
  return commandLineStartsWithExecutable(
    observed.commandLine,
    record.executable,
    platform === 'win32',
  );
}

export function parseElapsedSeconds(etime: string): number | null {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(etime.trim());
  if (!match) return null;
  const [, days, hours, minutes, seconds] = match;
  return (
    ((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes)) *
      60 +
    Number(seconds)
  );
}

export function parsePsIdentity(
  stdout: string,
  beforeMs: number,
  afterMs: number = beforeMs,
): ObservedProcessIdentity | null {
  const line = stdout.replace(/^\s+/, '').replace(/\r?\n$/, '');
  const separator = line.search(/\s/);
  if (separator <= 0) return null;
  const elapsedSeconds = parseElapsedSeconds(line.slice(0, separator));
  const commandLine = line.slice(separator + 1);
  if (elapsedSeconds === null || commandLine.length === 0) return null;
  return {
    commandLine,
    startedAtMs: afterMs - elapsedSeconds * 1_000,
    earliestStartedAtMs: beforeMs - (elapsedSeconds + 1) * 1_000,
  };
}

async function defaultReadProcessIdentity(
  pid: number,
): Promise<ObservedProcessIdentity | null> {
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
            'if ($null -ne $process) { @{ commandLine = [string]$process.CommandLine; startedAtMs = ([DateTimeOffset]$process.CreationDate).ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress }',
          ].join('; '),
        ],
        { windowsHide: true },
      );
      if (stdout.trim().length === 0) return null;
      const parsed: unknown = JSON.parse(stdout);
      if (
        !isRecord(parsed) ||
        typeof parsed.commandLine !== 'string' ||
        typeof parsed.startedAtMs !== 'number'
      ) {
        return null;
      }
      return {
        commandLine: parsed.commandLine,
        startedAtMs: parsed.startedAtMs,
      };
    }
    const beforeMs = Date.now();
    const { stdout } = await execFileAsync('ps', [
      '-ww',
      '-p',
      String(pid),
      '-o',
      'etime=',
      '-o',
      'args=',
    ]);
    return parsePsIdentity(stdout, beforeMs, Date.now());
  } catch {
    return null;
  }
}

const defaultProcessOps: ClaudeProcessIdentityOps = {
  readProcessIdentity: defaultReadProcessIdentity,
  killProcessTree: (pid) =>
    killProcessGroupByPid(pid, 'SIGKILL', { timeoutMs: 5_000 }),
};

export async function reapStaleClaudeProcesses(
  ops: ClaudeProcessIdentityOps = defaultProcessOps,
): Promise<HostedClaudeProcessRecord[]> {
  const registeredDuringSweep = new Set<number>();
  registeredDuringSweeps.add(registeredDuringSweep);
  const hostedByThisRun = (pid: number): boolean =>
    currentRun.has(pid) || registeredDuringSweep.has(pid);
  const reaped: HostedClaudeProcessRecord[] = [];
  try {
    const records = await (previousRunRecords ?? readPersistedRecords());
    previousRunRecords = null;
    for (const record of records) {
      if (hostedByThisRun(record.pid)) continue;
      let observed: ObservedProcessIdentity | null;
      try {
        observed = await ops.readProcessIdentity(record.pid);
      } catch {
        observed = null;
      }
      if (!observed || !isSameHostedClaudeProcess(record, observed)) continue;
      if (hostedByThisRun(record.pid)) continue;
      await ops.killProcessTree(record.pid);
      reaped.push(record);
    }
  } finally {
    registeredDuringSweeps.delete(registeredDuringSweep);
  }
  queuePersist();
  await persistQueue;
  return reaped;
}

export function resetClaudeProcessRegistryForTests(): void {
  currentRun.clear();
  registeredDuringSweeps.clear();
  persistQueue = Promise.resolve();
  previousRunRecords = null;
  pidPersistenceEnabled = false;
}

export function flushClaudeProcessPidPersistenceForTests(): Promise<void> {
  return persistQueue;
}

export { defaultReadProcessIdentity as readObservedProcessIdentity };
