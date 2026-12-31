import { execFile } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { cpus } from 'node:os';
import type {
  PlatformOperatingSystem,
  PlatformProcessTable,
  PlatformProcessTableRequest,
  PlatformProcessTableRow,
  PlatformSupervisionServices,
} from '@canopy/core-runtime';

const MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const WINDOWS_TIMEOUT_MS = 15_000;
const WINDOWS_CPU_UNITS_PER_SECOND = 10_000_000;
const LINUX_TICKS_PER_SECOND = 100;
const LINUX_DEFAULT_PAGE_BYTES = 4096;
const LINUX_PROC_READ_CONCURRENCY = 16;
const LINUX_EXITED_CODES: ReadonlySet<string> = new Set(['ENOENT', 'ESRCH']);
const AT_PAGESZ = 6;
const MAC_PS_ARGS = ['-axo', 'pid=,ppid=,pgid=,pcpu=,rss=,command='] as const;
const WINDOWS_PROCESS_TABLE_SCRIPT = `
$ErrorActionPreference = 'Stop'
$env:PSModulePath = $PSHOME + '\\Modules'
$processes = Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { [int]$_.ProcessId -ne $PID } | ForEach-Object {
  [pscustomobject]@{
    ProcessId = [int]$_.ProcessId
    ParentProcessId = [int]$_.ParentProcessId
    CpuTime100ns = ([UInt64]$_.KernelModeTime + [UInt64]$_.UserModeTime)
    WorkingSetSize = [UInt64]$_.WorkingSetSize
    Name = [string]$_.Name
    CommandLine = [string]$_.CommandLine
  }
}
@($processes) | ConvertTo-Json -Compress
`;

export interface ProcessTableOperations {
  readonly run: (
    file: string,
    args: readonly string[],
    options: { readonly timeoutMs?: number; readonly windowsHide: boolean },
  ) => Promise<string>;
  readonly listDirectory: (path: string) => Promise<readonly string[]>;
  readonly readText: (path: string) => Promise<string>;
  readonly readBytes: (path: string) => Promise<Uint8Array>;
  readonly logicalCpuCount: () => number;
  readonly now: () => number;
}

const NODE_PROCESS_TABLE: ProcessTableOperations = {
  run: (file, args, options) =>
    new Promise((resolve, reject) => {
      execFile(
        file,
        [...args],
        {
          encoding: 'utf8',
          maxBuffer: MAX_BUFFER_BYTES,
          windowsHide: options.windowsHide,
          ...(options.timeoutMs === undefined
            ? {}
            : { timeout: options.timeoutMs }),
        },
        (error, stdout) => {
          if (error) {
            reject(
              error instanceof Error ? error : new Error('execFile failed'),
            );
            return;
          }
          resolve(stdout);
        },
      );
    }),
  listDirectory: (path) => readdir(path),
  readText: (path) => readFile(path, 'utf8'),
  readBytes: (path) => readFile(path),
  logicalCpuCount: () => cpus().length,
  now: () => Date.now(),
};

type Rows = Map<number, PlatformProcessTableRow>;

interface CpuSample {
  readonly identity: string;
  readonly cpuTime: number;
  readonly sampledAtMs: number;
}

interface LinuxCommand {
  readonly identity: string;
  readonly command: string;
}

function clampCpuPercent(percent: number): number {
  if (!Number.isFinite(percent) || percent <= 0) return 0;
  return Math.min(100, percent);
}

export function processCommandName(command: string): string {
  const firstToken = command.trim().split(/\s+/)[0] ?? '';
  const basename =
    firstToken.split(/[\\/]/).filter(Boolean).pop() ?? firstToken;
  return basename || 'process';
}

function cpuShare(
  current: CpuSample,
  previous: CpuSample | undefined,
  unitsPerSecond: number,
  cpuCount: number,
): number {
  if (!previous || previous.identity !== current.identity) return 0;
  const elapsedSeconds = (current.sampledAtMs - previous.sampledAtMs) / 1000;
  const cpuSeconds = (current.cpuTime - previous.cpuTime) / unitsPerSecond;
  if (elapsedSeconds <= 0 || cpuSeconds <= 0) return 0;
  return clampCpuPercent((cpuSeconds / elapsedSeconds / cpuCount) * 100);
}

