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

/**
 * The execution host shell enforces a host's budget from inside its process,
 * which works where Node options cannot be passed: the closed single
 * executable refuses them. The host entry runs on a worker thread; the main
 * thread only relays stdio, so it stays responsive while the entry runs
 * synchronous work, and it stops the entry once the entry's sampled heap or
 * the process's resident set passes the budget. Stopping or
 * losing the entry thread tears down its isolate, which closes every SQLite
 * connection it still holds, so a limit, a cancel or a shutdown never leaves
 * a writer open the way a process abort would.
 *
 * An entry that owns processes outside the host's process group (a detached
 * Codex app-server) asks to stop itself: on SIGTERM, SIGINT or SIGHUP the
 * shell sends it a stop request and waits up to
 * {@link EXECUTION_HOST_STOP_HANDSHAKE_MS}
 * for it to exit before terminating the thread. Terminating it at once would
 * skip that cleanup, and the processes it owns would outlive the host. On
 * POSIX such an entry also declares the process groups it owns, with the
 * members it last proved in each; whatever stops the entry (a signal, a
 * limit, its own exit), the shell kills the groups still declared before it
 * exits, so none outlives the host. It only kills a group it can still prove
 * is the declared one (`process-group.ts`): an emptied group's ID can come
 * back as an unrelated group, which is never signalled.
 */

const ENTRY_ARG = '--canopy-execution-host=';
const HEAP_ARG = '--canopy-execution-host-heap-mb=';
const RSS_ARG = '--canopy-execution-host-rss-mb=';
const MEBIBYTE = 1024 * 1024;
/** How long a stopping entry may take to unwind before the shell exits. */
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
/**
 * The most process groups one entry may declare. A declaration past it is
 * refused and logged; an entry refuses to start a process past it.
 */
export const EXECUTION_HOST_MAX_OWNED_GROUPS = 64;
/** The most members one group declaration may carry. */
const MAX_DECLARED_MEMBERS = MAX_RECORDED_PROCESS_GROUP_MEMBERS;
/** How long the shell's last kill of the entry's groups may take. */
const OWNED_GROUP_KILL_BOUND_MS = 500;
/**
 * How long a signalled shell waits for an entry that asked to stop itself.
 * It stays under the supervisor's 2 s TERM-to-KILL grace
 * (`supervision/execution-process.ts`), so the entry's own cleanup runs
 * before the host's group is killed; an entry's cleanup bounds itself below
 * this wait.
 */
export const EXECUTION_HOST_STOP_HANDSHAKE_MS = 1_500;

/**
 * Called from a host entry under the shell: runs `listener` when the shell is
 * signalled to stop, instead of the shell terminating the entry's thread at
 * once. The listener cleans up and exits the thread (`process.exit`); the
 * shell terminates it after {@link EXECUTION_HOST_STOP_HANDSHAKE_MS}
 * regardless. Returns false, doing nothing, outside a shell's worker. The
 * request port does not keep the entry alive.
 */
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

/**
 * Called from a host entry under the shell on POSIX: declares a detached
 * process group the entry started, which the shell SIGKILLs when the entry
 * ends unless the entry releases it first. The entry declares the group as
 * it spawns the leader, with no members (the shell then proves it by its
 * leader), and again with the members (PID, start time from
 * `readProcessGroupTable`) each time it proves the group, which replace the
 * shell's record. Returns false outside a shell's worker.
 */
export function ownExecutionHostProcessGroup(
  pgid: number,
  members: ReadonlyArray<readonly [number, string]>,
): boolean {
  return groupMessage(OWN_GROUP, pgid, members);
}

/** Withdraws {@link ownExecutionHostProcessGroup} once the group is gone. */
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
  /** A bundled entry file name, such as `code-graph-build-host.js`. */
  readonly entry: string;
  readonly budget: ExecutionHostBudget;
}

/**
 * The entries a shell-capable executable serves. The shell runs only these,
 * from its own directory, so the entry mode cannot run arbitrary code under
 * the executable's identity.
 */
export interface ExecutionHostShellEntries {
  /** Directory holding the bundled entries, fully qualified. */
  readonly directory: string;
  readonly names: readonly string[];
}

