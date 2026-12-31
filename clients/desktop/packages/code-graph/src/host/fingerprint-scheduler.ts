import type { CodeGraphRepositoryInput } from '../types/code-graph';
import type { CodeGraphBuildHostProcess } from './build-scheduler';
import type {
  CodeGraphFingerprintWorkerRequest,
  CodeGraphFingerprintWorkerResponse,
} from './fingerprint-host';

export type CodeGraphFingerprintWorkerErrorReason =
  | 'timeout'
  | 'canceled'
  | 'worker-exit'
  | 'spawn-failed'
  | 'post-failed'
  | 'malformed-response';

export class CodeGraphFingerprintWorkerError extends Error {
  public constructor(
    public readonly reason: CodeGraphFingerprintWorkerErrorReason,
    message: string,
  ) {
    super(message);
    this.name = 'CodeGraphFingerprintWorkerError';
  }
}

export interface CodeGraphFingerprintOptions {
  background?: boolean;
}

export interface CodeGraphFingerprintSchedulerHost {
  resolveGitExecutable(): Promise<string>;
  launchFingerprintHost(gitExecutable: string): CodeGraphBuildHostProcess;
  applyProcessPriority(pid: number, options: { background: boolean }): void;
  leaveBackgroundPolicy(pid: number): void;
  timeoutMs(): number;
}

export interface CodeGraphFingerprintScheduler {
  run(
    key: string,
    repositories: readonly CodeGraphRepositoryInput[],
    options?: CodeGraphFingerprintOptions,
  ): Promise<CodeGraphFingerprintWorkerResponse>;
  cancel(key: string): Promise<void>;
  shutdown(): Promise<void>;
  reset(): void;
}

interface FingerprintRecord {
  key: string;
  request: CodeGraphFingerprintWorkerRequest;
  promise: Promise<CodeGraphFingerprintWorkerResponse>;
  resolve: (response: CodeGraphFingerprintWorkerResponse) => void;
  reject: (error: CodeGraphFingerprintWorkerError) => void;
  child: CodeGraphBuildHostProcess | null;
  watchdog: NodeJS.Timeout | null;
  settled: boolean;
  background: boolean;
  backgroundApplied: boolean;
}

const CONCURRENCY_CAP = 1;
const EXIT_WAIT_FALLBACK_MS = 2_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isWorkerResponse(
  value: unknown,
): value is CodeGraphFingerprintWorkerResponse {
  return (
    isRecord(value) &&
    typeof value.ok === 'boolean' &&
    (value.ok
      ? typeof value.fingerprint === 'string'
      : typeof value.message === 'string')
  );
}

