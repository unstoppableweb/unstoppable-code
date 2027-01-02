import {
  withW5CommitLocks,
  acquireW5RepositoryLocks,
  outsideW5CommitLocks,
  type W5RepositoryLock,
} from './repository-locks';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { W5StorageTarget } from './storage-target';
import type { W5CommitRequest, W5Resource } from './commit-log';

export interface W5CommitOptions {
  operation: string;
  locks?: readonly W5RepositoryLock[];
  fenceLockedFiles?: boolean;
  expectedRevisions?: W5CommitRequest['expectedRevisions'];
  receipt?: W5CommitRequest['receipt'];
  reservationId?: string;
  outcome?: unknown;
  beforeDecision?: () => void;
}

export interface W5ObservedFile {
  path: string;
  contents: string | null;
  previousRaw: string | null;
}

export type W5StagedFile = W5ObservedFile;

export interface W5CommitScope {
  options: W5CommitOptions;
  files: Map<string, W5StagedFile>;
  observed: Map<string, W5ObservedFile>;
  advance: Map<string, W5Resource>;
  storage: Map<string, W5StorageTarget>;
  afterCommit: Array<() => void | Promise<void>>;
  afterApply: Array<() => void | Promise<void>>;
  onAbort: Array<() => void>;
  closed: boolean;
  store: object;
}

const context = new AsyncLocalStorage<W5CommitScope>();

const settling = new Map<string, Set<Promise<void>>>();

export function w5CommitsSettling(path: string): Promise<void>[] {
  return Array.from(settling.get(path) ?? []);
}

function markSettling(paths: readonly string[]): () => void {
  let done = (): void => {};
  const promise = new Promise<void>((resolve) => {
    done = resolve;
  });
  for (const path of paths) {
    const entries = settling.get(path) ?? new Set<Promise<void>>();
    settling.set(path, entries);
    entries.add(promise);
  }
  return (): void => {
    for (const path of paths) {
      const entries = settling.get(path);
      entries?.delete(promise);
      if (entries?.size === 0) settling.delete(path);
    }
    done();
  };
}

export function currentW5CommitScope(): W5CommitScope | undefined {
  const scope = context.getStore();
  if (scope?.closed) throw new Error('The W5 commit scope has finished');
  return scope;
}

export function outsideW5CommitScope<T>(work: () => T): T {
  return context.exit(() => outsideW5CommitLocks(work));
}

export async function afterW5Commit(
  work: () => void | Promise<void>,
): Promise<void> {
  const scope = currentW5CommitScope();
  if (scope) scope.afterCommit.push(work);
  else await work();
}

export async function afterW5Apply(
  work: () => void | Promise<void>,
): Promise<void> {
  const scope = currentW5CommitScope();
  if (scope) scope.afterApply.push(work);
  else await work();
}

export function onW5Abort(undo: () => void): void {
  currentW5CommitScope()?.onAbort.push(undo);
}

export function setW5CommitOutcome(outcome: unknown): void {
  const scope = currentW5CommitScope();
  if (!scope) throw new Error('A W5 outcome requires a commit scope');
  scope.options.outcome = outcome;
}

export async function runW5Commit<T>(
  store: object,
  options: W5CommitOptions,
  work: () => Promise<T>,
  commit: (scope: W5CommitScope) => Promise<void>,
): Promise<T> {
  const outer = currentW5CommitScope();
  if (outer) {
    if (outer.store !== store) throw new Error('A W5 scope cannot span stores');
    if (options.receipt || options.reservationId)
      throw new Error('A keyed W5 decision cannot join another commit scope');
    outer.options.expectedRevisions = [
      ...(outer.options.expectedRevisions ?? []),
      ...(options.expectedRevisions ?? []),
    ];
    await acquireW5RepositoryLocks(options.locks ?? []);
    return work();
  }
  const scope: W5CommitScope = {
    options: { ...options },
    files: new Map(),
    observed: new Map(),
    advance: new Map(),
    storage: new Map(),
    afterCommit: [],
    afterApply: [],
    onAbort: [],
    closed: false,
    store,
  };
  let settled = (): void => {};
  try {
    const result = await withW5CommitLocks(
      options.locks ?? [],
      async (): Promise<T> => {
        let value: T;
        try {
          value = await context.run(scope, work);
          scope.closed = true;
          await commit(scope);
        } catch (error) {
          for (const undo of scope.onAbort.reverse()) undo();
          throw error;
        } finally {
          scope.closed = true;
        }
        for (const callback of scope.afterApply) await callback();
        settled = markSettling(Array.from(scope.files.keys()));
        return value;
      },
    );
    for (const callback of scope.afterCommit) await callback();
    return result;
  } finally {
    settled();
  }
}