/** Bundled entries only: a plain `.js` file name, never a path. */
export const EXECUTION_HOST_ENTRY_PATTERN = /^[a-z0-9][a-z0-9-]*\.js$/;

function isBudgetValue(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

/** The arguments that ask a shell-capable executable to run `request`. */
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

/**
 * The shell request in `args`, or undefined when they do not ask for one.
 * Arguments that ask for a shell but do not form a valid request throw.
 */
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
  /**
   * Interval for sampling the resident set, and the longest interval between
   * samples of the entry's heap; see {@link executionHostHeapSampleDelayMs}.
   */
  readonly sampleIntervalMs?: number;
}

/**
 * The allocation rate the heap sampler plans for when the entry has not been
 * seen allocating faster, in bytes per millisecond: about 1 GiB/s, which a
 * thread allocating small objects in a loop reaches.
 */
const PLANNED_HEAP_GROWTH_BYTES_PER_MS = MEBIBYTE;
/** The shortest wait between heap samples. */
const MIN_HEAP_SAMPLE_DELAY_MS = 10;

/**
 * How long the shell waits before its next sample of the entry's heap. A
 * fixed interval let a fast allocator grow from below the stop to past V8's
 * cap between two samples, so the backstop stopped it and the isolate's
 * teardown aborted the process. Instead the shell samples at least twice in
 * the time the entry needs to reach the stop at the faster of its last
 * observed growth and {@link PLANNED_HEAP_GROWTH_BYTES_PER_MS}, so samples
 * come closer together as the heap nears the stop.
 */
