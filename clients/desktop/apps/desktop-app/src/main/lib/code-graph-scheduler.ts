import { existsSync } from 'node:fs';
import { isPipelineEditorChatScope } from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  cancelBuild,
  isCodeGraphBuildPending,
} from '../code-graph/build-runner';
import {
  cancelCodeGraphFingerprint,
  runCodeGraphWorkerFingerprint,
} from '../code-graph/fingerprint-runner';
import { isCodeGraphAvailableForWorkspace } from './code-graph-availability';
import { isE2eBuild } from './e2e-gate';
import { isCoworkWorkspace } from './workspace-registry';
import {
  cancelScheduledCodeGraphBuilds,
  startScheduledCodeGraphBuild,
} from '../code-graph/scheduled-builds';
import { getWorktreeCodeGraphDbPath } from '@canopy/desktop-shared/node/code-graph/worktree-paths';
import { resolveWorktreeCwd } from './resolve-worktree';
import { resolveWorktreeCodeGraphRepositories } from './worktree-repo-entries';
import {
  CODE_GRAPH_EXTRACTOR_VERSION,
  CODE_GRAPH_SCHEMA_VERSION,
} from '@canopy/desktop-shared/types/code-graph';
import {
  clearCodeGraphWorktreeFingerprintCache,
  readPersistedCodeGraphWorktreeFingerprintSnapshot,
} from './code-graph-worktree-fingerprint';
import { readAllSidebarItems } from './sidebar-items';
import {
  clearCodeGraphFirstRequest,
  noteCodeGraphFirstRequest,
} from './code-graph-build-diagnostics';

export type CodeGraphBuildReason = 'worktree-created' | 'refresh';

export type CodeGraphRefreshSource =
  | 'worktree-created'
  | 'turn-diff'
  | 'diff-stats'
  | 'edit-during-build'
  | 'availability-reconcile'
  | 'unspecified';

export interface ScheduleCodeGraphBuildOptions {
  projectId: string;
  worktreeId: string;
  reason: CodeGraphBuildReason;
  debounceMs?: number;
  source?: CodeGraphRefreshSource;
}

const PERFORMANCE_SCHEDULER_ENV = 'CANOPY_PERFORMANCE_CODE_GRAPH_SCHEDULER';

export function isCodeGraphPerformanceSchedulerEnabled(
  e2eEnabled = isE2eBuild(),
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return e2eEnabled && env[PERFORMANCE_SCHEDULER_ENV] === '1';
}

const DEFAULT_CREATION_DEBOUNCE_MS = 5_000;
const DEFAULT_REFRESH_DEBOUNCE_MS = 20_000;

interface PendingBuildTimer {
  timer: ReturnType<typeof setTimeout>;
  deadline: number;
  projectId: string;
  worktreeId: string;
  reason: CodeGraphBuildReason;
  source: CodeGraphRefreshSource;
  requestedAt: number;
}

const debounceTimers = new Map<string, PendingBuildTimer>();
const inFlight = new Set<string>();
const pendingRefire = new Map<
  string,
  {
    reason: CodeGraphBuildReason;
    source: CodeGraphRefreshSource;
    requestedAt: number;
  }
>();
const canceled = new Set<string>();
const postCreateRefreshDeferred = new Map<string, symbol>();
const cancellationVersions = new Map<string, number>();

function buildKey(projectId: string, worktreeId: string): string {
  return `${projectId}/${worktreeId}`;
}

function isSchedulableWorktree(projectId: string, worktreeId: string): boolean {
  if (isCoworkWorkspace(projectId)) {
    return false;
  }
  return !(
    isBotProjectId(projectId) ||
    isPipelineEditorChatScope(projectId, worktreeId)
  );
}

