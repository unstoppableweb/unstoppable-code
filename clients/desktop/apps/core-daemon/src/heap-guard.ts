import {
  createHeapGuard,
  type CreateHeapGuardOptions,
  type HeapGuard,
  type HeapGuardLogger,
  type HeapGuardTelemetrySnapshot,
  type HeapShedHook,
  type HeapStatisticsSnapshot,
} from '@canopy/core-runtime/node/heap-guard';

/** Minimal stderr surface used by best-effort daemon heap telemetry. */
export interface DaemonHeapGuardStderr {
  readonly destroyed?: boolean;
  readonly writableEnded?: boolean;
  write(chunk: string, cb?: (error?: Error | null) => void): boolean;
  on(event: 'error', listener: (error: unknown) => void): unknown;
  off(event: 'error', listener: (error: unknown) => void): unknown;
}

/**
 * Structured single-line JSON stderr logger for core-daemon heap telemetry and
 * pre-OOM shedding. Emits fixed messages, numeric metrics, and hook IDs only —
 * never stack traces or host paths.
 */
function createDaemonHeapGuardLogger(
  write: (line: string) => void,
): HeapGuardLogger {
  return {
    info(message: string, details: Record<string, unknown>): void {
      write(
        `${JSON.stringify({ level: 'info', subsystem: 'heap-guard', message, details })}\n`,
      );
    },
    warn(message: string, details: Record<string, unknown>): void {
      write(
        `${JSON.stringify({ level: 'warn', subsystem: 'heap-guard', message, details })}\n`,
      );
    },
  };
}

export interface StartDaemonHeapGuardOptions {
  readonly host?: 'core-daemon' | 'core-daemon-worker';
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly thresholds?: CreateHeapGuardOptions['thresholds'];
  readonly logger?: HeapGuardLogger;
  readonly stderr?: DaemonHeapGuardStderr;
  readonly ports?: CreateHeapGuardOptions['ports'];
  readonly exposeGlobal?: boolean;
  readonly initialHooks?: readonly HeapShedHook[];
}

/**
 * Starts the shared heap telemetry sampler and pre-OOM cache shedder for a
 * `core-daemon` (or split `--profile worker`) process.
 */
export function startDaemonHeapGuard(
  options: StartDaemonHeapGuardOptions = {},
): HeapGuard {
  const stderrStream: DaemonHeapGuardStderr = options.stderr ?? process.stderr;
  let stderrErrorListenerAttached = false;
  const onStderrError = (): void => undefined;
  const attachStderrErrorListener = (): void => {
    if (options.logger || stderrErrorListenerAttached) return;
    stderrStream.on('error', onStderrError);
    stderrErrorListenerAttached = true;
  };
  const detachStderrErrorListener = (): void => {
    if (!stderrErrorListenerAttached) return;
    stderrStream.off('error', onStderrError);
    stderrErrorListenerAttached = false;
  };

  const logger =
    options.logger ??
    createDaemonHeapGuardLogger((line) => {
      // A closed or broken stderr must never surface from best-effort telemetry.
      if (stderrStream.destroyed || stderrStream.writableEnded) return;
      stderrStream.write(line, () => undefined);
    });
  const guard = createHeapGuard({
    host: options.host ?? 'core-daemon',
    logger,
    ...(options.env ? { env: options.env } : {}),
    ...(options.thresholds ? { thresholds: options.thresholds } : {}),
    ...(options.ports ? { ports: options.ports } : {}),
    ...(options.exposeGlobal !== undefined
      ? { exposeGlobal: options.exposeGlobal }
      : {}),
    ...(options.initialHooks ? { initialHooks: options.initialHooks } : {}),
  });

  const managedGuard: HeapGuard = {
    host: guard.host,
    thresholds: guard.thresholds,
    registerShedHook: (hook): (() => void) => guard.registerShedHook(hook),
    sampleNow: (): HeapStatisticsSnapshot => guard.sampleNow(),
    snapshot: (): HeapGuardTelemetrySnapshot => guard.snapshot(),
    start: (): void => {
      attachStderrErrorListener();
      try {
        guard.start();
      } catch (error) {
        detachStderrErrorListener();
        throw error;
      }
    },
    stop: (): void => {
      try {
        guard.stop();
      } finally {
        detachStderrErrorListener();
      }
    },
  };

  managedGuard.start();
  return managedGuard;
}
