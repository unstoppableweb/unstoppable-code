import path from 'node:path';
import type {
  ChatTabsFile,
  RemoteControlTarget,
  WorktreeData,
} from '@canopy/desktop-shared/types';
import { listExecutionSummariesForArchival } from '@canopy/execution-engine/node/pipelines/executor/execution-state';
import type {
  ExecutionState,
  ExecutionSummary,
} from '@canopy/execution-engine/types/pipeline';
import {
  getAllActiveSessionInfos,
  listBackgroundWorkTargets,
} from '@canopy/core-runtime/node/agent/session';
import { listActiveHookRunTargets } from '../lib/hook-runner';
import { getDataDir } from '../lib/paths';
import { listTrackedShellScripts } from '../lib/script-runner';
import { deriveWorktreeChatBadgesSummary } from '../lib/chat-badge-sync';
import { subscribeDurablePausedPipelinesChanged } from '../pipelines/paused-pipeline-cache-signal';
import {
  clearBroadcastPipelineExecutionTracking,
  listBroadcastPausedPipelineTargets,
  subscribePipelineLifecycleTransitions,
  type PipelineExecutionTarget,
} from '../pipelines/pipeline-execution-event-broadcaster';
import { getActivePipelineExecutionHandles } from '../pipelines/pipeline-execution-registry';
import { workerTerminal } from '../terminal/worker-terminal';
import {
  daemonChatScopeStatus,
  type DaemonChatScopeStatus,
} from './daemon-chat-scope-status';
import { requestDesktopSessionSnapshotInvalidation } from './desktop-session-snapshot-invalidation';

export interface WorktreeRuntimeStatus {
  isStreaming?: boolean;
  hasBackgroundWork?: true;
  backgroundTasks?: number;
  hasUnread?: boolean;
  awaitingApproval?: boolean;
  lastActivityAt?: string;
  pipelineStatus?: 'running' | 'paused';
  terminalStatus?: 'running';
  scriptStatus?: 'running';
  hookStatus?: 'running';
  isRunningRun?: boolean;
}

export interface WorktreeRuntimeStatusOptions {
  includeSettledPausedPipelines?: boolean;
}

interface WorktreeRuntimeStatusInput {
  workspaceId: string;
  worktree: WorktreeData;
}

interface SessionStatus {
  isStreaming: boolean;
  hasBackgroundWork?: boolean;
  backgroundTasks?: number;
  lastActivityAt?: number;
}

interface PersistedStatus {
  hasUnread?: boolean;
  awaitingApproval?: boolean;
  lastActivityAt?: number;
}

interface MirroredBadges {
  hasUnread: boolean;
  awaitingApproval: boolean;
}

const persistedStatuses = new Map<string, PersistedStatus>();
const mirroredBadges = new Map<string, MirroredBadges>();

interface DurablePausedPipelineEntry extends PipelineExecutionTarget {
  ancestorIds: readonly string[];
}

const durablePausedByExecutionId = new Map<
  string,
  DurablePausedPipelineEntry
>();
const liveNonTerminalParentByExecutionId = new Map<
  string,
  string | undefined
>();
let durablePausedHydrated = false;
let durablePausedHydration: Promise<boolean> | null = null;
let durablePausedHydrationEpoch = 0;
let hydratedExecutionsDir: string | null = null;
let inFlightHydrationNonPausedIds: Set<string> | null = null;
let inFlightHydrationTerminalIds: Set<string> | null = null;
let inFlightHydrationLivePaused: Map<
  string,
  DurablePausedPipelineEntry
> | null = null;

function getExecutionsDir(): string {
  return path.join(getDataDir(), 'pipeline-executions');
}

function isTerminalPipelineStatus(status: ExecutionSummary['status']): boolean {
  return status === 'success' || status === 'failure' || status === 'cancelled';
}

function resolveHydratedAncestorIds(
  summary: ExecutionSummary,
  summaryById: ReadonlyMap<string, ExecutionSummary>,
  terminalIds: ReadonlySet<string>,
): string[] | null {
  const ancestors: string[] = [];
  const visited = new Set<string>([summary.id]);
  let parentId = summary.parent_execution_id;
  while (parentId !== undefined) {
    if (visited.has(parentId) || terminalIds.has(parentId)) {
      return null;
    }
    visited.add(parentId);
    const parent = summaryById.get(parentId);
    if (!parent || isTerminalPipelineStatus(parent.status)) {
      return null;
    }
    ancestors.push(parentId);
    parentId = parent.parent_execution_id;
  }
  return ancestors;
}

