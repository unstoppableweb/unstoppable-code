import * as path from 'node:path';
import { isMainThread, parentPort, Worker } from 'node:worker_threads';
import {
  EXECUTION_HOST_LIMIT_EXIT_CODES,
  type ExecutionHostBudget,
  type ExecutionHostLimit,
} from './port';
import {
  MAX_RECORDED_PROCESS_GROUP_MEMBERS,
  ProvenProcessGroups,
} from './process-group';

const ENTRY_ARG = '--canopy-execution-host=';
const HEAP_ARG = '--canopy-execution-host-heap-mb=';
const RSS_ARG = '--canopy-execution-host-rss-mb=';
const MEBIBYTE = 1024 * 1024;
const STOP_GRACE_MS = 1_500;
const SIGNAL_EXIT_CODES = Object.freeze({
  SIGTERM: 143,
  SIGINT: 130,
  SIGHUP: 129,
});
const STOP_ARMED = 'canopy-execution-host:stop-armed';
const STOP_REQUEST = 'canopy-execution-host:stop';
const OWN_GROUP = 'canopy-execution-host:own-group';
const RELEASE_GROUP = 'canopy-execution-host:release-group';
export const EXECUTION_HOST_MAX_OWNED_GROUPS = 64;
const MAX_DECLARED_MEMBERS = MAX_RECORDED_PROCESS_GROUP_MEMBERS;
const OWNED_GROUP_KILL_BOUND_MS = 500;
export const EXECUTION_HOST_STOP_HANDSHAKE_MS = 1_500;

export function onExecutionHostStopRequest(listener: () => void): boolean {
  if (isMainThread || !parentPort) return false;
  const port = parentPort;
  port.on('message', (message: unknown) => {
    if (message === STOP_REQUEST) listener();
  });
  port.unref();
  port.postMessage(STOP_ARMED);
  return true;
}

function groupMessage(
  type: string,
  pgid: number,
  members?: ReadonlyArray<readonly [number, string]>,
): boolean {
  if (isMainThread || !parentPort || !Number.isSafeInteger(pgid) || pgid <= 1)
    return false;
  parentPort.postMessage(
    members === undefined
      ? { type, pgid }
      : { type, pgid, members: members.slice(0, MAX_DECLARED_MEMBERS) },
  );
  return true;
}

export function ownExecutionHostProcessGroup(
  pgid: number,
  members: ReadonlyArray<readonly [number, string]>,
): boolean {
  return groupMessage(OWN_GROUP, pgid, members);
}

export function releaseExecutionHostProcessGroup(pgid: number): boolean {
  return groupMessage(RELEASE_GROUP, pgid);
}

function declaredMembers(value: unknown): Array<[number, string]> | null {
  if (!Array.isArray(value) || value.length > MAX_DECLARED_MEMBERS) return null;
  const members: Array<[number, string]> = [];
  for (const entry of value as unknown[]) {
    if (!Array.isArray(entry) || entry.length !== 2) return null;
    const [pid, start] = entry as unknown[];
    if (
      typeof pid !== 'number' ||
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      typeof start !== 'string'
    )
      return null;
    members.push([pid, start]);
  }
  return members;
}

export interface ExecutionHostShellRequest {
  readonly entry: string;
  readonly budget: ExecutionHostBudget;
}

export interface ExecutionHostShellEntries {
  readonly directory: string;
  readonly names: readonly string[];
}

export const EXECUTION_HOST_ENTRY_PATTERN = /^[a-z0-9][a-z0-9-]*\.js$/;

