import type { ChatTabsFile } from '@canopy/desktop-shared/types';
import type { ChatTabsWriteDelta, ChatTabsWriteObserver } from './chat-tabs';

type ProjectionResult = void | Promise<void>;

export interface ChatTabsAuxiliaryProjectionSteps {
  syncBadges(
    projectId: string,
    worktreeId: string,
    data: ChatTabsFile,
  ): ProjectionResult;
  syncWorkEntrySummary(
    projectId: string,
    worktreeId: string,
    data: ChatTabsFile,
    isCurrent: (() => boolean) | undefined,
  ): Promise<void>;
  publishRuntimeStatus(
    projectId: string,
    worktreeId: string,
    data: ChatTabsFile,
  ): void;
  publishScope(
    projectId: string,
    worktreeId: string,
    data: ChatTabsFile,
    delta: ChatTabsWriteDelta | undefined,
  ): ProjectionResult;
  nudgeSummary(projectId: string, worktreeId: string): void;
  logRetry(message: string, error: unknown): void;
  schedule?: (
    callback: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
}

type DetachedStep = 'badges' | 'scope';

const DETACHED_STEP_LABELS: Record<DetachedStep, string> = {
  badges: 'Chat badge',
  scope: 'Portal',
};

const NO_TAB_CHANGES: ChatTabsWriteDelta = {
  changedTabIds: [],
  removedTabIds: [],
};

interface SummaryRetry {
  failures: number;
  timer?: ReturnType<typeof setTimeout>;
}

interface DetachedStepRetry {
  failures: number;
  full: boolean;
  tabIds: Set<string>;
  timer?: ReturnType<typeof setTimeout>;
}

interface ProjectionScope {
  projectId: string;
  worktreeId: string;
  latest?: { data: ChatTabsFile; isCurrent: (() => boolean) | undefined };
  running: number;
  retries: Map<DetachedStep, DetachedStepRetry>;
  countedFailures: Map<DetachedStep, number>;
}

const retryDelayMs = (failures: number): number =>
  Math.min(100 * 2 ** Math.min(failures - 1, 9), 30_000);

function foldRetainedTabs(
  data: ChatTabsFile,
  retained: ReadonlySet<string>,
  delta: ChatTabsWriteDelta,
): ChatTabsWriteDelta {
  const changed = new Set(delta.changedTabIds);
  const removed = new Set(delta.removedTabIds);
  const present = new Set(data.tabs.map((tab) => tab.id));
  for (const id of Array.from(retained)) {
    if (changed.has(id) || removed.has(id)) continue;
    if (present.has(id)) changed.add(id);
    else removed.add(id);
  }
  return {
    changedTabIds: Array.from(changed),
    removedTabIds: Array.from(removed),
  };
}

export function createChatTabsAuxiliaryProjectionObserver(
  steps: ChatTabsAuxiliaryProjectionSteps,
): ChatTabsWriteObserver {
  const schedule =
    steps.schedule ??
    ((callback: () => void, delayMs: number): ReturnType<typeof setTimeout> =>
      setTimeout(callback, delayMs));
  const summaryRetries = new Map<string, SummaryRetry>();
  const scopes = new Map<string, ProjectionScope>();

  const invokeDetachedStep = (
    step: DetachedStep,
    scope: ProjectionScope,
    data: ChatTabsFile,
    delta: ChatTabsWriteDelta | undefined,
  ): ProjectionResult => {
    switch (step) {
      case 'badges':
        return steps.syncBadges(scope.projectId, scope.worktreeId, data);
      case 'scope':
        return steps.publishScope(
          scope.projectId,
          scope.worktreeId,
          data,
          delta,
        );
    }
  };

  const releaseScope = (key: string, scope: ProjectionScope): void => {
    if (scope.running > 0) return;
    for (const retry of Array.from(scope.retries.values())) {
      if (retry.timer) return;
    }
    scope.latest = undefined;
    if (scope.retries.size === 0 && scopes.get(key) === scope) {
      scopes.delete(key);
    }
  };

  const settleDetachedStep = (
    key: string,
    scope: ProjectionScope,
    step: DetachedStep,
    failure:
      | {
          error: unknown;
          delta: ChatTabsWriteDelta | undefined;
          countedAtStart: number;
        }
      | undefined,
  ): void => {
    scope.running -= 1;
    const retry = scope.retries.get(step);
    if (!failure) {
      if (retry && !retry.timer && !retry.full && retry.tabIds.size === 0) {
        scope.retries.delete(step);
      }
      releaseScope(key, scope);
      return;
    }
    const next = retry ?? { failures: 0, full: false, tabIds: new Set() };
    scope.retries.set(step, next);
    if (failure.delta) {
      failure.delta.changedTabIds.forEach((id) => next.tabIds.add(id));
      failure.delta.removedTabIds.forEach((id) => next.tabIds.add(id));
    } else {
      next.full = true;
    }
    const counted = scope.countedFailures.get(step) ?? 0;
    if (next.failures === 0 || counted === failure.countedAtStart) {
      scope.countedFailures.set(step, counted + 1);
      next.failures += 1;
      steps.logRetry(
        `[chat-state] ${DETACHED_STEP_LABELS[step]} projection failed (attempt ${next.failures}); retry scheduled:`,
        failure.error,
      );
    }
    if (!next.timer) {
      const timer = schedule(() => {
        if (next.timer !== timer) return;
        next.timer = undefined;
        const latest = scope.latest;
        if (!latest || latest.isCurrent?.() === false) {
          releaseScope(key, scope);
          return;
        }
        runDetachedStep(key, scope, step, latest.data, NO_TAB_CHANGES);
      }, retryDelayMs(next.failures));
      timer.unref?.();
      next.timer = timer;
    }
    releaseScope(key, scope);
  };

  const runDetachedStep = (
    key: string,
    scope: ProjectionScope,
    step: DetachedStep,
    data: ChatTabsFile,
    delta: ChatTabsWriteDelta | undefined,
  ): void => {
    const retry = scope.retries.get(step);
    let runDelta = delta;
    if (retry) {
      if (retry.timer) {
        clearTimeout(retry.timer);
        retry.timer = undefined;
      }
      runDelta =
        retry.full || !delta
          ? undefined
          : foldRetainedTabs(data, retry.tabIds, delta);
      retry.full = false;
      retry.tabIds.clear();
    }
    scope.running += 1;
    const countedAtStart = scope.countedFailures.get(step) ?? 0;
    const result = (async (): Promise<void> => {
      await invokeDetachedStep(step, scope, data, runDelta);
    })();
    void result.then(
      () => settleDetachedStep(key, scope, step, undefined),
      (error: unknown) =>
        settleDetachedStep(key, scope, step, {
          error,
          delta: runDelta,
          countedAtStart,
        }),
    );
  };

  const syncSummary = async (
    key: string,
    projectId: string,
    worktreeId: string,
    data: ChatTabsFile,
    isCurrent: (() => boolean) | undefined,
    retried: boolean,
  ): Promise<void> => {
    const retry = summaryRetries.get(key);
    if (retry?.timer) {
      clearTimeout(retry.timer);
      retry.timer = undefined;
    }
    try {
      await steps.syncWorkEntrySummary(projectId, worktreeId, data, isCurrent);
    } catch (error) {
      if (isCurrent?.() === false) return;
      const next = summaryRetries.get(key) ?? { failures: 0 };
      if (next.timer) return;
      next.failures += 1;
      const timer = schedule(() => {
        if (next.timer !== timer) return;
        next.timer = undefined;
        if (isCurrent?.() === false) {
          if (summaryRetries.get(key) === next) summaryRetries.delete(key);
          return;
        }
        void syncSummary(key, projectId, worktreeId, data, isCurrent, true);
      }, retryDelayMs(next.failures));
      timer.unref?.();
      next.timer = timer;
      summaryRetries.set(key, next);
      steps.logRetry(
        `[chat-state] Work Entry summary failed (attempt ${next.failures}); retry scheduled:`,
        error,
      );
      return;
    }
    if (isCurrent?.() === false) return;
    if (summaryRetries.get(key)?.timer) return;
    summaryRetries.delete(key);
    if (retried) steps.nudgeSummary(projectId, worktreeId);
  };

  return async (projectId, worktreeId, data, delta, _revision, isCurrent) => {
    if (isCurrent?.() === false) return;
    const key = `${projectId}\u0000${worktreeId}`;
    let scope = scopes.get(key);
    if (!scope) {
      scope = {
        projectId,
        worktreeId,
        running: 0,
        retries: new Map(),
        countedFailures: new Map(),
      };
      scopes.set(key, scope);
    }
    scope.latest = { data, isCurrent };
    scope.running += 1;
    try {
      runDetachedStep(key, scope, 'badges', data, delta);
      await syncSummary(key, projectId, worktreeId, data, isCurrent, false);
      if (isCurrent?.() === false) return;
      steps.publishRuntimeStatus(projectId, worktreeId, data);
      runDetachedStep(key, scope, 'scope', data, delta);
    } finally {
      scope.running -= 1;
      releaseScope(key, scope);
    }
  };
}
