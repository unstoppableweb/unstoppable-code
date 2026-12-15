/*
 * CAN-10170 RC2 (Bot modes): the no-shell runner behind `RunCheck` (D0 R8).
 *
 * It runs exactly the plan RC1 built: one absolute binary, an argv array,
 * the verified cwd and the allow-listed env, always with `shell: false` and
 * stdin ignored. The watcher's runner is not reused because it hardcodes
 * `/bin/sh -c`.
 *
 * - One run per checkout in this process; a second call gets `busy`. The
 *   slot is taken synchronously, before any await.
 * - Right before spawning, the plan is resolved again and its digest must
 *   equal the one the gate classified (`plan_changed` otherwise). After exit
 *   it is resolved once more; a different digest sets
 *   `configChangedDuringRun`.
 * - The child leads its own process group. Timeout, cancel, archive drain
 *   and quit kill the group: SIGTERM, then SIGKILL 5 s later (drain and quit
 *   send SIGKILL at once). When the run ends the group is killed, so nothing
 *   it started outlives it. After quit no run starts.
 * - stdout and stderr are merged; only the last 64 KiB is kept, cut at a
 *   UTF-8 boundary, with the dropped byte count. Canopy writes no file.
 *
 * Not covered: after a main crash the child runs until it exits, and a
 * process that leaves the group (`setsid`) escapes the kill.
 */
import { spawn } from 'node:child_process';
import type { RunCheckPlan } from '@canopy/desktop-shared/lib/bot-run-check-plan';
import { killChildProcessGroup } from '../lib/process-kill';

export const RUN_CHECK_OUTPUT_TAIL_BYTES = 64 * 1024;
const KILL_GRACE_MS = 5_000;
/** How long output may still arrive after the leader exits. */
const CLOSE_AFTER_EXIT_MS = 2_000;
/** A plan re-check that takes longer than this counts as changed. */
const DIGEST_DEADLINE_MS = 30_000;

export type RunCheckRunRefusal =
  | 'busy'
  | 'cancelled'
  | 'plan_changed'
  | 'spawn_failed';

export type RunCheckRunResult = {
  readonly ok: true;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly durationMs: number;
  readonly output: string;
  readonly outputBytesDropped: number;
  readonly trusted: boolean;
  readonly configChangedDuringRun: boolean;
};

/** The only spawn options the runner ever uses. */
export type RunCheckSpawnOptions = {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly shell: false;
  readonly detached: true;
  readonly stdio: readonly ['ignore', 'pipe', 'pipe'];
  readonly windowsHide: true;
};

export interface RunCheckChild {
  readonly pid: number | undefined;
  onOutput(listener: (chunk: Buffer) => void): void;
  onError(listener: () => void): void;
  onExit(listener: (code: number | null, signal: string | null) => void): void;
  onClose(listener: () => void): void;
  killGroup(signal: NodeJS.Signals): void;
  destroyStreams(): void;
}

export type RunCheckSpawn = (
  file: string,
  args: readonly string[],
  options: RunCheckSpawnOptions,
) => RunCheckChild;

export const spawnRunCheckChild: RunCheckSpawn = (file, args, options) => {
  const child = spawn(file, [...args], {
    ...options,
    env: { ...options.env },
    stdio: [...options.stdio],
  });
  return {
    pid: child.pid,
    onOutput: (listener) => {
      child.stdout?.on('data', listener);
      child.stderr?.on('data', listener);
    },
    onError: (listener) => child.on('error', listener),
    onExit: (listener) => child.on('exit', listener),
    onClose: (listener) => child.on('close', listener),
    killGroup: (signal) => killChildProcessGroup(child, signal),
    destroyStreams: () => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    },
  };
};

export type RunCheckTarget = {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly checkoutRealPath: string;
};

type ActiveRun = RunCheckTarget & {
  stop(signal: NodeJS.Signals): void;
  readonly done: Promise<unknown>;
};

const activeRuns = new Map<string, ActiveRun>();
/** Set at quit: no run starts after the app began to close. */
let closing = false;