function isBudgetValue(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

export function executionHostShellArgs(
  request: ExecutionHostShellRequest,
): string[] {
  if (!EXECUTION_HOST_ENTRY_PATTERN.test(request.entry))
    throw new Error('Unknown execution host entry.');
  if (
    !isBudgetValue(request.budget.heapMb) ||
    !isBudgetValue(request.budget.rssMb)
  )
    throw new Error('An execution host budget must be positive whole MiB.');
  return [
    `${ENTRY_ARG}${request.entry}`,
    `${HEAP_ARG}${request.budget.heapMb}`,
    `${RSS_ARG}${request.budget.rssMb}`,
  ];
}

export function parseExecutionHostShellArgs(
  args: readonly string[],
): ExecutionHostShellRequest | undefined {
  const value = (prefix: string): string | undefined =>
    args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
  const entry = value(ENTRY_ARG);
  if (entry === undefined) return undefined;
  const heapMb = Number(value(HEAP_ARG));
  const rssMb = Number(value(RSS_ARG));
  if (
    args.length !== 3 ||
    !EXECUTION_HOST_ENTRY_PATTERN.test(entry) ||
    !isBudgetValue(heapMb) ||
    !isBudgetValue(rssMb)
  )
    throw new Error('Malformed execution host shell arguments.');
  return { entry, budget: { heapMb, rssMb } };
}

export interface ExecutionHostShellOptions {
  readonly sampleIntervalMs?: number;
}

const PLANNED_HEAP_GROWTH_BYTES_PER_MS = MEBIBYTE;
const MIN_HEAP_SAMPLE_DELAY_MS = 10;

export function executionHostHeapSampleDelayMs(sample: {
  readonly usedBytes: number;
  readonly growthBytesPerMs: number;
  readonly stopBytes: number;
  readonly intervalMs: number;
}): number {
  const growth = Math.max(
    sample.growthBytesPerMs,
    PLANNED_HEAP_GROWTH_BYTES_PER_MS,
  );
  const untilStopMs = (sample.stopBytes - sample.usedBytes) / growth;
  return Math.min(
    sample.intervalMs,
    Math.max(MIN_HEAP_SAMPLE_DELAY_MS, Math.floor(untilStopMs / 2)),
  );
}

export interface ExecutionHostHeapLimits {
  readonly stopBytes: number;
  readonly v8CapMb: number;
}

export function executionHostHeapLimits(
  budget: ExecutionHostBudget,
): ExecutionHostHeapLimits {
  const headroomMb = Math.max(64, budget.heapMb / 8);
  return {
    stopBytes: (budget.heapMb + headroomMb) * MEBIBYTE,
    v8CapMb: Math.ceil(budget.heapMb + 2 * headroomMb),
  };
}

export function runExecutionHostShell(
  request: ExecutionHostShellRequest,
  entries: ExecutionHostShellEntries,
  options: ExecutionHostShellOptions = {},
): void {
  if (!entries.names.includes(request.entry))
    throw new Error('Unknown execution host entry.');
  const heapLimits = executionHostHeapLimits(request.budget);
  const worker = new Worker(path.join(entries.directory, request.entry), {
    argv: [],
    stdin: true,
    stdout: true,
    stderr: true,
    resourceLimits: {
      maxOldGenerationSizeMb: heapLimits.v8CapMb,
    },
  });
  let exitCode: number | undefined;
  let finished = false;
  let stopArmed = false;
  const ownedGroups = new ProvenProcessGroups({
    max: EXECUTION_HOST_MAX_OWNED_GROUPS,
    log: (message): void => {
      process.stderr.write(`${message}\n`);
    },
  });
  worker.on('message', (message: unknown) => {
    if (message === STOP_ARMED) {
      stopArmed = true;
      return;
    }
    if (typeof message !== 'object' || message === null) return;
    const type: unknown = Reflect.get(message, 'type');
    const pgid: unknown = Reflect.get(message, 'pgid');
    if (
      typeof pgid !== 'number' ||
      !Number.isSafeInteger(pgid) ||
      pgid <= 1 ||
      pgid === process.pid
    )
      return;
    if (type === OWN_GROUP) {
      const members = declaredMembers(Reflect.get(message, 'members'));
      if (members && ownedGroups.adopt(pgid, members) && members.length === 0)
        void ownedGroups.refresh().catch(() => undefined);
    } else if (type === RELEASE_GROUP) ownedGroups.release(pgid);
  });
  const killOwnedGroups = async (): Promise<void> => {
    if (process.platform === 'win32' || ownedGroups.size === 0) return;
    const { proven } = await ownedGroups
      .refresh(OWNED_GROUP_KILL_BOUND_MS)
      .catch(() => ({ proven: [] }));
    ownedGroups.signal('SIGKILL', proven);
  };
  let unwinding: NodeJS.Timeout | undefined;
  const outputs = [
    new Promise<void>((resolve) => worker.stdout.once('end', resolve)),
    new Promise<void>((resolve) => worker.stderr.once('end', resolve)),
  ];
  worker.stdout.pipe(process.stdout, { end: false });
  worker.stderr.pipe(process.stderr, { end: false });
  if (worker.stdin) process.stdin.pipe(worker.stdin);
  let launcherGone = false;
  for (const stream of [process.stdout, process.stderr])
    stream.on('error', () => {
      launcherGone = true;
      worker.stdout.resume();
      worker.stderr.resume();
    });

  const finish = (code: number): void => {
    if (finished) return;
    finished = true;
    const killed = killOwnedGroups().finally(() => ownedGroups.clear());
    clearInterval(sampler);
    clearTimeout(heapSampler);
    if (launcherGone) {
      void killed.then(() => process.exit(code));
      return;
    }
    void Promise.all([...outputs, killed]).then(() =>
      process.stdout.write('', () =>
        process.stderr.write(
          `The execution host peaked at ${Math.ceil(peakHeapBytes / MEBIBYTE)} MiB of heap and ${Math.ceil(peakRssBytes / MEBIBYTE)} MiB resident.\n`,
          () => process.exit(code),
        ),
      ),
    );
  };
  const halt = (code: number): void => {
    clearTimeout(unwinding);
    void killOwnedGroups();
    void worker.terminate();
    unwinding = setTimeout(() => {
      void killOwnedGroups().then(() => process.exit(code));
    }, STOP_GRACE_MS);
  };
  const stop = (code: number, reason?: ExecutionHostLimit | 'signal'): void => {
    if (exitCode !== undefined) return;
    exitCode = code;
    if (reason === 'heap')
      process.stderr.write(
        `The execution host reached its heap limit of ${request.budget.heapMb} MiB.\n`,
      );
    if (reason === 'rss')
      process.stderr.write(
        `The execution host reached its resident memory limit of ${request.budget.rssMb} MiB.\n`,
      );
    if (reason === 'signal' && stopArmed) {
      worker.postMessage(STOP_REQUEST);
      unwinding = setTimeout(
        () => halt(code),
        EXECUTION_HOST_STOP_HANDSHAKE_MS,
      );
      return;
    }
    halt(code);
  };

  let peakHeapBytes = 0;
  let peakRssBytes = 0;
  const rssLimitBytes = request.budget.rssMb * MEBIBYTE;
  const sampleIntervalMs = options.sampleIntervalMs ?? 100;
  const sampler = setInterval(() => {
    const rss = process.memoryUsage.rss();
    peakRssBytes = Math.max(peakRssBytes, rss);
    if (rss > rssLimitBytes) stop(EXECUTION_HOST_LIMIT_EXIT_CODES.rss, 'rss');
  }, sampleIntervalMs);
  let lastHeap = { at: performance.now(), usedBytes: 0 };
  let heapSampler: NodeJS.Timeout | undefined;
  const scheduleHeapSample = (delayMs: number): void => {
    if (exitCode !== undefined || finished) return;
    heapSampler = setTimeout(sampleHeap, delayMs);
  };
  const sampleHeap = (): void => {
    worker.getHeapStatistics().then(
      (heap) => {
        const usedBytes = heap.used_heap_size;
        peakHeapBytes = Math.max(peakHeapBytes, usedBytes);
        if (usedBytes > heapLimits.stopBytes) {
          stop(EXECUTION_HOST_LIMIT_EXIT_CODES.heap, 'heap');
          return;
        }
        const at = performance.now();
        const growthBytesPerMs =
          (usedBytes - lastHeap.usedBytes) / Math.max(1, at - lastHeap.at);
        lastHeap = { at, usedBytes };
        scheduleHeapSample(
          executionHostHeapSampleDelayMs({
            usedBytes,
            growthBytesPerMs,
            stopBytes: heapLimits.stopBytes,
            intervalMs: sampleIntervalMs,
          }),
        );
      },
      () => scheduleHeapSample(MIN_HEAP_SAMPLE_DELAY_MS),
    );
  };
  scheduleHeapSample(
    executionHostHeapSampleDelayMs({
      usedBytes: 0,
      growthBytesPerMs: 0,
      stopBytes: heapLimits.stopBytes,
      intervalMs: sampleIntervalMs,
    }),
  );
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const)
    process.on(signal, () => stop(SIGNAL_EXIT_CODES[signal], 'signal'));

  worker.on('error', (error: Error) => {
    if (Reflect.get(error, 'code') === 'ERR_WORKER_OUT_OF_MEMORY') {
      stop(EXECUTION_HOST_LIMIT_EXIT_CODES.heap, 'heap');
      return;
    }
    process.stderr.write(`${error.stack ?? String(error)}\n`);
    exitCode ??= 1;
  });
  worker.once('exit', (code) => {
    clearTimeout(unwinding);
    finish(exitCode ?? code);
  });
}

export const EXECUTION_HOST_SHELL_USAGE_EXIT_CODE = 64;

export function runRequestedExecutionHostShell(
  args: readonly string[],
  entries: ExecutionHostShellEntries,
  options: ExecutionHostShellOptions = {},
): boolean {
  const refuse = (): true => {
    process.stderr.write('Malformed execution host request.\n');
    process.exitCode = EXECUTION_HOST_SHELL_USAGE_EXIT_CODE;
    return true;
  };
  let request: ExecutionHostShellRequest | undefined;
  try {
    request = parseExecutionHostShellArgs(args);
  } catch {
    return refuse();
  }
  if (request === undefined) return false;
  if (!entries.names.includes(request.entry)) return refuse();
  runExecutionHostShell(request, entries, options);
  return true;
}