function resolveLivePausedAncestorIds(
  executionId: string,
  parentExecutionId: string | undefined,
): string[] | null {
  if (parentExecutionId === undefined) {
    return [];
  }
  const activeById = new Map<string, ExecutionState>();
  for (const handle of getActivePipelineExecutionHandles()) {
    const state = handle.getState();
    activeById.set(state.id, state);
  }
  const ancestors: string[] = [];
  const visited = new Set<string>([executionId]);
  let currentParentId: string | undefined = parentExecutionId;
  while (currentParentId !== undefined) {
    if (
      visited.has(currentParentId) ||
      inFlightHydrationTerminalIds?.has(currentParentId)
    ) {
      return null;
    }
    visited.add(currentParentId);
    if (liveNonTerminalParentByExecutionId.has(currentParentId)) {
      ancestors.push(currentParentId);
      currentParentId = liveNonTerminalParentByExecutionId.get(currentParentId);
      continue;
    }
    const activeParent = activeById.get(currentParentId);
    if (activeParent && !isTerminalPipelineStatus(activeParent.status)) {
      ancestors.push(currentParentId);
      currentParentId = activeParent.parent_execution_id;
      continue;
    }
    const durableParent = durablePausedByExecutionId.get(currentParentId);
    if (durableParent) {
      ancestors.push(currentParentId);
      for (const ancestorId of durableParent.ancestorIds) {
        if (
          visited.has(ancestorId) ||
          inFlightHydrationTerminalIds?.has(ancestorId)
        ) {
          return null;
        }
        visited.add(ancestorId);
        ancestors.push(ancestorId);
      }
      return ancestors;
    }
    return null;
  }
  return ancestors;
}

function prunePausedMapForTerminalExecution(
  map: Map<string, DurablePausedPipelineEntry>,
  executionId: string,
): void {
  map.delete(executionId);
  for (const [id, entry] of Array.from(map.entries())) {
    if (entry.ancestorIds.includes(executionId)) {
      map.delete(id);
    }
  }
}

function pruneLiveNonTerminalAncestry(executionId: string): void {
  liveNonTerminalParentByExecutionId.delete(executionId);
  const removed = new Set<string>([executionId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [id, parentId] of Array.from(
      liveNonTerminalParentByExecutionId.entries(),
    )) {
      if (parentId !== undefined && removed.has(parentId)) {
        liveNonTerminalParentByExecutionId.delete(id);
        removed.add(id);
        changed = true;
      }
    }
  }
}

function clearDurablePausedCacheState(): void {
  durablePausedHydrationEpoch += 1;
  durablePausedHydration = null;
  durablePausedHydrated = false;
  hydratedExecutionsDir = null;
  inFlightHydrationNonPausedIds = null;
  inFlightHydrationTerminalIds = null;
  inFlightHydrationLivePaused = null;
  durablePausedByExecutionId.clear();
}