/** The re-resolved digest, or null when it fails or misses the deadline. */
function digestWithin(
  currentDigest: () => Promise<string | null>,
): Promise<string | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), DIGEST_DEADLINE_MS);
    currentDigest().then(
      (digest) => {
        clearTimeout(timer);
        resolve(digest);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

/** Bounded tail of the merged output. */
class OutputTail {
  private chunks: Buffer[] = [];
  private size = 0;
  dropped = 0;

  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    if (this.size > 2 * RUN_CHECK_OUTPUT_TAIL_BYTES) this.trim();
  }

  private trim(): void {
    const all = Buffer.concat(this.chunks);
    const keep = all.subarray(all.length - RUN_CHECK_OUTPUT_TAIL_BYTES);
    this.dropped += all.length - keep.length;
    this.chunks = [keep];
    this.size = keep.length;
  }

  text(): string {
    if (this.size > RUN_CHECK_OUTPUT_TAIL_BYTES) this.trim();
    let buffer = Buffer.concat(this.chunks);
    if (this.dropped > 0) {
      // Skip continuation bytes so the tail starts on a character.
      let start = 0;
      while (start < buffer.length && ((buffer[start] ?? 0) & 0xc0) === 0x80)
        start += 1;
      this.dropped += start;
      buffer = buffer.subarray(start);
    }
    return buffer.toString('utf8');
  }
}

export type RunPlanOptions = {
  /** Resolves the plan again from fresh reads; null when it now refuses. */
  readonly currentDigest: () => Promise<string | null>;
  readonly signal?: AbortSignal;
  readonly spawn?: RunCheckSpawn;
  readonly now?: () => number;
};

/** Runs the frozen plan once (R8). Refusals are fixed strings. */
export async function runPlan(
  plan: RunCheckPlan,
  target: RunCheckTarget,
  options: RunPlanOptions,
): Promise<RunCheckRunResult | { ok: false; reason: RunCheckRunRefusal }> {
  const key = target.checkoutRealPath;
  if (closing) return { ok: false, reason: 'cancelled' };
  // The single-flight key must be the checkout the plan runs in.
  if (plan.cwd !== key && !plan.cwd.startsWith(`${key}/`))
    return { ok: false, reason: 'plan_changed' };
  if (activeRuns.has(key)) return { ok: false, reason: 'busy' };
  let stopRequested: NodeJS.Signals | null = null;
  let stopChild: (signal: NodeJS.Signals) => void = (signal) => {
    stopRequested = signal;
  };
  let finished: () => void = () => undefined;
  const done = new Promise<void>((resolve) => {
    finished = resolve;
  });
  activeRuns.set(key, {
    ...target,
    stop: (signal) => stopChild(signal),
    done,
  });
  try {
    if ((await digestWithin(options.currentDigest)) !== plan.planDigest)
      return { ok: false, reason: 'plan_changed' };
    if (closing || options.signal?.aborted === true || stopRequested !== null)
      return { ok: false, reason: 'cancelled' };
    const outcome = await spawnAndWait(plan, options, (stop) => {
      stopChild = stop;
    });
    if (outcome === 'spawn_failed') return { ok: false, reason: outcome };
    const after = await digestWithin(options.currentDigest);
    return {
      ok: true,
      ...outcome,
      trusted: plan.trusted,
      configChangedDuringRun: after !== plan.planDigest,
    };
  } finally {
    activeRuns.delete(key);
    finished();
  }
}

type Outcome = Omit<
  RunCheckRunResult,
  'ok' | 'trusted' | 'configChangedDuringRun'
>;

function spawnAndWait(
  plan: RunCheckPlan,
  options: RunPlanOptions,
  exposeStop: (stop: (signal: NodeJS.Signals) => void) => void,
): Promise<Outcome | 'spawn_failed'> {
  const now = options.now ?? Date.now;
  const started = now();
  let child: RunCheckChild;
  try {
    child = (options.spawn ?? spawnRunCheckChild)(plan.binary, plan.argv, {
      cwd: plan.cwd,
      env: plan.env,
      shell: false,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch {
    return Promise.resolve('spawn_failed');
  }
  return new Promise((resolve) => {
    const tail = new OutputTail();
    const timers: ReturnType<typeof setTimeout>[] = [];
    let exit: { code: number | null; signal: string | null } | null = null;
    let timedOut = false;
    let cancelled = false;
    let killing = false;
    let settled = false;
    const settle = (value: Outcome | 'spawn_failed'): void => {
      if (settled) return;
      settled = true;
      timers.forEach(clearTimeout);
      options.signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    // The group goes with its leader: a member that ignored SIGTERM, or one
    // the check left behind, is killed once the run ends.
    const finish = (): void => {
      if (!settled) child.killGroup('SIGKILL');
      settle({
        exitCode: exit?.code ?? null,
        signal: exit?.signal ?? null,
        timedOut,
        cancelled,
        durationMs: now() - started,
        output: tail.text(),
        outputBytesDropped: tail.dropped,
      });
    };
    /** False once the leader has exited: nothing is left to stop. */
    const terminate = (first: NodeJS.Signals): boolean => {
      if (exit !== null) return false;
      if (first === 'SIGKILL') child.killGroup('SIGKILL');
      else if (!killing) {
        killing = true;
        child.killGroup('SIGTERM');
        timers.push(
          setTimeout(() => child.killGroup('SIGKILL'), KILL_GRACE_MS),
        );
      }
      return true;
    };
    const onAbort = (): void => {
      if (terminate('SIGTERM')) cancelled = true;
    };
    child.onOutput((chunk) => tail.push(chunk));
    child.onError(() => {
      if (exit === null && child.pid === undefined) settle('spawn_failed');
    });
    child.onExit((code, signal) => {
      exit = { code, signal };
      // A grandchild may hold the pipes open: give output a short grace,
      // then kill the rest of the group and stop reading.
      timers.push(
        setTimeout(() => {
          finish();
          child.destroyStreams();
        }, CLOSE_AFTER_EXIT_MS),
      );
    });
    child.onClose(finish);
    if (child.pid === undefined) return;
    exposeStop((signal) => {
      if (terminate(signal)) cancelled = true;
    });
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted === true) onAbort();
    timers.push(
      setTimeout(() => {
        if (terminate('SIGTERM')) timedOut = true;
      }, plan.timeoutMs),
    );
  });
}

/** Archive: kill every run in the worktree's checkouts and wait for them. */
export async function drainRunChecks(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  const runs = [...activeRuns.values()].filter(
    (run) => run.projectId === projectId && run.worktreeId === worktreeId,
  );
  runs.forEach((run) => run.stop('SIGKILL'));
  await Promise.all(runs.map((run) => run.done));
}

/** Quit: kill every run without waiting, and start no new one. */
export function stopAllRunChecks(): void {
  closing = true;
  activeRuns.forEach((run) => run.stop('SIGKILL'));
}

export const isRunCheckActive = (checkoutRealPath: string): boolean =>
  activeRuns.has(checkoutRealPath);
