import { isHookKeyPaused } from '@canopy/protocol/canopy-core';
import { hookTriggerIndex } from '@canopy/protocol/hook-triggers';
import type { PersistedPrSnapshotFileV1 } from '@canopy/protocol/github-pr-state';

import { CanopyOperationError } from '../../runtime/errors';
import type {
  InitiatedWorkAcceptance,
  HookFiring,
  HookFiringAdmission,
  HookRef,
} from '../initiated-work';
import { pullRequestHookCause } from '../initiated-work/hook-run-cause';
import { OperationLedgerError } from '../operations/ledger/errors';
import {
  assertStands,
  latchedPrPollerGuard,
  type PrPollerGuard,
  PrPollerStaleReadError,
  withReadIdentity,
} from './pr-poller-guard';
import { prHookOccurrenceKey } from './pr-hook-occurrence';
import type { HookOverrides } from '../workspace/workspace-config-types';
import type {
  PrReadIdentity,
  RepoRefreshRead,
  RepoRefreshTarget,
} from './pr-poller-refresh';
import type {
  PrAdvanceCommit,
  PrAdvanceObservation,
  advancePrTrackingState,
} from './pr-state/hook-state';
import { PR_ADVANCE_SOURCE } from './pr-state/hook-state';
import type {
  PrPollerWorktreeStatus,
  TrackedPrWorktree,
} from './pr-poller-scheduler';
import type { PrStatusData } from './pr-tracking-model';

export interface PrPollerRepoStatus {
  repoId: string;
  repoName: string;
  status: PrStatusData | null;
  prLookupAvailable?: boolean;
}

export interface PrPollerStatus {
  repos: PrPollerRepoStatus[];
  lastCheckedAt: string;
}

export type AdvanceTrackedEntry = Pick<
  TrackedPrWorktree,
  'createdAt' | 'lastStatus' | 'lastCheckedAt' | 'lastPersistedStatus'
>;

export interface PrPollerDependentBaseBranchUpdate {
  projectId: string;
  worktreeId: string;
  repoId?: string;
  previousBaseBranch: string;
  nextBaseBranch: string;
  branchGroupingParentWorktreeId?: string;
}

type AdvancedState = Awaited<ReturnType<typeof advancePrTrackingState>>;

export interface PrHookDispatch {
  projectId: string;
  worktreeId: string;
  target: RepoRefreshTarget;
  triggerNames: string[];
  hookActionsByTrigger: HookOverrides;
  pausedHookKeys: ReadonlySet<string>;
  currentSnapshot: PersistedPrSnapshotFileV1;
  currentSnapshotPath: string;
  previousSnapshotPath: string;
  timeoutSeconds: number;
  acceptances: Map<string, InitiatedWorkAcceptance>;
  notifyWatchers: boolean;
}

export type PrPollerAdvanceEvent =
  | {
      type: 'pr_status';
      projectId: string;
      worktreeId: string;
      status: PrPollerStatus | null;
    }
  | {
      type: 'dependent_base_branches_updated';
      updates: PrPollerDependentBaseBranchUpdate[];
    };

type Ids = [projectId: string, worktreeId: string];