export function createCodeGraphFingerprintScheduler(
  host: CodeGraphFingerprintSchedulerHost,
): CodeGraphFingerprintScheduler {
  const records = new Map<string, FingerprintRecord>();
  const queue: FingerprintRecord[] = [];
  const active = new Set<FingerprintRecord>();
  const liveChildren = new Map<CodeGraphBuildHostProcess, string>();
  const pendingExitWaits = new Map<string, Promise<void>>();
  let shuttingDown = false;

  function finalize(record: FingerprintRecord): void {
    if (record.watchdog !== null) {
      clearTimeout(record.watchdog);
      record.watchdog = null;
    }
    records.delete(record.key);
    active.delete(record);
    const queuedIndex = queue.indexOf(record);
    if (queuedIndex >= 0) queue.splice(queuedIndex, 1);
    pumpQueue();
  }

  function resolveRecord(
    record: FingerprintRecord,
    response: CodeGraphFingerprintWorkerResponse,
  ): void {
    if (record.settled) return;
    record.settled = true;
    finalize(record);
    record.resolve(response);
  }

  function rejectRecord(
    record: FingerprintRecord,
    error: CodeGraphFingerprintWorkerError,
  ): void {
    if (record.settled) return;
    record.settled = true;
    if (record.child !== null && liveChildren.has(record.child)) {
      void registerExitWait(record.key, record.child);
    }
    try {
      record.child?.kill();
    } catch {}
    finalize(record);
    record.reject(error);
  }

  async function startRecord(record: FingerprintRecord): Promise<void> {
    active.add(record);
    let child: CodeGraphBuildHostProcess;
    try {
      const gitExecutable = await host.resolveGitExecutable();
      if (record.settled) return;
      child = host.launchFingerprintHost(gitExecutable);
    } catch (error) {
      rejectRecord(
        record,
        new CodeGraphFingerprintWorkerError(
          'spawn-failed',
          `Failed to spawn code-graph fingerprint worker: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
      return;
    }
    record.child = child;
    liveChildren.set(child, record.key);
    child.once('spawn', () => {
      if (record.settled) {
        try {
          child.kill();
        } catch {}
        return;
      }
      if (typeof child.pid === 'number') {
        host.applyProcessPriority(child.pid, {
          background: record.background,
        });
        record.backgroundApplied = record.background;
      }
    });

    const timeoutMs = host.timeoutMs();
    record.watchdog = setTimeout(() => {
      rejectRecord(
        record,
        new CodeGraphFingerprintWorkerError(
          'timeout',
          `Code-graph fingerprint for "${record.key}" exceeded ${timeoutMs} ms.`,
        ),
      );
    }, timeoutMs);
    record.watchdog.unref?.();

    child.on('message', (message: unknown) => {
      const payload =
        isRecord(message) && 'data' in message ? message.data : message;
      if (!isWorkerResponse(payload)) {
        rejectRecord(
          record,
          new CodeGraphFingerprintWorkerError(
            'malformed-response',
            'Code-graph fingerprint worker returned a malformed response.',
          ),
        );
        return;
      }
      resolveRecord(record, payload);
    });
    child.on('exit', (code: number) => {
      liveChildren.delete(child);
      if (!record.settled) {
        rejectRecord(
          record,
          new CodeGraphFingerprintWorkerError(
            'worker-exit',
            `Code-graph fingerprint worker exited (code ${code}) before responding.`,
          ),
        );
      }
    });

    try {
      child.postMessage(record.request);
    } catch (error) {
      rejectRecord(
        record,
        new CodeGraphFingerprintWorkerError(
          'post-failed',
          `Failed to post code-graph fingerprint request: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    }
  }

  function pumpQueue(): void {
    if (shuttingDown) return;
    while (active.size < CONCURRENCY_CAP) {
      const next = queue.shift();
      if (next === undefined) return;
      void startRecord(next);
    }
  }

  function waitForChildExit(child: CodeGraphBuildHostProcess): Promise<void> {
    if (!liveChildren.has(child)) return Promise.resolve();
    return new Promise((resolve) => {
      const fallback = setTimeout(resolve, EXIT_WAIT_FALLBACK_MS);
      fallback.unref?.();
      child.once('exit', () => {
        clearTimeout(fallback);
        resolve();
      });
    });
  }

  function registerExitWait(
    key: string,
    child: CodeGraphBuildHostProcess,
  ): Promise<void> {
    const previous = pendingExitWaits.get(key);
    const current = waitForChildExit(child);
    const combined =
      previous === undefined
        ? current
        : Promise.all([previous, current]).then(() => undefined);
    const tracked = combined.then(() => {
      if (pendingExitWaits.get(key) === tracked) {
        pendingExitWaits.delete(key);
      }
    });
    pendingExitWaits.set(key, tracked);
    return tracked;
  }

  return {
    run(key, repositories, options = {}) {
      if (shuttingDown) {
        return Promise.reject(
          new CodeGraphFingerprintWorkerError(
            'canceled',
            'Code-graph fingerprints are shutting down.',
          ),
        );
      }
      const existing = records.get(key);
      if (existing !== undefined) {
        if (options.background === false) {
          existing.background = false;
          if (
            existing.backgroundApplied &&
            typeof existing.child?.pid === 'number'
          ) {
            existing.backgroundApplied = false;
            host.leaveBackgroundPolicy(existing.child.pid);
          }
        }
        return existing.promise;
      }

      let resolveRecordPromise: (
        response: CodeGraphFingerprintWorkerResponse,
      ) => void = () => {};
      let rejectRecordPromise: (
        error: CodeGraphFingerprintWorkerError,
      ) => void = () => {};
      const promise = new Promise<CodeGraphFingerprintWorkerResponse>(
        (resolve, reject) => {
          resolveRecordPromise = resolve;
          rejectRecordPromise = reject;
        },
      );
      const record: FingerprintRecord = {
        key,
        request: { repositories },
        promise,
        resolve: resolveRecordPromise,
        reject: rejectRecordPromise,
        child: null,
        watchdog: null,
        settled: false,
        background: options.background !== false,
        backgroundApplied: false,
      };
      records.set(key, record);
      queue.push(record);
      pumpQueue();
      return promise;
    },

    async cancel(key) {
      const record = records.get(key);
      if (record !== undefined) {
        rejectRecord(
          record,
          new CodeGraphFingerprintWorkerError(
            'canceled',
            `Code-graph fingerprint for "${key}" was canceled.`,
          ),
        );
      }
      for (const [child, childKey] of liveChildren) {
        if (childKey !== key || child === record?.child) continue;
        void registerExitWait(key, child);
        try {
          child.kill();
        } catch {}
      }
      await (pendingExitWaits.get(key) ?? Promise.resolve());
    },

    async shutdown() {
      shuttingDown = true;
      const pending = Array.from(records.values());
      const children = Array.from(liveChildren.keys());
      const childExitWaits = children.map(waitForChildExit);
      for (const record of pending) {
        rejectRecord(
          record,
          new CodeGraphFingerprintWorkerError(
            'canceled',
            'Code-graph fingerprint canceled during shutdown.',
          ),
        );
      }
      for (const child of children) {
        try {
          child.kill();
        } catch {}
      }
      await Promise.all([
        ...childExitWaits,
        ...Array.from(pendingExitWaits.values()),
      ]);
    },

    reset() {
      records.clear();
      queue.length = 0;
      active.clear();
      liveChildren.clear();
      pendingExitWaits.clear();
      shuttingDown = false;
    },
  };
}
