// CAN-9912 S3f: the PR poller's prState advance, ported from desktop
// main/lib/github-poller.ts (acceptPrHookFirings, isPrHookActiveForRepo,
// applyEmptyRefresh, applyRepoRefreshes). Inert until S4: the host injects
// the PR state store, the hook source, W5 and the main-side effects of an
// advance. It is the `apply`/`applyEmpty` step of the S3d refresh path.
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
import { OperationLedgerError } from '../operations/ledger/errors';
import {
  assertStands,
  latchedPrPollerGuard,
  type PrPollerGuard,
  PrPollerStaleReadError,
  withReadIdentity,
} from './pr-poller-guard';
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

/** Desktop `RepoPrStatus`. */
export interface PrPollerRepoStatus {
  repoId: string;
  repoName: string;
  status: PrStatusData | null;
  prLookupAvailable?: boolean;
}

/** Desktop `WorktreePrStatus`. */
export interface PrPollerStatus {
  repos: PrPollerRepoStatus[];
  lastCheckedAt: string;
}

/**
 * The scheduler's tracked entry fields an apply reads and advances; S3c's
 * `TrackedPrWorktree` passes unchanged.
 */
export type AdvanceTrackedEntry = Pick<
  TrackedPrWorktree,
  'createdAt' | 'lastStatus' | 'lastCheckedAt' | 'lastPersistedStatus'
>;

/** Desktop `DependentBaseBranchUpdate`. */
export interface PrPollerDependentBaseBranchUpdate {
  projectId: string;
  worktreeId: string;
  repoId?: string;
  previousBaseBranch: string;
  nextBaseBranch: string;
  branchGroupingParentWorktreeId?: string;
}

type AdvancedState = Awaited<ReturnType<typeof advancePrTrackingState>>;

/** One repository's advance that fired configured hooks (desktop `dispatchAutomaticHooks` input). */
export interface PrHookDispatch {
  projectId: string;
  worktreeId: string;
  target: RepoRefreshTarget;
  triggerNames: string[];
  hookActionsByTrigger: HookOverrides;
  /** What the watchers are told; the core hook source decides the pause. */
  pausedHookKeys: ReadonlySet<string>;
  currentSnapshot: PersistedPrSnapshotFileV1;
  currentSnapshotPath: string;
  previousSnapshotPath: string;
  timeoutSeconds: number;
  acceptances: Map<string, InitiatedWorkAcceptance>;
  /**
   * False when the read stopped standing before the dispatch: the accepted
   * runs are durable and still start, but no hook watcher is told.
   */
  notifyWatchers: boolean;
}

/** What the advance announces; the host fans it out to its listeners. */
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
  /** The tracked, non-retiring entry; never created here. */
  ensureTracked(...ids: Ids): AdvanceTrackedEntry | undefined;
  /** Side-effect-free lookup (desktop `tracked.get`). */
  trackedEntry(...ids: Ids): AdvanceTrackedEntry | undefined;
  isReadAvailable(...ids: Ids): Promise<boolean>;
  /** Throws when the paused hooks can't be read. */
  readPausedHookKeys(...ids: Ids): Promise<ReadonlySet<string>>;
  /** The credential scope the read's lease still holds (desktop `verifySnapshotReadIdentity`). */
  verifyIdentity(read: RepoRefreshRead<I>): Promise<string | undefined>;
  /** False once the credential or Cloud account changed since the read. */
  identityCurrent(identity: I): boolean;
  /**
   * `advancePrTrackingState`, over the host's bound PR state store; the store
   * checks `stands` inside its lock before every write.
   */
  advance(
    args: Parameters<typeof advancePrTrackingState>[0],
  ): Promise<AdvancedState>;
  /** The hook source; the ledger writes through it. */
  hookFiring(): Pick<HookFiring, 'acceptOccurrence'>;
  /** The ledger's committed head for a `github.pr` subject. */
  committedHead(subject: string): Promise<string | null>;
  /** The shared delivery policy: replays a `same_idempotency_key` failure. */
  deliver<T>(write: () => Promise<T>): Promise<T>;
  /**
   * Bot triggers read the same diff (CAN-10219). The host rechecks `stands`
   * after its own awaits, right before it admits any bot work.
   */
  observeAdvance(
    projectId: string,
    advance: PrAdvanceObservation,
    stands: PrPollerGuard,
  ): Promise<void>;
  /**
   * Retarget only rows still based on the merged branch, comparing under
   * the row lock so a retry can't change an already retargeted dependent.
   * Recheck `stands` before each write and reject on incomplete reconciliation.
   * Report each row through `committed` once its write commits, so rows that
   * moved before a later write failed are still announced.
   */
  retargetDependents(merged: {
    mergedWorkspaceId: string;
    mergedWorktreeId: string;
    mergedRepoFullName: string;
    mergedBranchName: string;
    mergedIntoBranchName: string;
    stands: PrPollerGuard;
    committed: (update: PrPollerDependentBaseBranchUpdate) => void;
  }): Promise<void>;
  /**
   * Settings → Git "Archive on merge"; it decides whether it applies. The
   * host rechecks `stands` after its own awaits, right before it arms.
   */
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
  /**
   * Persists the row's `lastKnownPrStatus`; true when the row holds it and
   * `guard` still stood once the write settled.
   */
  persistStatus(
    ...args: [
      ...Ids,
      previous: PrPollerWorktreeStatus | null | undefined,
      status: PrPollerStatus | null,
      guard: PrPollerGuard,
    ]
  ): Promise<boolean>;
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
  /** `guard` is the worktree's, sampled before the target lookup. */
  applyEmptyRefresh(...args: [...Ids, guard: PrPollerGuard]): Promise<null>;
  /**
   * `guard` is the worktree's, sampled before the reads began; each read adds
   * the identity it was made under.
   */
  applyRepoRefreshes(
    ...args: [
      ...Ids,
      reads: RepoRefreshRead<I>[],
      scriptTimeoutMinutes: number,
      guard: PrPollerGuard,
    ]
  ): Promise<PrPollerStatus | null>;
  /** Desktop `isPrHookActiveForRepo`. */
  isPrHookActiveForRepo(args: {
    projectId: string;
    worktreeId: string;
    repoId?: string;
    triggerName: string;
  }): Promise<boolean>;
}