async function ensureDurablePausedPipelinesHydrated(): Promise<void> {
  const executionsDir = getExecutionsDir();
  if (
    hydratedExecutionsDir !== null &&
    hydratedExecutionsDir !== executionsDir
  ) {
    clearDurablePausedCacheState();
  }
  while (!durablePausedHydrated) {
    if (durablePausedHydration) {
      const failed = await durablePausedHydration;
      if (failed && !durablePausedHydrated && durablePausedHydration === null) {
        return;
      }
      continue;
    }
    const epoch = ++durablePausedHydrationEpoch;
    const nonPausedDuringRead = new Set<string>();
    const terminalDuringRead = new Set<string>();
    const livePausedDuringRead = new Map<string, DurablePausedPipelineEntry>();
    inFlightHydrationNonPausedIds = nonPausedDuringRead;
    inFlightHydrationTerminalIds = terminalDuringRead;
    inFlightHydrationLivePaused = livePausedDuringRead;
    const run: Promise<boolean> = listExecutionSummariesForArchival(
      executionsDir,
    )
      .then(({ summaries, unreadableFiles }): boolean => {
        if (
          epoch !== durablePausedHydrationEpoch ||
          durablePausedHydration !== run
        ) {
          return false;
        }
        const summaryById = new Map<string, ExecutionSummary>();
        for (const summary of summaries) {
          summaryById.set(summary.id, summary);
        }
        durablePausedByExecutionId.clear();
        for (const summary of summaries) {
          if (
            summary.status === 'paused' &&
            summary.project_id &&
            summary.worktree_id &&
            !nonPausedDuringRead.has(summary.id)
          ) {
            const ancestorIds = resolveHydratedAncestorIds(
              summary,
              summaryById,
              terminalDuringRead,
            );
            if (ancestorIds !== null) {
              durablePausedByExecutionId.set(summary.id, {
                projectId: summary.project_id,
                worktreeId: summary.worktree_id,
                ancestorIds,
              });
            }
          }
        }
        for (const [id, entry] of livePausedDuringRead) {
          durablePausedByExecutionId.set(id, entry);
        }
        hydratedExecutionsDir = executionsDir;
        if (unreadableFiles.length > 0) {
          return true;
        }
        durablePausedHydrated = true;
        return false;
      })
      .catch((): boolean => true)
      .finally((): void => {
        if (inFlightHydrationNonPausedIds === nonPausedDuringRead) {
          inFlightHydrationNonPausedIds = null;
        }
        if (inFlightHydrationTerminalIds === terminalDuringRead) {
          inFlightHydrationTerminalIds = null;
        }
        if (inFlightHydrationLivePaused === livePausedDuringRead) {
          inFlightHydrationLivePaused = null;
        }
        if (durablePausedHydration === run) durablePausedHydration = null;
      });
    durablePausedHydration = run;
    const failed = await run;
    if (failed && !durablePausedHydrated && durablePausedHydration === null) {
      return;
    }
  }
}

function invalidateDurablePausedPipelinesCache(
  executionIds?: readonly string[],
): void {
  if (executionIds && executionIds.length > 0) {
    clearBroadcastPipelineExecutionTracking(executionIds);
    for (const executionId of executionIds) {
      pruneLiveNonTerminalAncestry(executionId);
    }
  }
  clearDurablePausedCacheState();
  requestDesktopSessionSnapshotInvalidation('pipeline.lifecycle');
}

subscribeDurablePausedPipelinesChanged(invalidateDurablePausedPipelinesCache);
subscribePipelineLifecycleTransitions((event): void => {
  const nextStatus = event.state.status;
  const isTerminal =
    event.type === 'execution.completed' ||
    event.type === 'execution.cancelled' ||
    event.type === 'execution.failed' ||
    nextStatus === 'success' ||
    nextStatus === 'failure' ||
    nextStatus === 'cancelled';
  if (isTerminal) {
    pruneLiveNonTerminalAncestry(event.executionId);
    prunePausedMapForTerminalExecution(
      durablePausedByExecutionId,
      event.executionId,
    );
    if (inFlightHydrationLivePaused) {
      prunePausedMapForTerminalExecution(
        inFlightHydrationLivePaused,
        event.executionId,
      );
    }
    inFlightHydrationNonPausedIds?.add(event.executionId);
    inFlightHydrationTerminalIds?.add(event.executionId);
    return;
  }
  liveNonTerminalParentByExecutionId.set(
    event.executionId,
    event.state.parent_execution_id,
  );
  if (
    nextStatus === 'paused' &&
    event.state.project_id &&
    event.state.worktree_id
  ) {
    const ancestorIds = resolveLivePausedAncestorIds(
      event.executionId,
      event.state.parent_execution_id,
    );
    if (ancestorIds !== null) {
      const entry: DurablePausedPipelineEntry = {
        projectId: event.state.project_id,
        worktreeId: event.state.worktree_id,
        ancestorIds,
      };
      inFlightHydrationNonPausedIds?.delete(event.executionId);
      inFlightHydrationLivePaused?.set(event.executionId, entry);
      durablePausedByExecutionId.set(event.executionId, entry);
      return;
    }
    liveNonTerminalParentByExecutionId.delete(event.executionId);
  }
  durablePausedByExecutionId.delete(event.executionId);
  inFlightHydrationLivePaused?.delete(event.executionId);
  inFlightHydrationNonPausedIds?.add(event.executionId);
});

