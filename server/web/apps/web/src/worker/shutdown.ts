import { safeErrorMeta } from '@canopy/backend-logging';
import { writeSync } from 'node:fs';

type Outcome = 'drained' | 'failed' | 'timeout';
type Task = void | Outcome | Promise<void | Outcome>;
type Logger = {
  info(message: string, data: Record<string, unknown>): void;
  warn(message: string, data: Record<string, unknown>): void;
  error(message: string, data: Record<string, unknown>): void;
};
export interface WorkerShutdownOptions {
  logger: Logger;
  eventPrefix: string;
  drainMs: number;
  cleanupMs: number;
  watchdogMs?: number;
  stopAccepting(): void;
  drain(budget: AbortSignal): Task | Task[];
  inFlight(): Record<string, unknown>;
  cleanup: Record<string, () => void | Promise<void>>;
  now?: () => number;
  setTimeout?: typeof globalThis.setTimeout;
  exit?: (code: number) => void;
  setExitCode?: (code: number) => void;
  activeResources?: () => string[];
}

export function readDurationMs(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  if (!raw || !/^[0-9]+$/.test(raw)) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export function createWorkerShutdown(options: WorkerShutdownOptions) {
  const controller = new AbortController();
  const now = options.now ?? (() => performance.now());
  const timer = options.setTimeout ?? globalThis.setTimeout;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const setExitCode =
    options.setExitCode ??
    ((code: number) => {
      process.exitCode = code;
    });
  const watchdogMs = options.watchdogMs ?? 5_000;
  let started = 0;
  let promise: Promise<void> | undefined;
  let fatal = false;
  let completed = false;
  let reason = 'shutdown';
  let phase = 'signal';
  let hardTimer: ReturnType<typeof setTimeout>;
  const emit = (
    event: string,
    extra: Record<string, unknown> = {},
    warn = false,
  ) => {
    options.logger[warn ? 'warn' : 'info'](`${options.eventPrefix}.${event}`, {
      signal: reason,
      phase,
      durationMs: Math.max(0, now() - started),
      ...options.inFlight(),
      ...extra,
    });
  };
  const force = () => {
    const data = {
      signal: reason,
      phase,
      durationMs: Math.max(0, now() - started),
      ...options.inFlight(),
      code: 2,
      exitCode: 2,
      activeResources: (
        options.activeResources ?? (() => process.getActiveResourcesInfo())
      )(),
    };
    try {
      writeSync(
        2,
        `${JSON.stringify({ event: `${options.eventPrefix}.forced`, ...data })}\n`,
      );
    } catch {}
    exit(2);
  };
  async function bounded(
    tasks: () => Task | Task[],
    deadline: number,
    budget?: AbortController,
  ): Promise<Outcome> {
    let phaseTimer: ReturnType<typeof setTimeout> | undefined;
    const settling = Promise.resolve()
      .then(tasks)
      .then((values) =>
        Promise.allSettled(Array.isArray(values) ? values : [values]),
      )
      .then(
        (results) => {
          if (
            results.some((r) => r.status === 'rejected' || r.value === 'failed')
          )
            return 'failed' as const;
          return results.some(
            (r) => r.status === 'fulfilled' && r.value === 'timeout',
          )
            ? ('timeout' as const)
            : ('drained' as const);
        },
        () => 'failed' as const,
      );
    const timeout = new Promise<Outcome>((resolve) => {
      phaseTimer = timer(
        () => {
          budget?.abort();
          resolve('timeout');
        },
        Math.max(0, deadline - now()),
      );
    });
    try {
      const outcome = await Promise.race([settling, timeout]);
      if (now() >= deadline) {
        budget?.abort();
        return 'timeout';
      }
      return outcome;
    } finally {
      if (phaseTimer) clearTimeout(phaseTimer);
    }
  }
  const run = (error?: unknown): Promise<void> => {
    if (error !== undefined) {
      fatal = true;
      if (completed) setExitCode(Number(process.exitCode) || 1);
    }
    if (promise) return promise;
    started = now();
    hardTimer = timer(
      force,
      Math.max(
        0,
        started + options.drainMs + options.cleanupMs + watchdogMs - now(),
      ),
    );
    promise = Promise.resolve().then(async () => {
      phase = 'drain';
      emit('drain.started');
      const budget = new AbortController();
      const drained = await bounded(
        () => options.drain(budget.signal),
        started + options.drainMs,
        budget,
      );
      emit('drain.finished', { outcome: drained }, drained !== 'drained');
      phase = 'cleanup';
      const cleaned = await bounded(
        () =>
          Object.entries(options.cleanup).map(([name, close]) =>
            Promise.resolve()
              .then(close)
              .catch((error) => {
                emit('cleanup.failed', { name, error: String(error) }, true);
                throw error;
              }),
          ),
        Math.min(
          now() + options.cleanupMs,
          started + options.drainMs + options.cleanupMs,
        ),
      );
      emit(
        'cleanup.finished',
        { outcome: cleaned === 'drained' ? 'ok' : cleaned },
        cleaned !== 'drained',
      );
      const code =
        Number(process.exitCode) ||
        (fatal || drained !== 'drained' || cleaned !== 'drained' ? 1 : 0);
      setExitCode(code);
      completed = true;
      phase = 'exit';
      emit('exit', { code, exitCode: code });
      clearTimeout(hardTimer);
      const finalTimer = timer(
        force,
        Math.max(
          0,
          Math.min(
            watchdogMs,
            started + options.drainMs + options.cleanupMs + watchdogMs - now(),
          ),
        ),
      );
      finalTimer.unref();
    });
    emit('signal');
    try {
      options.stopAccepting();
    } catch (error) {
      fatal = true;
      emit('stop.failed', { error: String(error) }, true);
    }
    controller.abort();
    return promise;
  };
  const onSignal = (name: string) => {
    if (promise) {
      emit('signal.repeated', { signal: name });
      return;
    }
    reason = name;
    void run();
  };
  return { signal: controller.signal, onSignal, run };
}

export interface WorkerProcessHandlerOptions {
  flushMs?: number;
  exit?: (code: number) => void;
  setExitCode?: (code: number) => void;
  target?: Pick<NodeJS.Process, 'on'>;
}

export function installWorkerProcessHandlers(
  log: Pick<Logger, 'error'>,
  options: WorkerProcessHandlerOptions = {},
): void {
  const target = options.target ?? process;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const setExitCode =
    options.setExitCode ??
    ((code: number) => {
      process.exitCode = code;
    });
  const flushMs = options.flushMs ?? 250;
  let handled = false;
  const onFatal = (message: string) => (error: unknown) => {
    if (handled) return;
    handled = true;
    setExitCode(1);
    try {
      log.error(message, safeErrorMeta(error));
    } catch {}
    setTimeout(() => exit(1), flushMs);
  };
  target.on('unhandledRejection', onFatal('Unhandled promise rejection'));
  target.on('uncaughtException', onFatal('Uncaught exception'));
}
