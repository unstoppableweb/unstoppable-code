import type {
  WorktreeDiscardGitCleanup,
  WorktreeDiscardRefusal,
  WorktreeDiscardResult,
  WorktreeDiscardRetry,
  WorktreeDiscardTargetKind,
} from '@canopy/protocol/remote-control/shell';
import type {
  W5DestructiveStepRunner,
  W5DestructiveSteps,
} from './destructive-step-runner';
import {
  GIT_RESULT_PHASE_PREFIX,
  REMOVAL_ORDER,
  TARGET_PHASE_PREFIX,
  lastSourceSetPhase,
  removedByEarlierAttempts,
  resumedGitCleanup,
  sourceSetPhaseOf,
} from './worktree-discard-journal';
import type {
  W5DiscardGitCleanupResult,
  W5DiscardInspection,
  W5DiscardPlanView,
  W5WorktreeRemovalHostPort,
  W5WorktreeRemovalHostTypes,
} from './worktree-removal-host-port';
import type {
  W5ArchiveContainerTarget,
  W5LiveResourcePort,
} from './lifecycle-effect-ports';
import type {
  W5LifecycleDecisionPort,
  W5LifecycleJournalPort,
  W5LifecycleTypes,
  WorktreeRecordTarget,
} from './lifecycle-ports';

/*
 * Core orchestration of a worktree's removal (CAN-4098 L6b-1). Core owns the
 * order of each removal's steps, its refusals, its journal steps and its
 * fences; the host members it calls do one step's host work each.
 */

/** The live chat queue's deletion of the worktree, as the envelope hands it on. */
export interface W5QueueDeletion {
  /** The worktree's agent sessions are destroyed; a rollback keeps them gone. */
  readonly markSessionsDestroyed: () => void;
  /** Commits the queue deletion; later calls do nothing. */
  readonly commit: () => void;
}

/**
 * The removal envelope's host members. Each wraps `work` with one concern of
 * the envelope; core composes them in a fixed order inside the fence holder.
 * Members that admit (storage, scope deletion, the archive drain) refuse with
 * their own errors before `work` runs.
 */
export interface W5RemovalEnvelopeHost<O> {
  /** Reports an archive failure's telemetry, under `options`' parent. */
  withFailureTelemetry<R>(
    target: WorktreeRecordTarget,
    options: O,
    work: () => Promise<R>,
  ): Promise<R>;
  /** Admits the worktree list storage for the removal. */
  withWorktreeListStorageAdmission<R>(work: () => Promise<R>): Promise<R>;
  /**
   * Hides the row from every projection before `work` waits on anything, and
   * shows it again (or publishes its removal) once `work` settles.
   */
  withRemovalPending<R>(
    target: WorktreeRecordTarget,
    work: () => Promise<R>,
  ): Promise<R>;
  /** Tracks the processes that write into the checkout while `work` runs. */
  withWriterTracking<R>(
    target: WorktreeRecordTarget,
    work: () => Promise<R>,
  ): Promise<R>;
  /** The removal's diagnostic context and its browser retirement deadline. */
  withDiagnosticScope<R>(work: () => Promise<R>): Promise<R>;
  /** Admits the scope's deletion: no new chat state or activity is recorded. */
  withScopeDeletion<R>(
    target: WorktreeRecordTarget,
    work: () => Promise<R>,
  ): Promise<R>;
  /** Begins the chat queue's deletion; rolls it back unless it was committed. */
  withQueueDeletion<R>(
    target: WorktreeRecordTarget,
    work: (queue: W5QueueDeletion) => Promise<R>,
  ): Promise<R>;
  /**
   * Prepares the browser profile's retirement before `work` unless deferred,
   * and settles a prepared one when `work` fails.
   */
  withBrowserRetirementPrepared<R>(
    target: WorktreeRecordTarget,
    deferPreparation: boolean,
    work: (prepare: () => Promise<void>) => Promise<R>,
  ): Promise<R>;
  /** Waits for, or refuses, the target's in-flight work. */
  withArchiveDrain<R>(
    target: WorktreeRecordTarget,
    work: () => Promise<R>,
  ): Promise<R>;
}