/** Desktop `compareTriggerNames`: known triggers in catalog order, then the rest. */
export function compareTriggerNames(left: string, right: string): number {
  const leftIndex = hookTriggerIndex(left);
  const rightIndex = hookTriggerIndex(right);
  if (leftIndex >= 0 && rightIndex >= 0) return leftIndex - rightIndex;
  if (leftIndex >= 0) return -1;
  if (rightIndex >= 0) return 1;
  return left.localeCompare(right);
}

/** Desktop `createHookKey` + `hookIdentity` for a refresh target's hook. */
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

/** Desktop `prHookOccurrenceKey`: one advance is one occurrence of each trigger. */
export function prHookOccurrenceKey(
  snapshot: PersistedPrSnapshotFileV1,
  triggerName: string,
): string {
  return `github:${snapshot.repository.fullName}#${snapshot.pr.number}:${triggerName}:${snapshot.capturedAt}`;
}

/** Ledger failures that leave nothing recorded, so the same write may run again. */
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
  /**
   * Record a PR snapshot advance and every hook it fired in one ledger write
   * (CAN-4145, ADR 14): each configured trigger's run is accepted, or recorded
   * as skipped when the core hook source finds its hook paused. The write is
   * delivered under the shared delivery policy (CAN-4205): the same keyed
   * write, with backoff, within one deadline. A failure leaves the snapshot
   * unadvanced, so the next read fires the same triggers again.
   */
  async function acceptPrHookFirings(args: {
    projectId: string;
    worktreeId: string;
    target: RepoRefreshTarget;
    subject: string;
    head: string;
    triggerNames: readonly string[];
    currentSnapshot: PersistedPrSnapshotFileV1 | null;
    hookActionsByTrigger: HookOverrides;
    /** The read still stands: same identity, same worktree, poller running. */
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
            occurrenceKey: prHookOccurrenceKey(snapshot, triggerName),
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
        // Rechecked before every attempt, retries included: a stale read
        // never reaches the ledger. One already writing settles by its own
        // outcome below.
        if (!args.current()) {
          // Earlier attempts all failed; this one never starts.
          attempt.last = null;
          throw new PrPollerStaleReadError();
        }
        const pending = write();
        attempt.last = pending;
        // HookFiring rechecks after its pause, owner and slot awaits, right
        // before the ledger write; a refusal there submits nothing.
        try {
          return await pending;
        } catch (error) {
          throw retryableLedgerFailure(error);
        }
      });
    } catch (error) {
      // A deadline can pass while the last write is still committing in this
      // process. Its own outcome, not the deadline, decides the advance; one
      // refused before its submit rejects stale.
      if (!attempt.last) throw error;
      acceptances = await attempt.last;
    }
    return new Map(
      fired.map((entry, index) => [entry.triggerName, acceptances[index]]),
    );
  }

  /**
   * Publishes a status and persists it on the row (desktop's apply tail).
   * Nothing is published or written once `guard` (the worktree and the
   * reads' identity) falls. Once the row write settles, a replaced worktree
   * rejects stale; an identity switch alone keeps the row's status but
   * caches nothing (the recorder answers no status for it).
   */
  async function publish(
    projectId: string,
    worktreeId: string,
    status: PrPollerStatus | null,
    guard: PrPollerGuard,
    worktreeGuard: PrPollerGuard,
    recorded = false,
  ): Promise<boolean> {
    assertStands(guard);
    const entry = ports.ensureTracked(projectId, worktreeId);
    if (!entry) return false;
    const previousPersistedStatus = entry.lastPersistedStatus;
    entry.lastStatus = status;
    // For a recorded read only the recorder can advance the clock, after
    // the success write settles under the same identity.
    if (!recorded) entry.lastCheckedAt = ports.now();
    ports.emit({ type: 'pr_status', projectId, worktreeId, status });
    const persisted = await ports.persistStatus(
      projectId,
      worktreeId,
      previousPersistedStatus,
      status,
      guard,
    );
    // Rechecked once the row write settled: an old read's completion never
    // overwrites the replacement's cached status or answers the caller.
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

  /**
   * Advance snapshots, dispatch hooks, and publish status for reads that all
   * completed. Callers finish every fallible repository read first, so a later
   * failure never strands hook transitions whose earlier snapshots advanced.
   */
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
    // The worktree this apply serves (sampled before the reads: a re-sync can
    // replace it under the same ids), and each read's identity.
    const identityCurrent = (identity: I): boolean =>
      ports.identityCurrent(identity);
    // Each read's guard, built once (the refresh's own when it passed one),
    // so a read that fell never stands again for this apply.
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
    // While the guard stands, this is the `createdAt` it sampled.
    const createdAt = ports.trackedEntry(projectId, worktreeId)?.createdAt;
    const repos: PrPollerRepoStatus[] = [];
    const mergedBranchUpdates: PrPollerDependentBaseBranchUpdate[] = [];
    const pendingHookDispatches: Array<{
      dispatch: PrHookDispatch;
      read: RepoRefreshRead<I>;
    }> = [];

    // Read once, when the first advance fires hooks: the pause the watchers
    // are told about.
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
        // The synchronous credential view may still look current. Refuse
        // the whole observation before the recorder can apply backoff.
        read.lapse?.();
        throw error;
      }
    }
    let staleRead = false;
    let advanceFailure: { error: unknown } | null = null;
    for (const read of reads) {
      const { target, branchName, hookActionsByTrigger, trackingData } = read;
      // Before each repository's advance, no-trigger advances included: a
      // read that no longer stands never reaches the store.
      if (!readStands(read)) {
        staleRead = true;
        break;
      }

      repos.push({
        repoId: target.repoId ?? target.repoName,
        repoName: target.repoName,
        status: trackingData?.status ?? null,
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
          // The store's direct-write boundary: checked inside its lock.
          stands: () => readStands(read),
          committedHead,
          retarget: {
            authenticationScope: read.authenticationScope,
            apply: async (snapshot) => {
              const stands = (): boolean => readStands(read);
              assertStands(stands);
              // Collected per row: a rejection after some rows committed
              // still publishes those rows, and a retry only revisits rows
              // still on the merged branch, so none is announced twice.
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
          // Bot triggers (CAN-10219) read the same diff; no GitHub call of their own.
          // A stale read tells the bots nothing.
          observe: (advance) =>
            readStands(read)
              ? ports.observeAdvance(projectId, advance, () => readStands(read))
              : Promise.resolve(),
          ...(hookActionsByTrigger !== null
            ? {
                commit: {
                  committedHead,
                  accept: async (advance): Promise<void> => {
                    // The store staged this advance asynchronously: a
                    // credential or account switch since the read must not
                    // admit hooks for the old account's PR. A refused accept
                    // leaves the snapshot where it was.
                    if (!readStands(read)) throw new PrPollerStaleReadError();
                    acceptances = await acceptPrHookFirings({
                      projectId,
                      worktreeId,
                      target,
                      subject: advance.subject,
                      head: advance.head,
                      triggerNames: advance.triggers,
                      currentSnapshot: advance.currentSnapshot,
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
          // Sampled side-effect free when the apply started: ensureTracked
          // would mutate the tracked entry mid-refresh.
          worktreeCreatedAt: createdAt,
        });
      } catch (error) {
        // Hooks earlier repositories already accepted still start; this
        // repository's snapshot did not advance, so its triggers fire again.
        advanceFailure = { error };
        break;
      }
      if (advancedState.currentSnapshot) {
        // Settings → Git "Archive on merge" reads the stored state on every
        // refresh, not only the merge edge; it decides whether it applies.
        const { branch, pr } = advancedState.currentSnapshot;
        ports.trackDetachedWork(async () => {
          // Detached: rechecked when it starts, so a switch or stop during
          // the save never arms an archive from the old observation.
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

    // The rows already moved, each write under its read's guard. A later
    // observation only revisits rows still on the merged branch, so it
    // cannot report these, even when the batch stopped partway. Published
    // like Electron main's poller, whatever a
    // newer refresh did since: row facts only, no PR status or payload.
    if (mergedBranchUpdates.length > 0) {
      ports.emit({
        type: 'dependent_base_branches_updated',
        updates: mergedBranchUpdates,
      });
    }
    // Admitted under the verified identity and durable in the ledger: they
    // start as on desktop, even when a later read fails. Rechecked here,
    // after the pause and retarget awaits: a read that no longer stands
    // still starts what the ledger accepted, but tells no hook watcher.
    for (const { dispatch, read } of pendingHookDispatches) {
      dispatch.notifyWatchers = readStands(read);
      ports.dispatchHooks(dispatch);
    }
    if (advanceFailure) throw advanceFailure.error;
    // Rechecked last, so a switch during any advance publishes nothing.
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
    ))
      ? status
      : null;
  }

  /**
   * Whether a PR hook would run for a trigger in one of a worktree's
   * repositories: a hook is configured for the repository's scope and is not
   * paused in this worktree. Resolves hooks the way automatic dispatch does.
   */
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