export function parseMacProcessTable(output: string, cpuCount: number): Rows {
  const rows: Rows = new Map();
  for (const line of output.split('\n')) {
    const match = /^(\d+)\s+(\d+)\s+(\d+)\s+([0-9.]+)\s+(\d+)\s*(.*)$/.exec(
      line.trim(),
    );
    if (!match) continue;
    const [pid, ppid, pgid, cpu, rssKib] = match.slice(1, 6).map(Number);
    if (
      pid === undefined ||
      ppid === undefined ||
      pgid === undefined ||
      cpu === undefined ||
      rssKib === undefined ||
      ![pid, ppid, pgid, cpu, rssKib].every(Number.isFinite)
    )
      continue;
    rows.set(pid, {
      pid,
      ppid,
      pgid,
      cpuPercent: clampCpuPercent(cpu / cpuCount),
      memoryRssBytes: rssKib * 1024,
      command: processCommandName(match[6] ?? ''),
    });
  }
  return rows;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function numberField(value: unknown, field: string): number | undefined {
  if (!isRecord(value)) return undefined;
  const raw = value[field];
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function stringField(value: unknown, field: string): string {
  if (!isRecord(value)) return '';
  const raw = value[field];
  return typeof raw === 'string' ? raw : '';
}

export function parseWindowsProcessTable(
  output: string,
  previous: ReadonlyMap<number, CpuSample>,
  sampledAtMs: number,
  cpuCount: number,
): { readonly rows: Rows; readonly samples: Map<number, CpuSample> } {
  const trimmed = output.trim();
  if (!trimmed) throw new Error('Windows process table output was empty');
  const parsed: unknown = JSON.parse(trimmed);
  const rows: Rows = new Map();
  const samples = new Map<number, CpuSample>();
  for (const entry of Array.isArray(parsed) ? parsed : [parsed]) {
    const pid = numberField(entry, 'ProcessId');
    const ppid = numberField(entry, 'ParentProcessId');
    const cpuTime = numberField(entry, 'CpuTime100ns');
    const workingSet = numberField(entry, 'WorkingSetSize');
    if (
      pid === undefined ||
      ppid === undefined ||
      cpuTime === undefined ||
      workingSet === undefined
    )
      continue;
    const sample: CpuSample = { identity: '', cpuTime, sampledAtMs };
    samples.set(pid, sample);
    rows.set(pid, {
      pid,
      ppid,
      pgid: pid,
      cpuPercent: cpuShare(
        sample,
        previous.get(pid),
        WINDOWS_CPU_UNITS_PER_SECOND,
        cpuCount,
      ),
      memoryRssBytes: Math.max(0, workingSet),
      command: processCommandName(
        stringField(entry, 'Name') || stringField(entry, 'CommandLine'),
      ),
    });
  }
  return { rows, samples };
}

interface LinuxStat {
  readonly pid: number;
  readonly comm: string;
  readonly ppid: number;
  readonly pgid: number;
  readonly cpuTicks: number;
  readonly startTicks: string;
  readonly rssPages: number;
}

export function parseLinuxStat(text: string): LinuxStat | null {
  const open = text.indexOf(' (');
  const close = text.lastIndexOf(')');
  if (open <= 0 || close < open) return null;
  const pid = Number(text.slice(0, open));
  const fields = text
    .slice(close + 2)
    .trim()
    .split(/\s+/);
  const ppid = Number(fields[1]);
  const pgid = Number(fields[2]);
  const utime = Number(fields[11]);
  const stime = Number(fields[12]);
  const startTicks = fields[19] ?? '';
  const rssPages = Number(fields[21]);
  if (
    ![pid, ppid, pgid, utime, stime, rssPages].every(Number.isFinite) ||
    /^[ZXx]$/.test(fields[0] ?? '') ||
    !/^\d+$/.test(startTicks)
  )
    return null;
  return {
    pid,
    comm: text.slice(open + 2, close),
    ppid,
    pgid,
    cpuTicks: utime + stime,
    startTicks,
    rssPages: Math.max(0, rssPages),
  };
}

export function auxvPageSize(auxv: Uint8Array): number | null {
  const view = new DataView(auxv.buffer, auxv.byteOffset, auxv.byteLength);
  for (let offset = 0; offset + 16 <= auxv.byteLength; offset += 16) {
    const typeHigh = view.getUint32(offset + 4, true);
    const type = view.getUint32(offset, true);
    if (typeHigh === 0 && type === 0) return null;
    if (typeHigh === 0 && type === AT_PAGESZ) {
      const size = view.getUint32(offset + 8, true);
      const sizeHigh = view.getUint32(offset + 12, true);
      return sizeHigh === 0 && size > 0 ? size : null;
    }
  }
  return null;
}

function exitedBeforeRead(error: unknown): boolean {
  return (
    isRecord(error) &&
    typeof error.code === 'string' &&
    LINUX_EXITED_CODES.has(error.code)
  );
}

async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  map: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next;
      next += 1;
      const item = items[index];
      if (item !== undefined) results[index] = await map(item);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return results;
}

function failureReason(error: unknown): string {
  if (!isRecord(error)) return 'process table read failed';
  if (typeof error.code === 'string')
    return `process table read failed (${error.code})`;
  if (error.killed === true)
    return 'process table read failed (stopped at the time limit)';
  if (typeof error.code === 'number')
    return `process table read failed (exit code ${error.code})`;
  return 'process table read failed';
}

export function createProcessTableReader(
  os: PlatformOperatingSystem,
  operations: Partial<ProcessTableOperations> = {},
): PlatformSupervisionServices['readProcessTable'] {
  const ops: ProcessTableOperations = { ...NODE_PROCESS_TABLE, ...operations };
  const cpuCount = (): number => {
    const count = ops.logicalCpuCount();
    return Number.isInteger(count) && count > 0 ? count : 1;
  };
  let previous: ReadonlyMap<number, CpuSample> = new Map();
  let commands: ReadonlyMap<number, LinuxCommand> = new Map();
  let pageBytes: number | undefined;

  const darwin = async (): Promise<Rows> =>
    parseMacProcessTable(
      await ops.run('/bin/ps', MAC_PS_ARGS, { windowsHide: false }),
      cpuCount(),
    );

  const win32 = async (): Promise<Rows> => {
    const output = await ops.run(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        WINDOWS_PROCESS_TABLE_SCRIPT,
      ],
      { windowsHide: true, timeoutMs: WINDOWS_TIMEOUT_MS },
    );
    const { rows, samples } = parseWindowsProcessTable(
      output,
      previous,
      ops.now(),
      cpuCount(),
    );
    previous = samples;
    return rows;
  };

  const linuxCommand = async (
    stat: LinuxStat,
    nextCommands: Map<number, LinuxCommand>,
  ): Promise<string> => {
    const identity = `${stat.startTicks} ${stat.comm}`;
    const known = commands.get(stat.pid);
    if (known?.identity === identity) {
      nextCommands.set(stat.pid, known);
      return known.command;
    }
    try {
      const cmdline = await ops.readText(`/proc/${stat.pid}/cmdline`);
      const argv0 = cmdline.split('\0')[0] ?? '';
      const named = argv0.trim().length > 0;
      const command = processCommandName(named ? argv0 : stat.comm);
      const isKernelThread = cmdline.length === 0 && stat.rssPages === 0;
      if (named || isKernelThread)
        nextCommands.set(stat.pid, { identity, command });
      return command;
    } catch {
      return processCommandName(stat.comm);
    }
  };

  const linux = async (): Promise<Rows> => {
    if (pageBytes === undefined) {
      try {
        pageBytes =
          auxvPageSize(await ops.readBytes('/proc/self/auxv')) ??
          LINUX_DEFAULT_PAGE_BYTES;
      } catch {
        pageBytes = LINUX_DEFAULT_PAGE_BYTES;
      }
    }
    const pageSize = pageBytes;
    const pids = (await ops.listDirectory('/proc')).filter((name) =>
      /^\d+$/.test(name),
    );
    const sampledAtMs = ops.now();
    const count = cpuCount();
    const samples = new Map<number, CpuSample>();
    const nextCommands = new Map<number, LinuxCommand>();
    const entries = await mapBounded(
      pids,
      LINUX_PROC_READ_CONCURRENCY,
      async (name): Promise<PlatformProcessTableRow | null> => {
        let stat: LinuxStat | null;
        try {
          stat = parseLinuxStat(await ops.readText(`/proc/${name}/stat`));
        } catch (error) {
          if (exitedBeforeRead(error)) return null;
          throw error;
        }
        if (!stat) return null;
        const sample: CpuSample = {
          identity: stat.startTicks,
          cpuTime: stat.cpuTicks,
          sampledAtMs,
        };
        samples.set(stat.pid, sample);
        return {
          pid: stat.pid,
          ppid: stat.ppid,
          pgid: stat.pgid,
          cpuPercent: cpuShare(
            sample,
            previous.get(stat.pid),
            LINUX_TICKS_PER_SECOND,
            count,
          ),
          memoryRssBytes: stat.rssPages * pageSize,
          command: await linuxCommand(stat, nextCommands),
        };
      },
    );
    previous = samples;
    commands = nextCommands;
    const rows: Rows = new Map();
    for (const row of entries) if (row) rows.set(row.pid, row);
    if (rows.size === 0) throw new Error('procfs listed no processes');
    return rows;
  };

  const read = { darwin, linux, win32 }[os];
  return async (
    request: PlatformProcessTableRequest = {},
  ): Promise<PlatformProcessTable> => {
    request.signal?.throwIfAborted();
    try {
      const rows = await read();
      request.signal?.throwIfAborted();
      return { kind: 'sampled', rows };
    } catch (error) {
      request.signal?.throwIfAborted();
      return { kind: 'unavailable', reason: failureReason(error) };
    }
  };
}