export interface PrPollerAdvancePorts<I extends PrReadIdentity> {
  ensureTracked(...ids: Ids): AdvanceTrackedEntry | undefined;
  trackedEntry(...ids: Ids): AdvanceTrackedEntry | undefined;
  isReadAvailable(...ids: Ids): Promise<boolean>;
  readPausedHookKeys(...ids: Ids): Promise<ReadonlySet<string>>;
  verifyIdentity(read: RepoRefreshRead<I>): Promise<string | undefined>;
  identityCurrent(identity: I): boolean;
  advance(
    args: Parameters<typeof advancePrTrackingState>[0],
  ): Promise<AdvancedState>;
  hookFiring(): Pick<HookFiring, 'acceptOccurrence'>;
  committedHead(subject: string): Promise<string | null>;
  deliver<T>(write: () => Promise<T>): Promise<T>;
  observeAdvance(
    projectId: string,
    worktreeId: string,
    advance: PrAdvanceObservation,
    stands: PrPollerGuard,
  ): Promise<void>;
  retargetDependents(merged: {
    mergedWorkspaceId: string;
    mergedWorktreeId: string;
    mergedRepoFullName: string;
    mergedBranchName: string;
    mergedIntoBranchName: string;
    stands: PrPollerGuard;
    committed: (update: PrPollerDependentBaseBranchUpdate) => void;
  }): Promise<void>;
  armArchiveOnMerge(input: {
    workspaceId: string;
    worktreeId: string;
    state: PersistedPrSnapshotFileV1['pr']['state'];
    mergedHead: string;
    mergedAt: string | null;
    stands: PrPollerGuard;
  }): Promise<void>;
  trackDetachedWork(start: () => PromiseLike<unknown>): void;
  dispatchHooks(dispatch: PrHookDispatch): void;
  persistStatus(
    ...args: [
      ...Ids,
      previous: PrPollerWorktreeStatus | null | undefined,
      status: PrPollerStatus | null,
      guard: PrPollerGuard,
      partial: boolean,
    ]
  ): Promise<boolean>;
  readLastKnownPrStatus(
    ...ids: Ids
  ): Promise<PrPollerWorktreeStatus | null | undefined>;
  emit(event: PrPollerAdvanceEvent): void;
  warn(message: string, error: unknown): void;
  now(): number;
  resolveTargets(...ids: Ids): Promise<RepoRefreshTarget[]>;
  isMultiRepo(projectId: string): boolean;
  hookActions(
    ...args: [...Ids, target: RepoRefreshTarget]
  ): Promise<HookOverrides>;
}

export interface PrPollerAdvance<I extends PrReadIdentity> {
  applyEmptyRefresh(...args: [...Ids, guard: PrPollerGuard]): Promise<null>;
  applyRepoRefreshes(
    ...args: [
      ...Ids,
      reads: RepoRefreshRead<I>[],
      scriptTimeoutMinutes: number,
      guard: PrPollerGuard,
    ]
  ): Promise<PrPollerStatus | null>;
  isPrHookActiveForRepo(args: {
    projectId: string;
    worktreeId: string;
    repoId?: string;
    triggerName: string;
  }): Promise<boolean>;
}

export function compareTriggerNames(left: string, right: string): number {
  const leftIndex = hookTriggerIndex(left);
  const rightIndex = hookTriggerIndex(right);
  if (leftIndex >= 0 && rightIndex >= 0) return leftIndex - rightIndex;
  if (leftIndex >= 0) return -1;
  if (rightIndex >= 0) return 1;
  return left.localeCompare(right);
}

export function prHookRef(
  target: RepoRefreshTarget,
  triggerName: string,
): HookRef {
  if (target.target === 'project')
    return {
      hookKey: `project:${triggerName}`,
      triggerName,
      target: 'project',
    };
  if (target.target === 'workspace-root')
    return {
      hookKey: `workspace-root:${triggerName}`,
      triggerName,
      target: 'workspace-root',
    };
  const repoId = target.repoId ?? '';
  if (!repoId)
    throw new Error('repoId is required for workspace-repo hook keys');
  return {
    hookKey: `workspace-repo:${repoId}:${triggerName}`,
    triggerName,
    target: 'workspace-repo',
    repoId,
  };
}

function repoStatusIn(
  status: PrPollerWorktreeStatus | null | undefined,
  repoId: string,
): PrStatusData | null {
  const known = status?.repos.find(
    (repo): repo is PrPollerRepoStatus =>
      'repoId' in repo && repo.repoId === repoId,
  );
  return known?.status ?? null;
}

function retryableLedgerFailure(error: unknown): unknown {
  return error instanceof OperationLedgerError &&
    (error.code === 'STORAGE_UNAVAILABLE' ||
      error.code === 'WRITER_UNAVAILABLE')
    ? new CanopyOperationError({
        kind: 'unavailable',
        message: 'The operation ledger is unavailable.',
        retry: { kind: 'same_idempotency_key' },
      })
    : error;
}