/** What runs inside the envelope: the removal's own work. */
export type W5RemovalEnvelopeWork<R> = (
  onLiveSessionsDestroyed: () => void,
  onArchiveDeletionCommitted: () => void,
  prepareBrowserRetirement: () => Promise<void>,
) => Promise<R>;

/**
 * Runs a worktree removal's work inside its envelope: telemetry, the list
 * storage admission and one fence holder for every fence the work raises,
 * then the host's removal envelope members in today's order.
 */
/** What the envelope itself reads of its options. */
export interface W5RemovalEnvelopeOptions {
  deferBrowserRetirementPreparation?: boolean;
}

export function withRemovalEnvelope<O extends W5RemovalEnvelopeOptions, R>(
  host: W5RemovalEnvelopeHost<O>,
  live: Pick<W5LiveResourcePort, 'holdFences'>,
  target: WorktreeRecordTarget,
  options: O,
  work: W5RemovalEnvelopeWork<R>,
): Promise<R> {
  return host.withFailureTelemetry(target, options, () =>
    host.withWorktreeListStorageAdmission(() =>
      live.holdFences(() =>
        host.withRemovalPending(target, () =>
          host.withWriterTracking(target, () =>
            host.withDiagnosticScope(() =>
              host.withScopeDeletion(target, () =>
                host.withQueueDeletion(target, (queue) =>
                  host.withBrowserRetirementPrepared(
                    target,
                    options.deferBrowserRetirementPreparation === true,
                    (prepare) =>
                      host.withArchiveDrain(target, () =>
                        work(
                          queue.markSessionsDestroyed,
                          queue.commit,
                          prepare,
                        ),
                      ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  );
}

// ---------------------------------------------------------------------------
// Finalize: the cleanup every worktree removal ends with
// ---------------------------------------------------------------------------

/** What core reads of a removal's finalize inputs; every field is path-free. */
export interface W5FinalizeView {
  /** Where the worktree's archive artifacts sit. */
  containerId: string;
  /** The reserved incarnation a create left, removed instead of the row. */
  setupRef?: WorktreeRecordTarget & { createdAt: string };
  hasPersistedRow: boolean;
  /** The canonical row removal runs in the host's commit scope. */
  hasCommitScope: boolean;
  remainingWorktreeOrder?: readonly string[];
  expectedRemainingWorktreeOrder?: readonly string[];
  pipelineCleanup: PromiseSettledResult<{
    readonly warnings: readonly string[];
    readonly failedRelocationIds: readonly string[];
  }>;
  turnDiffCleanupFailed: boolean;
  teardownWarnings: readonly string[];
  /** Present when the removal keeps an archive. */
  archive?: {
    manifestVersion: number;
    createdAt: string;
    warnings: readonly string[];
    /** A cleanup recovery after the manifest committed. */
    alreadyCommitted: boolean;
  };
}

/**
 * Finalize's host members. `context` is the host's own per-removal state,
 * opaque to core. Each member does one step's host work; core journals the
 * steps, raises and commits the fences and removes the row.
 */
export interface W5FinalizeHost<C> {
  setPhase(context: C, phase: 'commit-cleanup'): void;
  countArchivedExecutions(context: C): Promise<number>;
  /** Refuses when the archived source's incarnation changed. */
  assertSourceGeneration(context: C): Promise<void>;
  /** Commits the archive's manifest with its execution count. */
  commitManifest(context: C, executionCount: number): Promise<void>;
  notifyArchived(context: C): void;
  /** Commits the browser profile's retirement; its warnings. */
  commitBrowserRetirement(
    context: C,
    kind?: 'git_quarantine',
  ): Promise<string[]>;
  cleanupPersistedData(
    context: C,
    chatSearchDisposition: 'container-archived' | 'delete',
  ): Promise<string[]>;
  cleanupCompatibilitySymlinks(context: C): Promise<string[]>;
  /** Chat search indexing, the archive list broadcast and disk usage; best effort. */
  publishArchivedContainer(context: C): Promise<string[]>;
  /** Refuses as recovery-required unless the row list reads authoritatively. */
  refuseUnlessListAuthoritative(context: C): Promise<void>;
  /** Runs the canonical row removal in the host's commit scope and list lock. */
  withCommitScope<R>(context: C, work: () => Promise<R>): Promise<R>;
  consumeSetupCancellation(context: C): void;
  /** Ends the removed worktree's Git and post-create setup. */
  endSetups(context: C): void;
  notifyRemovalCommitted(context: C): void;
  /**
   * Retires a deferred browser profile. `cleanupRequired` keeps the removal's
   * cleanup marker until the profile is retired, which a timeout also leaves
   * without a warning; the spine marks it.
   */
  retireDeferredBrowserProfile(
    context: C,
  ): Promise<{ warnings: string[]; cleanupRequired: boolean }>;
  retryTemporaryWorkspaceDeletion(
    workspaceId: string,
  ): Promise<{ id: string; name: string } | null>;
  warningRequiresCleanup(warning: string): boolean;
}

export interface W5FinalizePorts<C> {
  host: W5FinalizeHost<C>;
  steps: W5DestructiveSteps;
  live: Pick<
    W5LiveResourcePort,
    'releaseWorktreeFence' | 'commitWorktreeFence'
  >;
  decisions: Pick<
    W5LifecycleDecisionPort<W5LifecycleTypes>,
    | 'applyReservedWorktreeRemoval'
    | 'applyArchivedWorktreeRowRemoval'
    | 'applyArchiveCleanupTombstone'
  >;
  completeGitCapture(target: W5ArchiveContainerTarget): Promise<void>;
}

export interface W5FinalizeResult {
  warnings: string[];
  removedTemporaryWorkspaceId?: string;
  removedTemporaryWorkspaceName?: string;
}

/**
 * Finishes a worktree's removal: an archive's manifest commit and its notices,
 * the persisted data cleanup, the canonical row removal, then the watcher
 * fence commit and the browser and temporary workspace cleanups. Until the row
 * is removed, a failure releases this removal's fence.
 */
export async function finalizeWorktreeRemoval<C>(
  ports: W5FinalizePorts<C>,
  target: WorktreeRecordTarget,
  view: W5FinalizeView,
  context: C,
  onArchiveDeletionCommitted?: () => void,
): Promise<W5FinalizeResult> {
  const { host, steps, live, decisions } = ports;
  const { archive, pipelineCleanup } = view;
  let worktreeRecordRemoved = false;
  host.setPhase(context, 'commit-cleanup');
  try {
    const warnings =
      pipelineCleanup.status === 'fulfilled'
        ? [...pipelineCleanup.value.warnings]
        : [];
    warnings.push(...(archive?.warnings ?? []));

    if (archive && pipelineCleanup.status === 'rejected') {
      throw pipelineCleanup.reason instanceof Error
        ? pipelineCleanup.reason
        : new Error(String(pipelineCleanup.reason));
    }

    if (
      archive &&
      pipelineCleanup.status === 'fulfilled' &&
      pipelineCleanup.value.failedRelocationIds.length > 0
    ) {
      throw new Error(
        `Failed to archive workflow execution artifacts: ${pipelineCleanup.value.failedRelocationIds.join(
          ', ',
        )}`,
      );
    }

    // Git teardown has already crossed its verified quarantine commit point.
    // Publish the manifest before destroying auxiliary live metadata; a commit
    // failure preserves the staged descriptor and refs for an idempotent retry.
    if (archive) {
      if (!archive.alreadyCommitted) {
        const executionCount = await host.countArchivedExecutions(context);
        await host.assertSourceGeneration(context);
        await steps.step('retained-manifest-commit', () =>
          host.commitManifest(context, executionCount),
        );
      }
      // The archive has committed, so its scope becomes read-only now and a
      // restore can rebind it even if the cleanup below fails.
      host.notifyArchived(context);
      // Git quarantine has crossed its commit point; browser profile metadata
      // can no longer fail the archive.
      warnings.push(
        ...(await steps.step('browser-retirement', () =>
          host.commitBrowserRetirement(context, 'git_quarantine'),
        )),
      );
      if (!archive.alreadyCommitted && archive.manifestVersion === 2) {
        await steps.step('git-capture-completion', () =>
          ports.completeGitCapture({
            ...target,
            containerId: view.containerId,
            expectedCreatedAt: archive.createdAt,
          }),
        );
      }
    }

    warnings.push(
      ...(await steps.step('sidecar-cleanup', () =>
        host.cleanupPersistedData(
          context,
          archive ? 'container-archived' : 'delete',
        ),
      )),
    );
    if (view.turnDiffCleanupFailed) {
      warnings.push(
        'Failed to remove persisted turn diff tree refs for this worktree.',
      );
    }
    warnings.push(...view.teardownWarnings);
    if (view.hasPersistedRow) {
      warnings.push(
        ...(await steps.step('compatibility-symlinks', () =>
          host.cleanupCompatibilitySymlinks(context),
        )),
      );
    }

    if (archive)
      warnings.push(...(await host.publishArchivedContainer(context)));

    let setupRecordRemoved = true;
    const { setupRef } = view;
    const order = {
      remainingWorktreeOrder: view.remainingWorktreeOrder,
      expectedRemainingWorktreeOrder: view.expectedRemainingWorktreeOrder,
    };
    const removeCanonicalRow = async (): Promise<void> => {
      if (archive?.alreadyCommitted)
        await host.refuseUnlessListAuthoritative(context);
      if (setupRef) {
        setupRecordRemoved = await decisions.applyReservedWorktreeRemoval(
          setupRef,
          { kind: 'worktree.create.reservation.remove', ...order },
        );
      } else {
        await decisions.applyArchivedWorktreeRowRemoval(target, {
          kind: 'worktree.archive.row.remove',
          ...order,
        });
      }
    };
    await steps.canonicalRemoval('canonical-row-removal', () =>
      view.hasCommitScope
        ? host.withCommitScope(context, removeCanonicalRow)
        : removeCanonicalRow(),
    );
    if (setupRef) {
      if (!setupRecordRemoved) {
        await decisions.applyArchiveCleanupTombstone(target, {
          kind: 'worktree.archive.cleanup.tombstone',
          createdAt: setupRef.createdAt,
        });
      }
      host.consumeSetupCancellation(context);
    }
    worktreeRecordRemoved = true;
    host.endSetups(context);
    if (!archive) {
      // The deletion has committed: the worktree record is gone.
      host.notifyRemovalCommitted(context);
      // Commit only after the worktree record is irreversibly removed; earlier
      // deletion phases must remain side-effect free.
      warnings.push(
        ...(await steps.step('browser-retirement', () =>
          host.commitBrowserRetirement(context),
        )),
      );
    }
    const deferred = await steps.step('deferred-browser-retirement', () =>
      host.retireDeferredBrowserProfile(context),
    );
    if (deferred.cleanupRequired) steps.markCleanupRequired();
    warnings.push(...deferred.warnings);

    // Persisted chat state and the worktree record are now irreversibly gone.
    // Discard frozen prompts before optional temporary-workspace bookkeeping so
    // a later failure cannot restart work against the deleted scope.
    await steps.step('watcher-commit', () => live.commitWorktreeFence(target));
    onArchiveDeletionCommitted?.();

    const removedTemporaryWorkspace = await steps.step(
      'temporary-workspace-cleanup',
      () => host.retryTemporaryWorkspaceDeletion(target.workspaceId),
    );

    if (warnings.some((warning) => host.warningRequiresCleanup(warning))) {
      steps.markCleanupRequired();
    }
    return {
      warnings,
      ...(removedTemporaryWorkspace
        ? {
            removedTemporaryWorkspaceId: removedTemporaryWorkspace.id,
            removedTemporaryWorkspaceName: removedTemporaryWorkspace.name,
          }
        : {}),
    };
  } catch (error) {
    if (!worktreeRecordRemoved) await live.releaseWorktreeFence(target);
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Worktree discard (CAN-5334)
// ---------------------------------------------------------------------------

export interface W5DiscardPorts<
  T extends W5WorktreeRemovalHostTypes,
  O extends W5RemovalEnvelopeOptions,
> {
  host: W5WorktreeRemovalHostPort<T>;
  runner: Pick<W5DestructiveStepRunner, 'runDiscard'>;
  journal: Pick<W5LifecycleJournalPort, 'retireSuperseded'>;
  live: W5LiveResourcePort;
  envelope: { host: W5RemovalEnvelopeHost<O>; options: O };
  finalize: Omit<W5FinalizePorts<T['finalizeContext']>, 'steps' | 'live'>;
}

class DiscardRefused extends Error {
  constructor(readonly result: WorktreeDiscardResult & { status: 'refused' }) {
    super('The worktree discard was refused.');
    this.name = 'DiscardRefused';
  }
}

interface DiscardOutcome extends W5FinalizeResult {
  success: true;
  removed: WorktreeDiscardTargetKind[];
  gitCleanup: WorktreeDiscardGitCleanup[];
}

/**
 * Settles every promise, then rejects with the first rejection, so no
 * started step outlives the caller.
 */
async function settleAll(values: readonly Promise<unknown>[]): Promise<void> {
  let failure: { reason: unknown } | undefined;
  await Promise.all(
    values.map((value) =>
      value.catch((reason: unknown) => {
        failure ??= { reason };
        return undefined;
      }),
    ),
  );
  if (failure) throw failure.reason;
}

function refusedWith<T extends W5WorktreeRemovalHostTypes>(
  host: W5WorktreeRemovalHostPort<T>,
  inspection: W5DiscardInspection<T>,
  reason: WorktreeDiscardRefusal,
  retry?: WorktreeDiscardRetry,
): DiscardRefused {
  return new DiscardRefused({
    status: 'refused',
    reason,
    description: host.refusedDescription(inspection.description, reason, retry),
  });
}

/** The split, live-delegate and background-work safeguards archive applies. */
function admissionRefusal<T extends W5WorktreeRemovalHostTypes>(
  host: W5WorktreeRemovalHostPort<T>,
  inspection: W5DiscardInspection<T>,
): DiscardRefused | null {
  const { workspaceId, worktreeId } = inspection.description;
  return host.checkDiscardAdmission({ workspaceId, worktreeId }) === 'busy'
    ? refusedWith(host, inspection, 'busy')
    : null;
}

/** The refusal for a description that no longer matches the confirmation. */
function bindingRefusal<T extends W5WorktreeRemovalHostTypes>(
  inspection: W5DiscardInspection<T>,
  confirmation: string,
): DiscardRefused | null {
  const { description } = inspection;
  if (
    description.status !== 'discardable' ||
    (!inspection.plan && !inspection.retained)
  )
    return new DiscardRefused({
      status: 'refused',
      reason: description.refusal?.reason ?? 'no-broken-removal',
      description,
    });
  if (description.confirmation !== confirmation)
    return new DiscardRefused({
      status: 'refused',
      reason: 'changed',
      description,
    });
  return null;
}

/**
 * The user-only discard (CAN-5334). Resolves with a typed refusal instead of
 * throwing one; an unexpected failure still rejects.
 */
export async function discardWorktreeInCore<
  T extends W5WorktreeRemovalHostTypes,
  O extends W5RemovalEnvelopeOptions,
>(
  ports: W5DiscardPorts<T, O>,
  request: {
    workspaceId: string;
    worktreeId: string;
    confirmation: string;
    /** CAN-5338: the confirmed description lists a retained archive. */
    retainedArchives?: boolean;
  },
): Promise<WorktreeDiscardResult> {
  const { host } = ports;
  const { workspaceId, worktreeId, confirmation } = request;
  const target = { workspaceId, worktreeId };
  const options =
    request.retainedArchives === true ? { retainedArchives: true } : {};
  const attentionGenerations = await host.captureAttention(workspaceId);
  // Refuse before the envelope when nothing could match; a refusal inside it
  // is reported as an archive failure, so only a race reaches one there.
  const first = await host.inspectDiscard(target, options);
  if (first.retained) {
    const unbound = bindingRefusal(first, confirmation);
    if (unbound) return unbound.result;
    const result = await discardRetainedArchive(ports, target, confirmation);
    if (result.status === 'discarded')
      await host.resolveAttention(
        target,
        first.description.createdAt,
        attentionGenerations,
      );
    return result;
  }
  const early =
    bindingRefusal(first, confirmation) ?? admissionRefusal(host, first);
  if (early) return early.result;
  try {
    const outcome = await withRemovalEnvelope(
      ports.envelope.host,
      ports.live,
      target,
      ports.envelope.options,
      (onLiveSessionsDestroyed, onArchiveDeletionCommitted) =>
        host.withWorkspaceArchiveLock(workspaceId, async () => {
          const fresh = await host.inspectDiscard(target, {});
          const refusal =
            bindingRefusal(fresh, confirmation) ??
            admissionRefusal(host, fresh);
          if (refusal) throw refusal;
          const { plan } = fresh;
          if (!plan) throw refusedWith(host, fresh, 'no-broken-removal');
          if (fresh.description.verifyAtDiscard) {
            // Verify before any journal write; repair is the redo's own step.
            const verdict = await host.verifyQuarantineSnapshots(
              target,
              plan.ref,
            );
            if (verdict === 'match')
              throw refusedWith(
                host,
                fresh,
                'retry-available',
                'delete-project',
              );
            if (verdict === 'error')
              throw refusedWith(host, fresh, 'source-unverified');
          }
          return executeDiscard(
            ports,
            target,
            plan,
            onLiveSessionsDestroyed,
            onArchiveDeletionCommitted,
          );
        }),
    );
    await host.resolveAttention(
      target,
      first.description.createdAt,
      attentionGenerations,
    );
    return {
      status: 'discarded',
      removed: outcome.removed,
      gitCleanup: outcome.gitCleanup,
      warnings: outcome.warnings,
      ...(outcome.removedTemporaryWorkspaceId
        ? { removedTemporaryWorkspaceId: outcome.removedTemporaryWorkspaceId }
        : {}),
    };
  } catch (error) {
    if (error instanceof DiscardRefused) return error.result;
    throw error;
  }
}

/**
 * CAN-5338: the retained archive's discard. No row, so no deletion envelope:
 * the container operation lock (inside the workspace archive lock, the
 * order the ordinary deletion takes) serializes it with restore, retention
 * and the ordinary deletion. It re-describes and binds under that lock.
 */
async function discardRetainedArchive<
  T extends W5WorktreeRemovalHostTypes,
  O extends W5RemovalEnvelopeOptions,
>(
  ports: W5DiscardPorts<T, O>,
  target: WorktreeRecordTarget,
  confirmation: string,
): Promise<WorktreeDiscardResult> {
  const { host } = ports;
  let committed: { retained: T['retainedArchive'] } | undefined;
  try {
    const outcome = await host.withContainerOperationLock(target, async () => {
      const fresh = await host.inspectDiscard(target, {
        retainedArchives: true,
      });
      const refusal = bindingRefusal(fresh, confirmation);
      if (refusal) throw refusal;
      if (fresh.retained === undefined)
        throw refusedWith(host, fresh, 'no-broken-removal');
      const result = await host.discardRetainedArchive(fresh.retained);
      committed = { retained: fresh.retained };
      return result;
    });
    if (committed) host.notifyRetainedArchiveDeleted(committed.retained);
    await host
      .retryTemporaryWorkspaceDeletion(target.workspaceId)
      .catch(() => null);
    return { status: 'discarded', ...outcome };
  } catch (error) {
    if (error instanceof DiscardRefused) return error.result;
    throw error;
  }
}

async function executeDiscard<
  T extends W5WorktreeRemovalHostTypes,
  O extends W5RemovalEnvelopeOptions,
>(
  ports: W5DiscardPorts<T, O>,
  target: WorktreeRecordTarget,
  plan: { view: W5DiscardPlanView; ref: T['discardPlan'] },
  onLiveSessionsDestroyed: () => void,
  onArchiveDeletionCommitted: () => void,
): Promise<DiscardOutcome> {
  const { host, journal } = ports;
  const { view, ref } = plan;
  // A retry reports the whole discard: earlier attempts' journaled effects too.
  const removed = new Set<WorktreeDiscardTargetKind>(
    view.resume
      ? removedByEarlierAttempts(
          view.resume,
          view.targets.map((kind) => ({ kind })),
        )
      : [],
  );
  let gitCleanup: W5DiscardGitCleanupResult[] = [];
  const removedInOrder = (): WorktreeDiscardTargetKind[] =>
    REMOVAL_ORDER.filter((kind) => removed.has(kind));
  const { supersedes } = view;
  const stepDone = (phase: string): boolean =>
    view.resume?.steps.some(
      (step) => step.phase === phase && step.state === 'done',
    ) === true;
  return ports.runner.runDiscard(
    {
      workspaceId: target.workspaceId,
      worktreeId: target.worktreeId,
      createdAt: view.createdAt,
      capturedKeys: {
        storageKey: view.capturedKeys.storageKey,
        checkoutName: view.capturedKeys.checkoutName,
      },
      ...(view.supersede ? { supersede: view.supersede } : {}),
      ...(view.resume ? { resume: view.resume } : {}),
      ownedPaths: host.discardOwnedPaths(ref),
      readCreatedAt: () => host.readRowCreatedAt(target),
      projectOutcome: (outcome: DiscardOutcome) => ({
        success: outcome.success,
        warnings: outcome.warnings,
        ...(outcome.removedTemporaryWorkspaceId
          ? {
              removedTemporaryWorkspaceId: outcome.removedTemporaryWorkspaceId,
              removedTemporaryWorkspaceName:
                outcome.removedTemporaryWorkspaceName,
            }
          : {}),
        // Zod strips this from every archive outcome parse (§1.1).
        discard: { removed: outcome.removed, gitCleanup: outcome.gitCleanup },
      }),
    },
    async (steps) => {
      const sourceSet = sourceSetPhaseOf(view.sources);
      if (view.hasRow && lastSourceSetPhase(view.resume) !== sourceSet)
        await steps.step(sourceSet, () => Promise.resolve());
      const response = await discardTail(ports, steps, target, plan, {
        onLiveSessionsDestroyed,
        onArchiveDeletionCommitted,
        removeTargets: async () => {
          for (const kind of REMOVAL_ORDER.filter(
            (candidate) => candidate !== 'files-only-recovery',
          ))
            for (const [index, targetKind] of view.targets.entries()) {
              if (targetKind !== kind) continue;
              await steps.step(`${TARGET_PHASE_PREFIX}${kind}`, () =>
                host.removeDiscardTarget(target, ref, index),
              );
              removed.add(kind);
            }
          if (view.resume && stepDone('discard:git-cleanup'))
            gitCleanup = resumedGitCleanup(view.resume, view.sources);
          else
            gitCleanup = await steps.step('discard:git-cleanup', async () => {
              const results = await host.cleanUpDiscardGitMetadata(target, ref);
              // Journaled before the step is done, so a retry reports them.
              for (const result of results)
                await steps.step(
                  `${GIT_RESULT_PHASE_PREFIX}${result.outcome}:${result.repoId}`,
                  () => Promise.resolve(),
                  { error: result.error },
                );
              return results;
            });
          for (const [index, targetKind] of view.targets.entries()) {
            if (targetKind !== 'files-only-recovery') continue;
            await steps.step('discard:target:files-only-recovery', async () => {
              // A manifest committed since describe makes it a retained archive.
              if (await host.retainedManifestExists(target, view.containerId))
                throw new Error(
                  'A retained archive appeared; its files were preserved.',
                );
              await host.removeDiscardTarget(target, ref, index);
            });
            removed.add(targetKind);
          }
          if (supersedes && !stepDone('discard:retire-superseded'))
            await steps.step('discard:retire-superseded', () =>
              journal.retireSuperseded(target, supersedes),
            );
          return gitCleanup.flatMap(
            (result) => host.describeGitCleanup(result).warning ?? [],
          );
        },
      });
      return {
        ...response,
        removed: removedInOrder(),
        gitCleanup: gitCleanup.map((result) => ({
          repoId: result.repoId,
          status: host.describeGitCleanup(result).status,
        })),
      };
    },
  );
}

/**
 * CAN-5334: a confirmed discard's effects, inside its discard lifecycle, the
 * deletion envelope and the archive lock. Live state goes first, then
 * `removeTargets` (the discard's own steps), then the existing no-retention
 * tail: best-effort pipeline and turn diff cleanup, then finalize.
 */
async function discardTail<
  T extends W5WorktreeRemovalHostTypes,
  O extends W5RemovalEnvelopeOptions,
>(
  ports: W5DiscardPorts<T, O>,
  steps: W5DestructiveSteps,
  target: WorktreeRecordTarget,
  plan: { view: W5DiscardPlanView; ref: T['discardPlan'] },
  options: {
    onLiveSessionsDestroyed: () => void;
    onArchiveDeletionCommitted: () => void;
    removeTargets: () => Promise<string[]>;
  },
): Promise<W5FinalizeResult & { success: true }> {
  const { host, live } = ports;
  const { createdAt } = plan.view;
  host.markSetupCancellation(target, createdAt);
  try {
    host.setPhase('resource-drain');
    await steps.step('live-state-teardown', () =>
      live.drainWorktree(target, {
        onSessionsDestroyed: options.onLiveSessionsDestroyed,
      }),
    );
  } catch (error) {
    return host.failRemoval(target, createdAt, error);
  }
  let warnings: string[];
  try {
    // The fence is held before its fallible store and scheduler steps.
    await live.fenceWorktree(target);
    host.setPhase('teardown');
    warnings = await host.withRemovalVerification(
      target,
      options.removeTargets,
    );
  } catch (error) {
    await live.releaseWorktreeFence(target);
    return host.failRemoval(target, createdAt, error);
  }
  const runTail = async (): Promise<W5FinalizeResult & { success: true }> => {
    const [cleanupResult, turnDiffCleanupResult] = await Promise.allSettled([
      steps.step('pipeline-cleanup', () => host.cleanupPipelines(target), {
        bestEffort: true,
      }),
      settleAll(
        host
          .turnDiffRepos(plan.ref)
          .map((repo) =>
            steps.step(
              'turn-diff-cleanup',
              () => host.cleanupTurnDiffRefs(target, repo),
              { bestEffort: true },
            ),
          ),
      ),
    ]);
    const cleanup = await finalizeWorktreeRemoval(
      { ...ports.finalize, steps, live },
      target,
      {
        containerId: target.worktreeId,
        setupRef: { ...target, createdAt },
        hasPersistedRow: plan.view.hasRow,
        hasCommitScope: true,
        pipelineCleanup: cleanupResult,
        turnDiffCleanupFailed: turnDiffCleanupResult.status === 'rejected',
        teardownWarnings: warnings,
      },
      host.discardFinalizeContext(target, plan.ref),
      options.onArchiveDeletionCommitted,
    );
    return { success: true, ...cleanup };
  };
  return host.withCapturedKeys(plan.ref, runTail);
}
