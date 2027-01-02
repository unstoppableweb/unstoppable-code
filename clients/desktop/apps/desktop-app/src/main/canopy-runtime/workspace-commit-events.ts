import {
  createCanopyWorkspaceEventBridge,
  planCanopyWorkspaceInvalidation,
  type CanopyClientLeaseState,
  type CanopyEventsConnection,
  type CanopyWorkspaceInvalidationPlan,
} from '@canopy/core-client';
import {
  CORE_WORKSPACE_COMMITTED_EVENT,
  CoreWorkspaceCommittedPayloadSchema,
  type CanopyEvent,
} from '@canopy/protocol/canopy-core';
import {
  outsideW5LockFreeStep,
  outsideW5RepositoryLocks,
} from '@canopy/core-runtime/node/w5/repository-locks';
import type { WorktreeData } from '@canopy/desktop-shared/types';
import { outsideStorageAdmission } from '@canopy/execution-engine/node/lib/storage-admission';
import { outsideW5CommitScope } from '../lib/w5-commit-scope';
import type { WorktreeMembershipRow } from '../lib/worktree-lifecycle-signals';
import {
  logMainProcessInfo,
  logMainProcessWarn,
} from '../lib/main-process-logging';

export interface WorktreeListRead {
  readonly authority: 'ok' | 'absent' | 'partial' | 'unreadable';
  readonly worktrees: readonly WorktreeData[];
}

export interface WorkspaceCommitEventHandlers {
  scheduleDesktopStructureChanged(): void;
  refreshWorkspaceRegistries(): Promise<void>;
  reconcileManifestPluginDefaults(workspaceId: string): Promise<void>;
  listWorkspaceIds(): readonly string[];
  readWorktreeList(workspaceId: string): Promise<WorktreeListRead>;
  readWorktreeListContent(workspaceId: string): Promise<string | null>;
  publishWorktreeListWrite(
    previous: readonly WorktreeMembershipRow[],
    next: readonly WorktreeMembershipRow[],
  ): void;
  publishWorktreeMembershipChange(): void;
  handleExternalWorktreeList(workspaceId: string, read: WorktreeListRead): void;
}

function membershipRows(
  rows: readonly WorktreeData[],
): readonly WorktreeMembershipRow[] {
  return rows.map((row) => ({
    id: row.uuid,
    ...(row.setupPhase === undefined ? {} : { setupPhase: row.setupPhase }),
  }));
}

export interface WorkspaceCommitEventSession {
  readonly client: CanopyEventsConnection;
  readonly lease: { readonly state: CanopyClientLeaseState };
}

export const WORKSPACE_COMMIT_EVENTS_RECHECK_MS = 250;

export interface WorkspaceCommitEventBindingOptions {
  readonly handlers: WorkspaceCommitEventHandlers;
  readonly isOwnOrigin: (clientInstanceId: string) => boolean;
  readonly readCache?: (plan: CanopyWorkspaceInvalidationPlan) => Promise<void>;
  readonly onStreamChanged?: (live: boolean) => void;
  readonly onInvalidated?: () => void;
  readonly retryDelayMs?: number;
}

export interface WorkspaceCommitEventBinding {
  attach(connection: CanopyEventsConnection): Promise<void>;
  observe(session: WorkspaceCommitEventSession): void;
  apply(plan: CanopyWorkspaceInvalidationPlan): Promise<void>;
  close(): Promise<void>;
}

type Step = (name: string, run: () => void | Promise<void>) => Promise<void>;

export class WorkspaceCommitHandlersError extends Error {
  constructor(readonly errors: readonly unknown[]) {
    super('Workspace commit handlers failed.');
    this.name = 'WorkspaceCommitHandlersError';
  }
}

function outsideOpeningSave<T>(run: () => T): T {
  return outsideStorageAdmission(() =>
    outsideW5CommitScope(() =>
      outsideW5RepositoryLocks(() => outsideW5LockFreeStep(run)),
    ),
  );
}

