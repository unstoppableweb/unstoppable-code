import type { DaemonChatScope } from '../canopy-runtime/daemon-chat-commits';
import type { CommittedChatScope } from '../lib/committed-chat-scope';
import { logMainProcessWarn } from '../lib/main-process-logging';

export interface DaemonChatScopeProjection<
  State extends CommittedChatScope = CommittedChatScope,
> {
  readonly name: string;
  project(scope: DaemonChatScope, state: State): void | Promise<void>;
}

export interface DaemonChatScopeProjector {
  changed(scope: DaemonChatScope): void;
  mayHaveChanged(scope: DaemonChatScope): void;
  project(scope: DaemonChatScope): Promise<void>;
  stop(): void;
}

export interface DaemonChatScopeProjectorOptions<
  State extends CommittedChatScope = CommittedChatScope,
> {
  readonly projections: readonly DaemonChatScopeProjection<State>[];
  readonly readScope: (scope: {
    projectId: string;
    worktreeId: string;
  }) => Promise<State | null>;
  readonly minIntervalMs?: number;
  readonly quietIntervalMs?: number;
  readonly retryDelayMs?: (failures: number) => number;
  readonly warn?: (message: string, error: unknown) => void;
}

const MIN_INTERVAL_MS = 1_000;
const QUIET_INTERVAL_MS = 10_000;

export const defaultRetryDelayMs = (failures: number): number =>
  Math.min(100 * 2 ** Math.min(failures - 1, 9), 30_000);

export const logsFailure = (failures: number): boolean => failures % 20 === 1;

interface ScopeWork<State extends CommittedChatScope> {
  readonly scope: DaemonChatScope;
  due: Set<DaemonChatScopeProjection<State>>;
  changed: boolean;
  timer?: ReturnType<typeof setTimeout>;
  runAt?: number;
  running: boolean;
  endedAt?: number;
  failures: number;
  work: Promise<void>;
}

export function createDaemonChatScopeProjector<
  State extends CommittedChatScope = CommittedChatScope,
>(options: DaemonChatScopeProjectorOptions<State>): DaemonChatScopeProjector {
  const { projections, readScope } = options;
  const minIntervalMs = options.minIntervalMs ?? MIN_INTERVAL_MS;
  const quietIntervalMs = options.quietIntervalMs ?? QUIET_INTERVAL_MS;
  const retryDelayMs = options.retryDelayMs ?? defaultRetryDelayMs;
  const warn = options.warn ?? logMainProcessWarn;
  const scopes = new Map<string, ScopeWork<State>>();
  let stopped = false;

  const entryOf = (scope: DaemonChatScope): ScopeWork<State> => {
    const { workspaceId, worktreeId } = scope;
    const key = JSON.stringify([workspaceId, worktreeId]);
    let entry = scopes.get(key);
    if (!entry) {
      entry = {
        scope: { workspaceId, worktreeId },
        due: new Set(),
        changed: false,
        running: false,
        failures: 0,
        work: Promise.resolve(),
      };
      scopes.set(key, entry);
    }
    return entry;
  };

  const cancel = (entry: ScopeWork<State>): void => {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.runAt = undefined;
  };

  const runBy = (entry: ScopeWork<State>, runAt: number): void => {
    if (stopped || (entry.runAt !== undefined && entry.runAt <= runAt)) return;
    cancel(entry);
    entry.runAt = runAt;
    entry.timer = setTimeout(
      () => {
        cancel(entry);
        void flush(entry);
      },
      Math.max(0, runAt - Date.now()),
    );
    entry.timer.unref?.();
  };

  const runOnce = async (entry: ScopeWork<State>): Promise<void> => {
    if (stopped || entry.due.size === 0) return;
    const due = Array.from(entry.due);
    entry.due = new Set();
    entry.changed = false;
    entry.running = true;
    const failed: DaemonChatScopeProjection<State>[] = [];
    try {
      const state = await readScope({
        projectId: entry.scope.workspaceId,
        worktreeId: entry.scope.worktreeId,
      });
      if (state)
        for (const projection of due)
          try {
            await projection.project(entry.scope, state);
          } catch (error) {
            failed.push(projection);
            if (logsFailure(entry.failures + 1))
              warn(
                `[daemon-chat-commits] The ${projection.name} step failed; it runs again`,
                error,
              );
          }
    } catch (error) {
      failed.push(...due);
      if (logsFailure(entry.failures + 1))
        warn(
          "[daemon-chat-commits] A scope's committed chats could not be read; its steps run again",
          error,
        );
    }
    entry.running = false;
    entry.endedAt = Date.now();
    entry.failures = failed.length === 0 ? 0 : entry.failures + 1;
    if (entry.due.size > 0)
      runBy(
        entry,
        entry.endedAt + (entry.changed ? minIntervalMs : quietIntervalMs),
      );
    if (failed.length === 0) return;
    failed.forEach((projection) => entry.due.add(projection));
    runBy(entry, entry.endedAt + retryDelayMs(entry.failures));
  };

  const flush = (entry: ScopeWork<State>): Promise<void> => {
    entry.work = entry.work.then(() => runOnce(entry));
    return entry.work;
  };

  const request = (scope: DaemonChatScope, changed: boolean): void => {
    const entry = entryOf(scope);
    projections.forEach((projection) => entry.due.add(projection));
    const soon = changed || entry.endedAt === undefined;
    entry.changed ||= soon;
    if (entry.running) return;
    const rest = soon ? minIntervalMs : quietIntervalMs;
    runBy(entry, Math.max(Date.now(), (entry.endedAt ?? -Infinity) + rest));
  };

  return {
    changed: (scope): void => request(scope, true),
    mayHaveChanged: (scope): void => request(scope, false),
    project: (scope): Promise<void> => {
      const entry = entryOf(scope);
      projections.forEach((projection) => entry.due.add(projection));
      cancel(entry);
      return flush(entry);
    },
    stop: (): void => {
      stopped = true;
      Array.from(scopes.values()).forEach(cancel);
    },
  };
}
