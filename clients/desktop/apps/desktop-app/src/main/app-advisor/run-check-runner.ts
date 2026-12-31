import { spawn } from 'node:child_process';
import type { RunCheckPlan } from '@canopy/desktop-shared/lib/bot-run-check-plan';
import { killChildProcessGroup } from '../lib/process-kill';

export const RUN_CHECK_OUTPUT_TAIL_BYTES = 64 * 1024;
const KILL_GRACE_MS = 5_000;
const CLOSE_AFTER_EXIT_MS = 2_000;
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
let closing = false;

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
  readonly currentDigest: () => Promise<string | null>;
  readonly signal?: AbortSignal;
  readonly spawn?: RunCheckSpawn;
};

export async function runPlan(
  plan: RunCheckPlan,
  target: RunCheckTarget,
  options: RunPlanOptions,
): Promise<RunCheckRunResult | { ok: false; reason: RunCheckRunRefusal }> {
  const key = target.checkoutRealPath;
  if (closing) return { ok: false, reason: 'cancelled' };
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
  const started = Date.now();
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
    const finish = (): void => {
      if (!settled) child.killGroup('SIGKILL');
      settle({
        exitCode: exit?.code ?? null,
        signal: exit?.signal ?? null,
        timedOut,
        cancelled,
        durationMs: Date.now() - started,
        output: tail.text(),
        outputBytesDropped: tail.dropped,
      });
    };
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

export function stopAllRunChecks(): void {
  closing = true;
  activeRuns.forEach((run) => run.stop('SIGKILL'));
}

export const isRunCheckActive = (checkoutRealPath: string): boolean =>
  activeRuns.has(checkoutRealPath);