export function scheduleCodeGraphBuild(
  options: ScheduleCodeGraphBuildOptions,
): void {
  if (isE2eBuild() && !isCodeGraphPerformanceSchedulerEnabled()) {
    return;
  }
  if (!isSchedulableWorktree(options.projectId, options.worktreeId)) {
    return;
  }
  if (!isCodeGraphAvailableForWorkspace(options.projectId)) {
    return;
  }

  const key = buildKey(options.projectId, options.worktreeId);
  if (options.reason === 'worktree-created') {
    postCreateRefreshDeferred.delete(key);
  }
  if (options.reason === 'refresh' && canceled.has(key)) {
    return;
  }
  canceled.delete(key);
  const source =
    options.source ??
    (options.reason === 'worktree-created'
      ? 'worktree-created'
      : 'unspecified');
  const debounceMs =
    options.debounceMs ??
    (options.reason === 'refresh'
      ? DEFAULT_REFRESH_DEBOUNCE_MS
      : DEFAULT_CREATION_DEBOUNCE_MS);
  const requestedAt = Date.now();
  const deadline = requestedAt + debounceMs;
  const existingTimer = debounceTimers.get(key);
  if (existingTimer?.deadline !== undefined) {
    if (
      (existingTimer.reason === 'worktree-created' &&
        existingTimer.deadline <= deadline) ||
      (options.reason === 'worktree-created' &&
        existingTimer.deadline <= deadline)
    ) {
      return;
    }
    clearTimeout(existingTimer.timer);
  }
  const firstRequestedAt = Math.min(
    existingTimer?.requestedAt ?? requestedAt,
    requestedAt,
  );
  const timer = setTimeout(() => {
    debounceTimers.delete(key);
    if (!isCodeGraphAvailableForWorkspace(options.projectId)) {
      return;
    }
    void runCodeGraphBuild(
      options.projectId,
      options.worktreeId,
      options.reason,
      source,
      firstRequestedAt,
    );
  }, debounceMs);
  debounceTimers.set(key, {
    timer,
    deadline,
    projectId: options.projectId,
    worktreeId: options.worktreeId,
    reason: options.reason,
    source,
    requestedAt: firstRequestedAt,
  });
}

export async function runCodeGraphPerformanceBuild(options: {
  projectId: string;
  worktreeId: string;
}): Promise<boolean> {
  if (!isCodeGraphPerformanceSchedulerEnabled()) {
    return false;
  }
  await runCodeGraphBuild(
    options.projectId,
    options.worktreeId,
    'refresh',
    'unspecified',
    Date.now(),
  );
  return true;
}

export function scheduleCodeGraphFollowupBuild(
  options: Omit<ScheduleCodeGraphBuildOptions, 'reason'>,
): void {
  if (canceled.has(buildKey(options.projectId, options.worktreeId))) {
    return;
  }
  scheduleCodeGraphBuild({
    ...options,
    reason: 'refresh',
    source: options.source ?? 'edit-during-build',
  });
}

export function nudgeCodeGraphRefreshAfterDiffStats(
  projectId: string,
  worktreeId: string,
): void {
  if (
    isE2eBuild() ||
    !isCodeGraphAvailableForWorkspace(projectId) ||
    !isSchedulableWorktree(projectId, worktreeId)
  ) {
    return;
  }
  if (!existsSync(getWorktreeCodeGraphDbPath(projectId, worktreeId))) {
    return;
  }
  if (postCreateRefreshDeferred.has(buildKey(projectId, worktreeId))) {
    return;
  }
  scheduleCodeGraphBuild({
    projectId,
    worktreeId,
    reason: 'refresh',
    source: 'diff-stats',
  });
}

export function deferCodeGraphRefreshUntilPostCreateSetup(
  projectId: string,
  worktreeId: string,
): () => void {
  const key = buildKey(projectId, worktreeId);
  const token = Symbol(key);
  postCreateRefreshDeferred.set(key, token);
  return (): void => {
    if (postCreateRefreshDeferred.get(key) === token) {
      postCreateRefreshDeferred.delete(key);
    }
  };
}

export function cancelCodeGraphBuilds(
  projectId: string,
  worktreeId: string,
  reason: 'canceled' | 'unavailable' = 'canceled',
): void {
  const key = buildKey(projectId, worktreeId);
  const existingTimer = debounceTimers.get(key);
  if (existingTimer) {
    clearTimeout(existingTimer.timer);
    debounceTimers.delete(key);
  }
  pendingRefire.delete(key);
  postCreateRefreshDeferred.delete(key);
  clearCodeGraphFirstRequest(key);
  canceled.add(key);
  cancellationVersions.set(key, (cancellationVersions.get(key) ?? 0) + 1);
  clearCodeGraphWorktreeFingerprintCache(
    getWorktreeCodeGraphDbPath(projectId, worktreeId),
  );
  cancelScheduledCodeGraphBuilds(
    projectId,
    worktreeId,
    reason === 'unavailable'
      ? 'Code graph generation is unavailable for this project.'
      : "This worktree's graph builds were canceled.",
  );
  if (reason === 'unavailable') {
    void cancelBuild(key, {
      reason,
      message: 'Code graph generation is unavailable for this project.',
    });
  } else {
    void cancelBuild(key);
  }
  void cancelCodeGraphFingerprint(key);
}

