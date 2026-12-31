import { isHookTriggerName } from '@canopy/desktop-shared/hooks';
import {
  IPC_CHANNELS,
  type HookDescriptor,
} from '@canopy/desktop-shared/types';
import type {
  PersistedPrSnapshotFileV1,
  WorktreePrStatus,
} from '@canopy/desktop-shared/types/github';
import {
  isHookKeyPaused,
  type CorePullRequestPollerOwnerEvent,
} from '@canopy/protocol/canopy-core';
import type { BrowserWindow } from 'electron';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import { readCurrentPrTrackingSnapshot } from './github-pr-hook-state';
import { emitPullRequestSwept } from './github-pr-sweep';
import {
  createProjectHookDescriptor,
  createWorkspaceRepoHookDescriptor,
  createWorkspaceRootHookDescriptor,
} from './hook-events';
import { announceHookSkippedPaused } from './hook-runner';
import {
  buildHookWatcherVariables,
  fireHookTriggeredWatchers,
} from './hook-watcher-events';
import { logMainProcessWarn } from './main-process-logging';
import { emitWorktreePrStatusChange } from './pr-status-change-emitter';

type PollerEvent<Type extends CorePullRequestPollerOwnerEvent['type']> =
  Extract<CorePullRequestPollerOwnerEvent, { type: Type }>;
type Advanced = PollerEvent<'pr_advanced'>;
type Observed = PollerEvent<'pr_observed'>;

export interface DaemonPrPollerEventsHost {
  readonly getWindow: () => BrowserWindow | null;
  readonly send: (channel: string, data: unknown) => void;
  readonly onStatus: (
    projectId: string,
    worktreeId: string,
    status: WorktreePrStatus | null,
  ) => void;
  readonly onStatusSaved: (
    projectId: string,
    worktreeId: string,
    status: WorktreePrStatus | null,
  ) => void;
}

const SNAPSHOTS_KEPT = 200;

function snapshotKey(
  target: { projectId: string; worktreeId: string },
  snapshot: { repository: string; number: number; capturedAt: string },
): string {
  return JSON.stringify([
    target.projectId,
    target.worktreeId,
    snapshot.repository,
    snapshot.number,
    snapshot.capturedAt,
  ]);
}

function refOf(
  snapshot: PersistedPrSnapshotFileV1,
): Parameters<typeof snapshotKey>[1] {
  return {
    repository: snapshot.repository.fullName,
    number: snapshot.pr.number,
    capturedAt: snapshot.capturedAt,
  };
}

function hookOf(event: Advanced, triggerName: string): HookDescriptor {
  if (event.target === 'project')
    return createProjectHookDescriptor(triggerName, []);
  if (event.target === 'workspace-root')
    return createWorkspaceRootHookDescriptor(triggerName, []);
  return createWorkspaceRepoHookDescriptor(
    event.repoId ?? '',
    event.repoName,
    triggerName,
    [],
  );
}

export function createDaemonPrPollerEvents(
  host: DaemonPrPollerEventsHost,
): (event: CorePullRequestPollerOwnerEvent) => Promise<void> {
  const snapshots = new Map<string, PersistedPrSnapshotFileV1>();
  let deliveries: Promise<void> = Promise.resolve();

  function deliver(what: string, run: () => Promise<void>): Promise<void> {
    deliveries = deliveries
      .then(run)
      .catch((error: unknown) =>
        logMainProcessWarn(`[github-poller] ${what} failed`, error),
      );
    return deliveries;
  }

  function observed(event: Observed): Promise<void> {
    snapshots.set(
      snapshotKey(event, refOf(event.currentSnapshot)),
      event.currentSnapshot,
    );
    if (snapshots.size > SNAPSHOTS_KEPT) {
      const oldest = snapshots.keys().next();
      if (!oldest.done) snapshots.delete(oldest.value);
    }
    return deliver('a pull request event for Bots', async () => {
      const { observeGitHubPrAdvanceForBots } =
        await import('../bots/bot-trigger-github');
      await observeGitHubPrAdvanceForBots(event.projectId, {
        triggers: event.triggers.filter(isHookTriggerName),
        previousSnapshot: event.previousSnapshot,
        previousCapturedAt: event.previousCapturedAt,
        currentSnapshot: event.currentSnapshot,
      });
    });
  }

  async function advanced(event: Advanced): Promise<void> {
    const { projectId, worktreeId, target: scope, repoId, repoName } = event;
    const key = snapshotKey(event, event.snapshot);
    const known = snapshots.get(key);
    snapshots.delete(key);
    const saved = await readCurrentPrTrackingSnapshot({
      projectId,
      worktreeId,
      repoStorageKey: event.repoStorageKey,
    });
    const snapshot =
      known ??
      (saved.snapshot && snapshotKey(event, refOf(saved.snapshot)) === key
        ? saved.snapshot
        : undefined);
    const pausedHookKeys = new Set(event.pausedHookKeys);
    const acceptances = new Map(
      event.acceptances.map((acceptance) => [
        acceptance.triggerName,
        acceptance,
      ]),
    );
    for (const triggerName of event.triggers) {
      const hook = hookOf(event, triggerName);
      const acceptance = acceptances.get(triggerName);
      const configured =
        acceptance !== undefined ||
        (event.actionsByTrigger[triggerName]?.length ?? 0) > 0;
      fireHookTriggeredWatchers({
        projectId,
        worktreeId,
        triggerName,
        scope,
        repoId,
        repoName,
        hook: configured ? hook : undefined,
        configured,
        paused: isHookKeyPaused(pausedHookKeys, hook.hookKey),
        variables: buildHookWatcherVariables({
          projectId,
          worktreeId,
          scope,
          repoId,
          triggerName,
          currentSnapshot: snapshot,
          currentSnapshotPath: saved.currentSnapshotPath,
          previousSnapshotPath: saved.previousSnapshotPath,
        }),
      });
      if (acceptance?.status === 'stopped' && acceptance.code === undefined)
        announceHookSkippedPaused({
          projectId,
          worktreeId,
          hook,
          window: host.getWindow(),
          skipCode: undefined,
        });
    }
  }

  return async (event): Promise<void> => {
    try {
      switch (event.type) {
        case 'pr_status':
          return host.onStatus(event.projectId, event.worktreeId, event.status);
        case 'pr_status_persisted':
          host.onStatusSaved(event.projectId, event.worktreeId, event.status);
          return emitWorktreePrStatusChange(
            event.projectId,
            event.worktreeId,
            event.status,
          );
        case 'rate_limit':
          return host.send(IPC_CHANNELS.githubRateLimitEvent, {
            kind: event.kind,
            message: event.message,
            retryAt: event.retryAt,
            retryAfterSeconds: event.retryAfterSeconds,
            ...(event.resource !== undefined && { resource: event.resource }),
          });
        case 'dependent_base_branches_updated':
          return host.send(IPC_CHANNELS.githubDependentBaseBranchesUpdated, {
            updates: event.updates,
          });
        case 'pr_swept':
          return emitPullRequestSwept({
            owner: event.owner,
            repo: event.repo,
            number: event.number,
            fingerprint: event.fingerprint,
            ...(event.status && { status: event.status }),
          });
        case 'pr_observed':
          return await observed(event);
        case 'pr_merged_usage':
          return getExecutionObservabilityIngest().recordUsageMetricEvent(
            event.event,
          );
        case 'pr_advanced':
          return await deliver('a hook notice', () => advanced(event));
        case 'pr_hooks_accepted':
          return;
      }
    } catch (error) {
      logMainProcessWarn(
        `[github-poller] a ${event.type} event could not be handled`,
        error,
      );
    }
  };
}