export function createPrPollerAdvance<I extends PrReadIdentity>(
  ports: PrPollerAdvancePorts<I>,
): PrPollerAdvance<I> {
  async function acceptPrHookFirings(args: {
    projectId: string;
    worktreeId: string;
    target: RepoRefreshTarget;
    subject: string;
    head: string;
    triggerNames: readonly string[];
    currentSnapshot: PersistedPrSnapshotFileV1 | null;
    savedBefore: string;
    hookActionsByTrigger: HookOverrides;
    current: () => boolean;
  }): Promise<Map<string, InitiatedWorkAcceptance>> {
    const fired: Array<{
      triggerName: string;
      firing: HookFiringAdmission;
    }> = [];
    const snapshot = args.currentSnapshot;
    if (snapshot)
      for (const triggerName of [...args.triggerNames].sort(
        compareTriggerNames,
      )) {
        const actions = args.hookActionsByTrigger[triggerName];
        if (!Array.isArray(actions) || actions.length === 0) continue;
        fired.push({
          triggerName,
          firing: {
            hook: prHookRef(args.target, triggerName),
            occurrenceKey: prHookOccurrenceKey(
              snapshot,
              triggerName,
              args.savedBefore,
            ),
            cause: pullRequestHookCause(
              {
                repository: snapshot.repository.fullName,
                number: snapshot.pr.number,
              },
              triggerName,
            ),
            pullRequest: {
              repository: snapshot.repository.fullName,
              number: snapshot.pr.number,
            },
          },
        });
      }
    const hookFiring = ports.hookFiring();
    const write = (): Promise<InitiatedWorkAcceptance[]> =>
      hookFiring.acceptOccurrence({
        workspaceId: args.projectId,
        worktreeId: args.worktreeId,
        head: {
          source: PR_ADVANCE_SOURCE,
          subject: args.subject,
          value: args.head,
        },
        firings: fired.map((entry) => entry.firing),
        beforeSubmit: () => assertStands(args.current),
      });
    const attempt: { last: Promise<InitiatedWorkAcceptance[]> | null } = {
      last: null,
    };
    let acceptances: InitiatedWorkAcceptance[];
    try {
      acceptances = await ports.deliver(async () => {
        if (!args.current()) {
          attempt.last = null;
          throw new PrPollerStaleReadError();
        }
        const pending = write();
        attempt.last = pending;
        try {
          return await pending;
        } catch (error) {
          throw retryableLedgerFailure(error);
        }
      });
    } catch (error) {
      if (!attempt.last) throw error;
      acceptances = await attempt.last;
    }
    return new Map(
      fired.map((entry, index) => [entry.triggerName, acceptances[index]]),
    );
  }

  async function publish(
    projectId: string,
    worktreeId: string,
    status: PrPollerStatus | null,
    guard: PrPollerGuard,
    worktreeGuard: PrPollerGuard,
    recorded = false,
    partial = false,
  ): Promise<boolean> {
    assertStands(guard);
    const entry = ports.ensureTracked(projectId, worktreeId);
    if (!entry) return false;
    const previousPersistedStatus = entry.lastPersistedStatus;
    entry.lastStatus = status;
    if (!recorded) entry.lastCheckedAt = ports.now();
    ports.emit({ type: 'pr_status', projectId, worktreeId, status });
    const persisted = await ports.persistStatus(
      projectId,
      worktreeId,
      previousPersistedStatus,
      status,
      guard,
      partial,
    );
    assertStands(worktreeGuard);
    if (persisted && guard()) entry.lastPersistedStatus = status;
    return true;
  }

  async function applyEmptyRefresh(
    projectId: string,
    worktreeId: string,
    guard: PrPollerGuard,
  ): Promise<null> {
    await publish(projectId, worktreeId, null, guard, guard);
    return null;
  }

  async function applyRepoRefreshes(
    projectId: string,
    worktreeId: string,
    reads: RepoRefreshRead<I>[],
    scriptTimeoutMinutes: number,
    guard: PrPollerGuard,
  ): Promise<PrPollerStatus | null> {
    if (
      !ports.ensureTracked(projectId, worktreeId) ||
      !(await ports.isReadAvailable(projectId, worktreeId))
    )
      return null;
    const identityCurrent = (identity: I): boolean =>
      ports.identityCurrent(identity);
    const readGuards = new Map(
      reads.map((read) => [
        read,
        read.stands ?? withReadIdentity(guard, identityCurrent, read),
      ]),
    );
    const readStands = (read: RepoRefreshRead<I>): boolean =>
      (readGuards.get(read) ?? (() => false))();
    const allStand = latchedPrPollerGuard(
      () => guard() && reads.every(readStands),
    );
    assertStands(guard);
    const entry = ports.trackedEntry(projectId, worktreeId);
    const createdAt = entry?.createdAt;
    const partial = reads.some((read) => read.branchUnread);
    const lastKnown = partial
      ? (entry?.lastStatus ??
        (await ports.readLastKnownPrStatus(projectId, worktreeId)))
      : null;
    const repos: PrPollerRepoStatus[] = [];
    const mergedBranchUpdates: PrPollerDependentBaseBranchUpdate[] = [];
    const pendingHookDispatches: Array<{
      dispatch: PrHookDispatch;
      read: RepoRefreshRead<I>;
    }> = [];

    let watcherPause: Promise<ReadonlySet<string>> | null = null;
    const loadWatcherPause = (): Promise<ReadonlySet<string>> =>
      (watcherPause ??= ports
        .readPausedHookKeys(projectId, worktreeId)
        .catch((): ReadonlySet<string> => new Set<string>()));
    const committedHead: PrAdvanceCommit['committedHead'] = (subject) =>
      ports.committedHead(subject);

    const verifiedScopes = new Map<RepoRefreshRead<I>, string | undefined>();
    for (const read of reads) {
      if (!read.remote) continue;
      try {
        verifiedScopes.set(read, await ports.verifyIdentity(read));
      } catch (error) {
        read.lapse?.();
        throw error;
      }
    }
    let staleRead = false;
    let advanceFailure: { error: unknown } | null = null;
    for (const read of reads) {
      const { target, branchName, hookActionsByTrigger, trackingData } = read;
      if (!readStands(read)) {
        staleRead = true;
        break;
      }

      const repoId = target.repoId ?? target.repoName;
      repos.push({
        repoId,
        repoName: target.repoName,
        status: read.branchUnread
          ? repoStatusIn(lastKnown, repoId)
          : (trackingData?.status ?? null),
        prLookupAvailable: trackingData != null && trackingData.remote !== null,
      });

      if (!trackingData) {
        continue;
      }

      let acceptances = new Map<string, InitiatedWorkAcceptance>();
      let advancedState: AdvancedState;
      try {
        advancedState = await ports.advance({
          projectId,
          worktreeId,
          repoStorageKey: target.repoStorageKey,
          stands: () => readStands(read),
          committedHead,
          retarget: {
            authenticationScope: read.authenticationScope,
            apply: async (snapshot) => {
              const stands = (): boolean => readStands(read);
              assertStands(stands);
              await ports.retargetDependents({
                mergedWorkspaceId: projectId,
                mergedWorktreeId: worktreeId,
                mergedRepoFullName: snapshot.repository.fullName,
                mergedBranchName: branchName,
                mergedIntoBranchName: snapshot.branch.baseRefName,
                stands,
                committed: (update) => {
                  mergedBranchUpdates.push(update);
                },
              });
            },
          },
          observe: (advance) =>
            readStands(read)
              ? ports.observeAdvance(projectId, worktreeId, advance, () =>
                  readStands(read),
                )
              : Promise.resolve(),
          ...(hookActionsByTrigger !== null
            ? {
                commit: {
                  committedHead,
                  accept: async (advance): Promise<void> => {
                    if (!readStands(read)) throw new PrPollerStaleReadError();
                    acceptances = await acceptPrHookFirings({
                      projectId,
                      worktreeId,
                      target,
                      subject: advance.subject,
                      head: advance.head,
                      triggerNames: advance.triggers,
                      currentSnapshot: advance.currentSnapshot,
                      savedBefore: advance.savedBefore,
                      hookActionsByTrigger,
                      current: () => readStands(read),
                    });
                  },
                },
              }
            : {}),
          branchName,
          credentialScope: verifiedScopes.get(read),
          currentSnapshot: trackingData.snapshot
            ? {
                ...trackingData.snapshot,
                credentialScope: verifiedScopes.get(read),
              }
            : null,
          worktreeCreatedAt: createdAt,
        });
      } catch (error) {
        advanceFailure = { error };
        break;
      }
      if (advancedState.currentSnapshot) {
        const { branch, pr } = advancedState.currentSnapshot;
        ports.trackDetachedWork(async () => {
          if (!readStands(read)) return;
          await ports
            .armArchiveOnMerge({
              workspaceId: projectId,
              worktreeId,
              state: pr.state,
              mergedHead: branch.headSha,
              mergedAt: pr.mergedAt,
              stands: () => readStands(read),
            })
            .catch((error: unknown) =>
              ports.warn('[github-poller] archive on merge failed', error),
            );
        });
      }
      if (
        hookActionsByTrigger === null ||
        advancedState.triggers.length === 0 ||
        !advancedState.currentSnapshot
      ) {
        continue;
      }

      pendingHookDispatches.push({
        read,
        dispatch: {
          projectId,
          worktreeId,
          target,
          triggerNames: advancedState.triggers,
          hookActionsByTrigger,
          pausedHookKeys: new Set<string>(),
          currentSnapshot: advancedState.currentSnapshot,
          currentSnapshotPath: advancedState.currentSnapshotPath,
          previousSnapshotPath: advancedState.previousSnapshotPath,
          timeoutSeconds: scriptTimeoutMinutes * 60,
          acceptances,
          notifyWatchers: true,
        },
      });
    }

    if (pendingHookDispatches.length > 0) {
      const pausedHookKeys = await loadWatcherPause();
      for (const { dispatch } of pendingHookDispatches) {
        dispatch.pausedHookKeys = pausedHookKeys;
      }
    }

    if (mergedBranchUpdates.length > 0) {
      ports.emit({
        type: 'dependent_base_branches_updated',
        updates: mergedBranchUpdates,
      });
    }
    for (const { dispatch, read } of pendingHookDispatches) {
      dispatch.notifyWatchers = readStands(read);
      ports.dispatchHooks(dispatch);
    }
    if (advanceFailure) throw advanceFailure.error;
    if (staleRead || !allStand()) throw new PrPollerStaleReadError();
    const status: PrPollerStatus = {
      repos,
      lastCheckedAt: new Date(ports.now()).toISOString(),
    };
    return (await publish(
      projectId,
      worktreeId,
      status,
      allStand,
      guard,
      reads.some((read) => read.stands !== undefined),
      partial,
    ))
      ? status
      : null;
  }

  async function isPrHookActiveForRepo(args: {
    projectId: string;
    worktreeId: string;
    repoId?: string;
    triggerName: string;
  }): Promise<boolean> {
    const targets = await ports.resolveTargets(args.projectId, args.worktreeId);
    const target = ports.isMultiRepo(args.projectId)
      ? targets.find((candidate) => candidate.repoId === args.repoId)
      : targets[0];
    if (!target) return false;
    const hookActionsByTrigger = await ports.hookActions(
      args.projectId,
      args.worktreeId,
      target,
    );
    const actions = hookActionsByTrigger[args.triggerName];
    if (!Array.isArray(actions) || actions.length === 0) return false;
    const hook = prHookRef(target, args.triggerName);
    return !isHookKeyPaused(
      await ports.readPausedHookKeys(args.projectId, args.worktreeId),
      hook.hookKey,
    );
  }

  return { applyEmptyRefresh, applyRepoRefreshes, isPrHookActiveForRepo };
}