export async function reconcileCodeGraphSchedulerAvailability(): Promise<void> {
  for (const pending of Array.from(debounceTimers.values())) {
    if (!isCodeGraphAvailableForWorkspace(pending.projectId)) {
      cancelCodeGraphBuilds(
        pending.projectId,
        pending.worktreeId,
        'unavailable',
      );
    }
  }
  for (const key of Array.from(inFlight)) {
    const [projectId, worktreeId] = key.split('/');
    if (
      projectId &&
      worktreeId &&
      !isCodeGraphAvailableForWorkspace(projectId)
    ) {
      cancelCodeGraphBuilds(projectId, worktreeId, 'unavailable');
    }
  }

  const { items } = await readAllSidebarItems();
  for (const item of items) {
    if (item.type === 'cowork' || !isCodeGraphAvailableForWorkspace(item.id)) {
      continue;
    }
    for (const worktree of item.worktrees) {
      scheduleCodeGraphBuild({
        projectId: item.id,
        worktreeId: worktree.uuid,
        reason: 'worktree-created',
        debounceMs: 0,
        source: 'availability-reconcile',
      });
    }
  }
}

async function runCodeGraphBuild(
  projectId: string,
  worktreeId: string,
  reason: CodeGraphBuildReason,
  source: CodeGraphRefreshSource,
  requestedAt: number,
): Promise<void> {
  const key = buildKey(projectId, worktreeId);
  const cancellationVersion = cancellationVersions.get(key) ?? 0;
  if (!isCodeGraphAvailableForWorkspace(projectId)) {
    return;
  }
  if (inFlight.has(key)) {
    pendingRefire.set(key, {
      reason,
      source,
      requestedAt: Math.min(
        pendingRefire.get(key)?.requestedAt ?? requestedAt,
        requestedAt,
      ),
    });
    return;
  }

  inFlight.add(key);

  try {
    const fingerprintStartedAtMs = Date.now();
    let observedFingerprint: string;
    let observedFingerprintMs: number;
    try {
      const worktreePath = resolveWorktreeCwd(projectId, worktreeId);
      const repositories = await resolveWorktreeCodeGraphRepositories(
        projectId,
        worktreePath,
      );
      const response = await runCodeGraphWorkerFingerprint(key, repositories);
      if (!response.ok) {
        throw new Error(response.message);
      }
      observedFingerprint = response.fingerprint;
      const dbPath = getWorktreeCodeGraphDbPath(projectId, worktreeId);
      let persistedFingerprint =
        await readPersistedCodeGraphWorktreeFingerprintSnapshot(dbPath, key);
      if (
        persistedFingerprint.cacheHit &&
        persistedFingerprint.derivedPending === true &&
        !isCodeGraphBuildPending(key)
      ) {
        clearCodeGraphWorktreeFingerprintCache(dbPath);
        persistedFingerprint =
          await readPersistedCodeGraphWorktreeFingerprintSnapshot(dbPath, key);
      }
      if (!persistedFingerprint.readFailed) {
        if (persistedFingerprint.completed) clearCodeGraphFirstRequest(key);
        else noteCodeGraphFirstRequest(key, requestedAt);
      }
      if (persistedFingerprint.readFailed) {
        return;
      }
      if (
        persistedFingerprint.schemaVersion !== null &&
        persistedFingerprint.schemaVersion > CODE_GRAPH_SCHEMA_VERSION
      ) {
        return;
      }
      observedFingerprintMs = Date.now() - fingerprintStartedAtMs;
      const derivedLeftPending =
        persistedFingerprint.derivedPending === true &&
        !isCodeGraphBuildPending(key);
      if (
        observedFingerprint === persistedFingerprint.fingerprint &&
        persistedFingerprint.schemaVersion === CODE_GRAPH_SCHEMA_VERSION &&
        persistedFingerprint.extractorVersion ===
          CODE_GRAPH_EXTRACTOR_VERSION &&
        !derivedLeftPending
      ) {
        return;
      }
    } catch {
      return;
    }

    await startScheduledCodeGraphBuild({
      projectId,
      worktreeId,
      trigger: reason,
      refreshSource: source,
      observedFingerprint,
      observedFingerprintMs,
      available: () => isCodeGraphAvailableForWorkspace(projectId),
      canceled: () =>
        cancellationVersion !== (cancellationVersions.get(key) ?? 0) ||
        canceled.has(key),
    });
  } catch {
  } finally {
    inFlight.delete(key);
    const wasCanceled = canceled.has(key);
    const refire = pendingRefire.get(key);
    pendingRefire.delete(key);
    if (
      refire !== undefined &&
      !wasCanceled &&
      isCodeGraphAvailableForWorkspace(projectId)
    ) {
      void runCodeGraphBuild(
        projectId,
        worktreeId,
        refire.reason,
        refire.source,
        refire.requestedAt,
      );
    }
  }
}