export function executionHostHeapSampleDelayMs(sample: {
  /** Used heap at the last sample. */
  readonly usedBytes: number;
  /** Growth since the sample before it, in bytes per millisecond. */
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

/** The heap limits the shell holds an entry to. */
export interface ExecutionHostHeapLimits {
  /** Sampled used heap above which the shell stops the entry. */
  readonly stopBytes: number;
  /** The worker's V8 old-generation cap, a backstop above `stopBytes`. */
  readonly v8CapMb: number;
}

/**
 * The sampled heap is held to the budget, above the young generation's share.
 * It is the limit that stops the entry: at its own cap V8 gives a worker only
 * 16 MiB of grace to stop, and an entry that allocates past it aborts the
 * whole process (134) with its writers open. So V8's cap sits a headroom
 * above the sampled limit and is only a backstop. V8 starts a full collection
 * by about the midpoint of the live heap and its cap, so with this cap
 * uncollected garbage is unlikely to carry the sampled heap past the limit
 * while the live heap stays within the budget; only the young generation
 * and allocation during marking can add to it. A V8 heap option on the process
 * (NODE_OPTIONS or the executable's own arguments) silently lifts that cap;
 * the sampled limit holds either way. When the budget's heap is close to its
 * resident limit, the resident limit fires first, as it did when V8's cap
 * equalled the heap budget.
 */
export function executionHostHeapLimits(
  budget: ExecutionHostBudget,
): ExecutionHostHeapLimits {
  const headroomMb = Math.max(64, budget.heapMb / 8);
  return {
    stopBytes: (budget.heapMb + headroomMb) * MEBIBYTE,
    v8CapMb: Math.ceil(budget.heapMb + 2 * headroomMb),
  };
}

/**
 * Runs `request.entry` under its budget and exits this process with the
 * entry's exit code, or with a limit's code from
 * {@link EXECUTION_HOST_LIMIT_EXIT_CODES} once a limit stops it.
 */
export function runExecutionHostShell(
  request: ExecutionHostShellRequest,
  entries: ExecutionHostShellEntries,
  options: ExecutionHostShellOptions = {},
): void {
  if (!entries.names.includes(request.entry))
    throw new Error('Unknown execution host entry.');
  // The headroom between the sampled heap limit and V8's cap absorbs what the
  // entry allocates between samples, and the collections during which the
  // entry cannot answer a sample or stop.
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
  // Set once the entry registers a stop listener.
  let stopArmed = false;
  // The detached process groups the entry declares it owns.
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
    // Never the shell's own group, which the supervisor already owns.
    if (
      typeof pgid !== 'number' ||
      !Number.isSafeInteger(pgid) ||
      pgid <= 1 ||
      pgid === process.pid
    )
      return;
    if (type === OWN_GROUP) {
      const members = declaredMembers(Reflect.get(message, 'members'));
      // A bare declaration is proven, and its leader's start time recorded,
      // by a read at once rather than at the entry's end. Declarations
      // arriving while a read waits to start share it.
      if (members && ownedGroups.adopt(pgid, members) && members.length === 0)
        void ownedGroups.refresh().catch(() => undefined);
    } else if (type === RELEASE_GROUP) ownedGroups.release(pgid);
  });
  // SIGKILLs the groups a fresh bounded read still proves to be the declared
  // ones. Never memoized: each call reads again, so the last one, run once
  // the entry is gone and every message it sent has been handled, sees every
  // group it declared.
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
  // A launcher that died (a killed core) leaves this process writing into
  // broken pipes. The entry still unwinds on its own disconnect handling, so
  // a write error must not end the process under it, and what the entry
  // writes is drained so it never waits on a reader that is gone (CAN-6481).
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
    // The entry's thread is gone (Node delivers every message it posted
    // before its 'exit'), or the stop grace ran out: the last kill.
    const killed = killOwnedGroups().finally(() => ownedGroups.clear());
    clearInterval(sampler);
    clearTimeout(heapSampler);
    // Nothing can reach a launcher that is gone.
    if (launcherGone) {
      void killed.then(() => process.exit(code));
      return;
    }
    // Every byte the entry wrote reaches the launcher before the exit, so a
    // terminal message is never lost to the shell's own exit.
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
    // The supervisor's grace may end before an entry blocked in native code
    // unwinds, so the groups declared so far are killed now; the entry's
    // exit (or the grace below) runs a fresh last kill for any declared
    // after this read.
    void killOwnedGroups();
    void worker.terminate();
    // An entry blocked in native code cannot be interrupted; exiting the
    // process still ends it, after a last kill on a fresh read.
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
    // A signalled entry that asked to stop itself gets a bounded chance to;
    // a limit stops it at once, as the limit may not leave it room to.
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

  // Peaks are sampled, so they are a lower bound; they let a launcher size
  // budgets from real runs.
  let peakHeapBytes = 0;
  let peakRssBytes = 0;
  const rssLimitBytes = request.budget.rssMb * MEBIBYTE;
  const sampleIntervalMs = options.sampleIntervalMs ?? 100;
  const sampler = setInterval(() => {
    const rss = process.memoryUsage.rss();
    peakRssBytes = Math.max(peakRssBytes, rss);
    if (rss > rssLimitBytes) stop(EXECUTION_HOST_LIMIT_EXIT_CODES.rss, 'rss');
  }, sampleIntervalMs);
  // One heap sample at a time, each scheduled from the last. A sample the
  // entry never answers stops only heap sampling; the resident set is still
  // sampled on every tick.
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
      // Not running yet, or already gone; the exit ends sampling. An entry
      // that starts allocating right after a refused sample is seen soon.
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
  // Listening for every repeat, not once: a second signal during the stop
  // handshake must not take the default action and cut the teardown short.
  // A hangup takes the same stop handshake and final sweep: its default
  // action would end the shell before either ran.
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const)
    process.on(signal, () => stop(SIGNAL_EXIT_CODES[signal], 'signal'));

  worker.on('error', (error: Error) => {
    if (Reflect.get(error, 'code') === 'ERR_WORKER_OUT_OF_MEMORY') {
      stop(EXECUTION_HOST_LIMIT_EXIT_CODES.heap, 'heap');
      return;
    }
    // An uncaught exception ends a host, as it would on a main thread.
    process.stderr.write(`${error.stack ?? String(error)}\n`);
    exitCode ??= 1;
  });
  worker.once('exit', (code) => {
    clearTimeout(unwinding);
    finish(exitCode ?? code);
  });
}

/** The exit code of a shell asked for with malformed or unknown arguments. */
export const EXECUTION_HOST_SHELL_USAGE_EXIT_CODE = 64;

/**
 * Runs the shell when `args` ask for one. Returns false, doing nothing, when
 * they do not, so an executable can call it before its own startup. A
 * malformed request or an entry the shell does not serve exits with
 * {@link EXECUTION_HOST_SHELL_USAGE_EXIT_CODE} and fixed text.
 */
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