function statusKey(workspaceId: string, worktreeId: string): string {
  return `${workspaceId}\0${worktreeId}`;
}

function bucketActivityAt(value: number | undefined): string | undefined {
  if (value === undefined) return undefined;
  return new Date(Math.floor(value / 1000) * 1000).toISOString();
}

function buildSessionStatuses(): Map<string, SessionStatus> {
  const statuses = new Map<string, SessionStatus>();
  for (const session of getAllActiveSessionInfos()) {
    const key = statusKey(session.projectId, session.worktreeId);
    const current = statuses.get(key);
    statuses.set(key, {
      isStreaming: current?.isStreaming === true || session.turnActive,
      lastActivityAt: Math.max(
        current?.lastActivityAt ?? 0,
        session.lastActivityAt,
      ),
    });
  }
  for (const target of listBackgroundWorkTargets()) {
    if (!target.hasBackgroundWork) continue;
    const key = statusKey(target.projectId, target.worktreeId);
    const current = statuses.get(key);
    statuses.set(key, {
      ...current,
      isStreaming: current?.isStreaming ?? false,
      hasBackgroundWork: true,
      backgroundTasks: (current?.backgroundTasks ?? 0) + target.backgroundTasks,
    });
  }
  return statuses;
}

function withDaemonChatWork(
  session: SessionStatus | undefined,
  daemon: DaemonChatScopeStatus | undefined,
  key: string,
): SessionStatus | undefined {
  if (!daemon || daemon.work.size === 0) return session;
  const mainBackgroundChats = new Set(
    listBackgroundWorkTargets()
      .filter(
        (target) =>
          target.hasBackgroundWork &&
          statusKey(target.projectId, target.worktreeId) === key,
      )
      .map(({ chatId }) => chatId),
  );
  let isStreaming = session?.isStreaming === true;
  let backgroundTasks = session?.backgroundTasks ?? 0;
  for (const [chatId, work] of Array.from(daemon.work)) {
    isStreaming ||= work.isStreaming;
    if (!mainBackgroundChats.has(chatId))
      backgroundTasks += work.backgroundTasks;
  }
  return {
    ...session,
    isStreaming,
    ...(backgroundTasks > 0
      ? { hasBackgroundWork: true, backgroundTasks }
      : {}),
  };
}

function buildExecutionStatuses(
  includeSettledPausedPipelines: boolean,
): Map<string, WorktreeRuntimeStatus> {
  const statuses = new Map<string, WorktreeRuntimeStatus>();
  for (const handle of getActivePipelineExecutionHandles()) {
    const state = handle.getState();
    if (!state.project_id || !state.worktree_id) continue;
    const key = statusKey(state.project_id, state.worktree_id);
    const current = statuses.get(key);
    if (state.status === 'running') {
      statuses.set(key, {
        ...current,
        pipelineStatus: 'running',
        isRunningRun: true,
      });
    } else if (
      state.status === 'paused' &&
      current?.pipelineStatus !== 'running'
    ) {
      statuses.set(key, { ...current, pipelineStatus: 'paused' });
    }
  }
  if (includeSettledPausedPipelines) {
    for (const target of durablePausedByExecutionId.values()) {
      const key = statusKey(target.projectId, target.worktreeId);
      const current = statuses.get(key);
      if (current?.pipelineStatus !== 'running') {
        statuses.set(key, { ...current, pipelineStatus: 'paused' });
      }
    }
    for (const target of listBroadcastPausedPipelineTargets()) {
      const key = statusKey(target.projectId, target.worktreeId);
      const current = statuses.get(key);
      if (current?.pipelineStatus !== 'running') {
        statuses.set(key, { ...current, pipelineStatus: 'paused' });
      }
    }
  }
  for (const target of workerTerminal.runningWorktrees()) {
    const key = statusKey(target.projectId, target.worktreeId);
    statuses.set(key, { ...statuses.get(key), terminalStatus: 'running' });
  }
  for (const tracking of listTrackedShellScripts()) {
    const key = statusKey(tracking.projectId, tracking.worktreeId);
    statuses.set(key, { ...statuses.get(key), scriptStatus: 'running' });
  }
  for (const target of listActiveHookRunTargets()) {
    const key = statusKey(target.projectId, target.worktreeId);
    statuses.set(key, { ...statuses.get(key), hookStatus: 'running' });
  }
  return statuses;
}