let committedDeliveryLogged = false;
function noteFirstCommittedDelivery(
  isOwnOrigin: (clientInstanceId: string) => boolean,
): (event: CanopyEvent) => void {
  return (event): void => {
    if (
      committedDeliveryLogged ||
      event.name !== CORE_WORKSPACE_COMMITTED_EVENT
    )
      return;
    committedDeliveryLogged = true;
    const payload = CoreWorkspaceCommittedPayloadSchema.safeParse(
      event.payload,
    );
    const publishedBy = payload.success ? payload.data.publishedBy : undefined;
    logMainProcessInfo(
      '[workspace-commit-events] first core.workspace.committed delivered',
      {
        commit: payload.success ? payload.data.commit : null,
        ownOrigin: publishedBy !== undefined && isOwnOrigin(publishedBy),
      },
    );
  };
}

export function createWorkspaceCommitEventBinding({
  handlers,
  isOwnOrigin,
  readCache,
  onStreamChanged,
  onInvalidated,
  retryDelayMs,
}: WorkspaceCommitEventBindingOptions): WorkspaceCommitEventBinding {
  const memberships = new Map<string, readonly WorktreeData[]>();
  const listBytes = new Map<string, string | null>();
  const forgotten = new Map<string, number>();
  let live = false;
  let streamDrops = 0;
  const baselineEpoch = (workspaceId: string): string | undefined =>
    live ? `${streamDrops}:${forgotten.get(workspaceId) ?? 0}` : undefined;
  const noteDelivered = noteFirstCommittedDelivery(isOwnOrigin);
  const onDelivered = (event: CanopyEvent): void => {
    noteDelivered(event);
    if (event.name !== CORE_WORKSPACE_COMMITTED_EVENT) return;
    const payload = CoreWorkspaceCommittedPayloadSchema.safeParse(
      event.payload,
    );
    const publishedBy = payload.success ? payload.data.publishedBy : undefined;
    if (publishedBy === undefined || !isOwnOrigin(publishedBy)) return;
    const plan = planCanopyWorkspaceInvalidation(event, () => false);
    for (const workspaceId of plan?.worktreeLists ?? []) {
      listBytes.delete(workspaceId);
      forgotten.set(workspaceId, (forgotten.get(workspaceId) ?? 0) + 1);
    }
  };
  const streamChanged = (next: boolean): void => {
    if (!next) {
      listBytes.clear();
      streamDrops += 1;
    }
    live = next;
    outsideOpeningSave(() => onStreamChanged?.(next));
  };
  const keepBaseline = (
    workspaceId: string,
    epoch: string | undefined,
    content: string | null,
  ): boolean => {
    if (epoch === undefined || baselineEpoch(workspaceId) !== epoch)
      return false;
    listBytes.set(workspaceId, content);
    return true;
  };
  const stepper =
    (failures: unknown[]): Step =>
    async (name, run) => {
      try {
        await run();
      } catch (error) {
        failures.push(error);
        logMainProcessWarn('[workspace-commit-events] handler failed', {
          handler: name,
          error,
        });
      }
    };

  const refreshList = async (workspaceId: string): Promise<void> => {
    const epoch = baselineEpoch(workspaceId);
    const content =
      epoch === undefined
        ? null
        : await handlers.readWorktreeListContent(workspaceId);
    const read = await handlers.readWorktreeList(workspaceId);
    const previous = memberships.get(workspaceId);
    if (read.authority !== 'ok' && read.authority !== 'absent') {
      memberships.delete(workspaceId);
      handlers.publishWorktreeMembershipChange();
    } else {
      memberships.set(workspaceId, read.worktrees);
      if (previous === undefined) handlers.publishWorktreeMembershipChange();
      else
        handlers.publishWorktreeListWrite(
          membershipRows(previous),
          membershipRows(read.worktrees),
        );
    }
    keepBaseline(workspaceId, epoch, content);
    handlers.handleExternalWorktreeList(workspaceId, read);
  };

  const compareList = async (workspaceId: string): Promise<void> => {
    const epoch = baselineEpoch(workspaceId);
    if (epoch === undefined) return;
    const content = await handlers.readWorktreeListContent(workspaceId);
    const previous = listBytes.get(workspaceId);
    if (previous === undefined || previous === content) {
      keepBaseline(workspaceId, epoch, content);
      return;
    }
    const read = await handlers.readWorktreeList(workspaceId);
    if (keepBaseline(workspaceId, epoch, content))
      handlers.handleExternalWorktreeList(workspaceId, read);
  };

  const apply = async (
    plan: CanopyWorkspaceInvalidationPlan,
  ): Promise<void> => {
    const failures: unknown[] = [];
    await outsideOpeningSave(() => applyPlan(plan, stepper(failures)));
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new WorkspaceCommitHandlersError(failures);
  };
  const applyPlan = async (
    plan: CanopyWorkspaceInvalidationPlan,
    step: Step,
  ): Promise<void> => {
    if (readCache) await step('readCache', () => readCache(plan));
    if (plan.broad) {
      memberships.clear();
      for (const workspaceId of handlers.listWorkspaceIds())
        await step('reconcileManifestPluginDefaults', () =>
          handlers.reconcileManifestPluginDefaults(workspaceId),
        );
      await step('refreshWorkspaceRegistries', () =>
        handlers.refreshWorkspaceRegistries(),
      );
      await step('scheduleDesktopStructureChanged', () =>
        handlers.scheduleDesktopStructureChanged(),
      );
      const workspaceIds = handlers.listWorkspaceIds();
      for (const workspaceId of Array.from(listBytes.keys()))
        if (!workspaceIds.includes(workspaceId)) listBytes.delete(workspaceId);
      for (const workspaceId of workspaceIds)
        await step('compareWorktreeList', () => compareList(workspaceId));
      await step('publishWorktreeMembershipChange', () =>
        handlers.publishWorktreeMembershipChange(),
      );
      return;
    }
    const registries = plan.index || plan.manifests.length > 0;
    if (registries || plan.worktreeLists.length > 0)
      await step('scheduleDesktopStructureChanged', () =>
        handlers.scheduleDesktopStructureChanged(),
      );
    if (registries)
      await step('refreshWorkspaceRegistries', () =>
        handlers.refreshWorkspaceRegistries(),
      );
    for (const workspaceId of plan.manifests)
      await step('reconcileManifestPluginDefaults', () =>
        handlers.reconcileManifestPluginDefaults(workspaceId),
      );
    for (const workspaceId of plan.worktreeLists)
      await step('refreshWorktreeList', () => refreshList(workspaceId));
  };

  const bridge = createCanopyWorkspaceEventBridge({
    isOwnOrigin,
    apply,
    ...(retryDelayMs !== undefined && { retryDelayMs }),
    onDelivered,
    onStreamChanged: streamChanged,
    ...(onInvalidated && { onInvalidated }),
    onError: (error) =>
      logMainProcessWarn(
        '[workspace-commit-events] delivery or subscription failed',
        {
          error,
        },
      ),
  });

  const sessions = new Set<WorkspaceCommitEventSession>();
  let attached: CanopyEventsConnection | null = null;
  let recheck: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const liveClient = (
    session: WorkspaceCommitEventSession,
  ): CanopyEventsConnection | null => {
    try {
      const { state } = session.lease;
      if (state === 'failed' || state === 'released') {
        sessions.delete(session);
        return null;
      }
      if (state !== 'active') return null;
      const { client } = session;
      return client.signal.aborted ? null : client;
    } catch {
      sessions.delete(session);
      return null;
    }
  };
  const ensure = (): void => {
    if (closed) return;
    if (attached?.signal.aborted) attached = null;
    if (!attached)
      for (const session of Array.from(sessions)) {
        const client = liveClient(session);
        if (!client) continue;
        attached = client;
        client.signal.addEventListener('abort', ensure, { once: true });
        break;
      }
    if (attached) {
      void bridge.attach(attached);
      return;
    }
    if (sessions.size === 0 || recheck !== undefined) return;
    recheck = setTimeout(() => {
      recheck = undefined;
      ensure();
    }, WORKSPACE_COMMIT_EVENTS_RECHECK_MS);
    recheck.unref?.();
  };

  return {
    attach: (connection) => bridge.attach(connection),
    observe(session): void {
      if (closed) return;
      for (const earlier of Array.from(sessions)) liveClient(earlier);
      sessions.add(session);
      ensure();
    },
    apply,
    close: (): Promise<void> => {
      closed = true;
      clearTimeout(recheck);
      recheck = undefined;
      sessions.clear();
      attached = null;
      return bridge.close();
    },
  };
}
