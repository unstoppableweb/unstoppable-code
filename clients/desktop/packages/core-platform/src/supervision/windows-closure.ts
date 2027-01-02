import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

export type WindowsClosureFamily =
  | 'git-host'
  | 'git'
  | 'identity'
  | 'acl'
  | 'native-protection';
export interface WindowsClosureEdge {
  unsafe(): void;
  close(): void;
}
export interface WindowsClosureReport {
  readonly runId: string;
  readonly started: number;
  readonly pending: number;
  readonly unsafe: boolean;
}

interface WindowsClosureContext {
  begin: WindowsClosureEdgeFactory;
  invalidate(): void;
}
const scope = new AsyncLocalStorage<WindowsClosureContext>();
type WindowsClosureEdgeFactory = (
  family: WindowsClosureFamily,
) => WindowsClosureEdge;

export function observeWindowsClosure(
  family: WindowsClosureFamily,
): WindowsClosureEdge | undefined {
  return scope.getStore()?.begin(family);
}

export function captureWindowsClosureContext(): () => boolean {
  const owner = scope.getStore();
  return (): boolean => {
    const current = scope.getStore();
    if (current !== owner) {
      owner?.invalidate();
      current?.invalidate();
      return false;
    }
    return true;
  };
}

export function createWindowsClosureWitness(): {
  run<T>(work: () => T | Promise<T>): Promise<T>;
  finalize(): WindowsClosureReport;
  accepts(report: unknown): boolean;
} {
  const runId = randomUUID();
  let started = 0;
  let pending = 0;
  let unsafe = false;
  let running = false;
  let ran = false;
  let report: WindowsClosureReport | undefined;
  const begin: WindowsClosureEdgeFactory = () => {
    if (report || !running || started >= 4096) unsafe = true;
    if (started < 4096) started++;
    pending++;
    let closed = false;
    return {
      unsafe: (): void => {
        unsafe = true;
      },
      close: (): void => {
        if (closed) unsafe = true;
        else {
          closed = true;
          pending--;
        }
      },
    };
  };
  return Object.freeze({
    async run<T>(work: () => T | Promise<T>): Promise<T> {
      if (ran || report || scope.getStore()) {
        unsafe = true;
        throw new Error('Windows closure run reused or nested');
      }
      ran = running = true;
      try {
        return await scope.run(
          {
            begin,
            invalidate: (): void => {
              unsafe = true;
            },
          },
          work,
        );
      } catch (error) {
        unsafe = true;
        throw error;
      } finally {
        running = false;
      }
    },
    finalize(): WindowsClosureReport {
      if (report || !ran || running) unsafe = true;
      report ??= Object.freeze({ runId, started, pending, unsafe });
      return report;
    },
    accepts(candidate: unknown): boolean {
      return (
        candidate === report &&
        report !== undefined &&
        ran &&
        !running &&
        !unsafe &&
        !report.unsafe &&
        started > 0 &&
        pending === 0 &&
        report.pending === 0
      );
    },
  });
}