function combineStatus(
  key: string,
  sessions: Map<string, SessionStatus>,
  executions: Map<string, WorktreeRuntimeStatus>,
  daemon: DaemonChatScopeStatus | undefined,
): WorktreeRuntimeStatus {
  const session = withDaemonChatWork(sessions.get(key), daemon, key);
  const persisted = persistedStatuses.get(key) ?? daemon;
  const execution = executions.get(key);
  const badges = mirroredBadges.get(key);
  const liveLastActivityAt = session?.lastActivityAt;
  const persistedLastActivityAt = persisted?.lastActivityAt;
  const lastActivityAt =
    liveLastActivityAt === undefined && persistedLastActivityAt === undefined
      ? undefined
      : Math.max(liveLastActivityAt ?? 0, persistedLastActivityAt ?? 0);
  const bucketedActivityAt = bucketActivityAt(lastActivityAt);

  return {
    ...(session?.isStreaming === true ? { isStreaming: true } : {}),
    ...(session?.hasBackgroundWork === true ? { hasBackgroundWork: true } : {}),
    ...(session?.backgroundTasks
      ? { backgroundTasks: session.backgroundTasks }
      : {}),
    ...(persisted?.hasUnread === true ||
    (persisted?.hasUnread === undefined && badges?.hasUnread === true)
      ? { hasUnread: true }
      : {}),
    ...(persisted?.awaitingApproval === true ||
    (persisted?.awaitingApproval === undefined &&
      badges?.awaitingApproval === true)
      ? { awaitingApproval: true }
      : {}),
    ...(bucketedActivityAt ? { lastActivityAt: bucketedActivityAt } : {}),
    ...execution,
  };
}

export async function getWorktreeRuntimeStatuses(
  inputs: WorktreeRuntimeStatusInput[],
  target?: RemoteControlTarget,
  options?: WorktreeRuntimeStatusOptions,
): Promise<Map<string, WorktreeRuntimeStatus>> {
  const includeSettledPausedPipelines =
    options?.includeSettledPausedPipelines !== false;
  if (includeSettledPausedPipelines) {
    await ensureDurablePausedPipelinesHydrated();
  }
  const sessions = buildSessionStatuses();
  const executions = buildExecutionStatuses(includeSettledPausedPipelines);
  const selected = inputs.filter(
    ({ workspaceId, worktree }) =>
      (!target?.workspaceLocalId || target.workspaceLocalId === workspaceId) &&
      (!target?.worktreeLocalId || target.worktreeLocalId === worktree.uuid),
  );
  const statuses = new Map<string, WorktreeRuntimeStatus>();
  for (const { workspaceId, worktree } of selected) {
    const key = statusKey(workspaceId, worktree.uuid);
    mirroredBadges.set(key, {
      hasUnread: (worktree.chatBadges?.unreadChats.length ?? 0) > 0,
      awaitingApproval: (worktree.chatBadges?.approvalChats.length ?? 0) > 0,
    });
    statuses.set(
      key,
      combineStatus(
        key,
        sessions,
        executions,
        daemonChatScopeStatus(workspaceId, worktree.uuid),
      ),
    );
  }
  return statuses;
}

export function handleChatTabsWritten(
  workspaceId: string,
  worktreeId: string,
  data: ChatTabsFile,
): void {
  const summary = deriveWorktreeChatBadgesSummary(data);
  const key = statusKey(workspaceId, worktreeId);
  const previous = persistedStatuses.get(key);
  const hasUnread = summary.unreadChats.length > 0;
  const awaitingApproval = summary.approvalChats.length > 0;
  persistedStatuses.set(key, {
    hasUnread,
    awaitingApproval,
    lastActivityAt: Date.now(),
  });
  if (
    previous?.hasUnread !== hasUnread ||
    previous.awaitingApproval !== awaitingApproval
  ) {
    requestDesktopSessionSnapshotInvalidation('runtime-status.chat-badges');
  }
}

export function resetWorktreeRuntimeStatusServiceForTests(): void {
  persistedStatuses.clear();
  mirroredBadges.clear();
  liveNonTerminalParentByExecutionId.clear();
  clearDurablePausedCacheState();
}
