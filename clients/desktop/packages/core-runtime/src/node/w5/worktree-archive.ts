import { randomUUID } from 'node:crypto';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import type { WorktreeRecordTarget } from './lifecycle-ports';
import type {
  W5ArchiveCapturePort,
  W5ArchiveContainerTarget,
} from './lifecycle-effect-ports';
import type { W5DestructiveSteps } from './destructive-step-runner';
import type {
  W5ArchiveContainerView,
  W5ArchiveFinalized,
  W5ArchiveRowView,
  W5ArchiveSharedHostPort,
  W5BranchDeleteMode,
  W5MultiRepoArchiveHostPort,
  W5MultiRepoArchiveHostTypes,
  W5RepoPendingDeletionView,
  W5SetupCancellationRef,
  W5WorktreeArchiveHostPort,
  W5WorktreeArchiveHostTypes,
} from './worktree-archive-host-port';

/*
 * A worktree archive or delete in core (CAN-4737 D1a single-repo, D1b
 * multi-repo): the step order, journal steps, refusals and branch decisions
 * Electron main's archive bodies ran, over its host's ports. The caller has
 * opened the destructive lifecycle and holds the archive admission; `steps`
 * journal into it. Both layouts share the prelude (`beginArchive`,
 * `prepareArchive`) and the epilogue (`finishArchive`); each owns its
 * teardown.
 */

type W5ArchiveCapture<T extends W5WorktreeArchiveHostTypes> = Pick<
  W5ArchiveCapturePort<T>,
  'prepareTeardown' | 'removeCheckout' | 'removeQuarantine' | 'deleteBranches'
>;

export interface W5WorktreeArchivePorts<T extends W5WorktreeArchiveHostTypes> {
  host: W5WorktreeArchiveHostPort<T>;
  capture: W5ArchiveCapture<T>;
  steps: W5DestructiveSteps;
}

export interface W5MultiRepoArchivePorts<
  T extends W5MultiRepoArchiveHostTypes,
> {
  host: W5MultiRepoArchiveHostPort<T>;
  capture: W5ArchiveCapture<T>;
  steps: W5DestructiveSteps;
}

export interface W5WorktreeArchiveRequest<
  T extends W5WorktreeArchiveHostTypes,
> extends WorktreeRecordTarget {
  containerId: string;
  host: T['request'];
  row: T['row'] | null;
  expectedCreatedAt?: string;
  expectedLastTouchedAt?: string;
  revalidateAutoArchivePolicy?: () => Promise<{ deleteBranch?: boolean }>;
  /** Runs the teardown scripts under the execution id core derives. */
  runTeardown?: (executionId: string) => Promise<void>;
  expectedBranchName?: string;
  expectedAutoArchiveBranches?: readonly { branchName?: string | null }[];
  resumeRecordedBranchDeletion?: boolean;
  deleteBranch?: boolean;
  requireArchivedContainer?: boolean;
}

const BRANCH_PRESERVED =
  'The local branch was preserved because its deletion could not be safely verified.';
const BRANCHES_PRESERVED =
  'Local branches were preserved because their deletion could not be safely verified.';

/**
 * The teardown scripts' execution id: one id per journal operation. A
 * successor lifecycle after an interruption is a new attempt with a new id;
 * carrying the interrupted step's id into it is CAN-10006, after D2.
 */
function teardownExecutionId(steps: W5DestructiveSteps): string {
  return `${steps.operationId() ?? `unjournaled-${randomUUID()}`}:teardown-script`;
}

function normalizeRequestedBranch(
  branchName: string | undefined,
): string | null {
  if (branchName === undefined) return null;
  if (!branchName || branchName.startsWith('-'))
    throw new Error('Branch name must be a non-empty value');
  return branchName;
}

function branchDeleteMode(
  choice: boolean | undefined,
  deleteFullyMergedByDefault: boolean,
): W5BranchDeleteMode | undefined {
  if (choice === true) return 'force';
  if (choice === false || !deleteFullyMergedByDefault) return undefined;
  return 'merged-only';
}

interface W5ArchiveBegun {
  target: WorktreeRecordTarget;
  rowView: W5ArchiveRowView | null;
  /** The request's choice, or the revalidated Auto Delete policy's. */
  deleteBranch: boolean | undefined;
  createdAt: string | undefined;
  setupRef: W5SetupCancellationRef | undefined;
  /** Abandons the setup's cancellation and throws the normalized error. */
  fail(error: unknown): never;
}

/**
 * The prelude both layouts share: eligibility and policy revalidation, the
 * setup cancellation, the teardown scripts under their execution id, and the
 * live-state drain.
 */
async function beginArchive<T extends W5WorktreeArchiveHostTypes>(
  host: W5ArchiveSharedHostPort<T>,
  steps: W5DestructiveSteps,
  request: W5WorktreeArchiveRequest<T>,
): Promise<W5ArchiveBegun> {
  const { workspaceId, worktreeId, row } = request;
  const target = { workspaceId, worktreeId };
  const rowView = row === null ? null : host.viewRow(row);
  if (
    (request.expectedLastTouchedAt !== undefined ||
      request.revalidateAutoArchivePolicy) &&
    rowView?.lastTouchedAt !== request.expectedLastTouchedAt
  )
    throw host.eligibilityChanged();
  const policy = await request.revalidateAutoArchivePolicy?.();
  const deleteBranch = policy
    ? policy.deleteBranch === true
    : request.deleteBranch;
  if (
    request.expectedCreatedAt &&
    rowView &&
    rowView.createdAt !== request.expectedCreatedAt
  )
    throw new Error(
      `Worktree ${rowView.name} changed after archive was requested`,
    );
  const createdAt = rowView?.createdAt ?? request.expectedCreatedAt;
  const setupRef: W5SetupCancellationRef | undefined = createdAt
    ? { ...target, createdAt }
    : undefined;
  // A pending setup takes a keep when it cleans up. shortcut: only a keep is
  // carried (the archive may still narrow a delete), so an explicit delete
  // with the preference off leaves a cancelled setup's branch; carry the
  // archive's final choice if that matters.
  if (setupRef)
    host.markSetupCancellation(
      setupRef,
      deleteBranch === false && rowView?.setupPhase === 'git-pending',
    );
  const fail = (error: unknown): never => {
    if (setupRef) host.abandonSetupCancellation(setupRef);
    throw host.normalizeError(error);
  };

  try {
    const { runTeardown } = request;
    if (runTeardown) {
      const executionId = teardownExecutionId(steps);
      host.setPhase('teardown-script');
      await steps.step('teardown-script', () => runTeardown(executionId), {
        stepFreeAsFirstChildStep: true,
        executionId,
      });
    }
    host.setPhase('resource-drain');
    await steps.step('live-state-teardown', () =>
      host.drainLiveState(request.host),
    );
  } catch (error) {
    fail(error);
  }
  return { target, rowView, deleteBranch, createdAt, setupRef, fail };
}

/**
 * The container prepare, the branch choice a missing checkout or an unpinned
 * Auto Delete branch narrows, and the required container's refusal.
 */
async function prepareArchive<T extends W5WorktreeArchiveHostTypes>(
  host: W5ArchiveSharedHostPort<T>,
  request: W5WorktreeArchiveRequest<T>,
  deleteBranch: boolean | undefined,
): Promise<{
  context: T['context'];
  container?: { handle: T['container']; view: W5ArchiveContainerView };
  effectiveDeleteBranch: boolean | undefined;
  /** The requested deletion is dropped: its branch cannot be verified. */
  branchesPreserved: boolean;
}> {
  const { context, worktreeMissing, container } = await host.prepare(
    request.host,
    request.row,
  );
  const branchesPreserved = worktreeMissing && deleteBranch === true;
  const effectiveDeleteBranch =
    branchesPreserved ||
    request.expectedAutoArchiveBranches?.some(
      ({ branchName }) => branchName === undefined,
    )
      ? false
      : deleteBranch;
  if (request.requireArchivedContainer && !container)
    throw new Error(
      'Cannot archive this worktree because it is not registered in the project.',
    );
  return {
    context,
    ...(container ? { container } : {}),
    effectiveDeleteBranch,
    branchesPreserved,
  };
}

async function deleteBranchRef<T extends W5WorktreeArchiveHostTypes>(
  host: W5ArchiveSharedHostPort<T>,
  steps: W5DestructiveSteps,
  branch: T['branchRef'],
  mode: W5BranchDeleteMode,
  propagateFailure: boolean,
): Promise<void> {
  if (!(await host.branchExists(branch))) return;
  try {
    await steps.step(
      'branch-delete-ref',
      () => host.deleteBranchRef(branch, mode),
      { bestEffort: !propagateFailure },
    );
  } catch (error) {
    if (propagateFailure) throw error;
  }
}

/**
 * The epilogue both layouts share: a rejected teardown's rollback, then the
 * pipeline and turn diff cleanup, finalize and the usage record.
 */
async function finishArchive<T extends W5WorktreeArchiveHostTypes>(
  host: W5ArchiveSharedHostPort<T>,
  steps: W5DestructiveSteps,
  request: W5WorktreeArchiveRequest<T>,
  begun: W5ArchiveBegun,
  archive: {
    context: T['context'];
    container: T['container'] | undefined;
    usage: T['usage'] | null;
    teardown: PromiseSettledResult<string[]>;
    cleanupTurnDiffs: () => Promise<void>;
  },
): Promise<{ success: true } & W5ArchiveFinalized> {
  const { teardown } = archive;
  if (teardown.status === 'rejected') {
    await host.releaseWatcherFence(begun.target);
    if (begun.setupRef) host.abandonSetupCancellation(begun.setupRef);
    throw teardown.reason instanceof Error
      ? teardown.reason
      : new Error(String(teardown.reason));
  }
  // Pipeline artifacts and diff refs wait for the checkout's teardown, which
  // succeeded or left a tolerated residue warning.
  const [pipelineCleanup, turnDiffCleanup] = await host.withCapturedKeys(
    request.host,
    () =>
      Promise.allSettled([
        steps.step('pipeline-cleanup', () =>
          host.cleanupPipelines(
            request.host,
            archive.context,
            archive.container,
          ),
        ),
        archive.cleanupTurnDiffs(),
      ]),
  );
  const finalized = await host.finalize({
    request: request.host,
    row: request.row,
    setupRef: begun.setupRef,
    container: archive.container,
    pipelineCleanup,
    turnDiffCleanup,
    teardownWarnings: teardown.value,
  });
  if (archive.usage !== null)
    host.recordDeletionUsage(begun.target, archive.usage, begun.createdAt);
  return { success: true, ...finalized };
}

export async function archiveSingleRepoWorktreeInCore<
  T extends W5WorktreeArchiveHostTypes,
>(
  ports: W5WorktreeArchivePorts<T>,
  request: W5WorktreeArchiveRequest<T>,
): Promise<{ success: true } & W5ArchiveFinalized> {
  const { host, steps } = ports;
  const { row } = request;
  const begun: W5ArchiveBegun = await beginArchive(host, steps, request);
  const { target, rowView } = begun;

  let prepared: Awaited<ReturnType<typeof prepareArchive<T>>>;
  try {
    prepared = await prepareArchive(host, request, begun.deleteBranch);
  } catch (error) {
    begun.fail(error);
  }
  const { context, container, effectiveDeleteBranch } = prepared;
  const branchPreservationWarning = prepared.branchesPreserved
    ? BRANCH_PRESERVED
    : undefined;

  if (!container || container.view.teardownCompleted)
    await host.cancelWatcherScope(target);
  const usage = await host.captureDeletionUsage(target, context);

  const removeRetainedCheckout = async (retained: {
    handle: T['container'];
    view: W5ArchiveContainerView;
  }): Promise<string[]> => {
    const mode = branchDeleteMode(
      effectiveDeleteBranch,
      await host.deleteBranchOnArchive(),
    );
    const expected = normalizeRequestedBranch(request.expectedBranchName);
    if (
      expected &&
      retained.view.capturedBranchNames.some((name) => name !== expected)
    )
      // A saved capture, not a live read: it never refreshes the record.
      throw host.branchChanged(expected, null);
    if (request.expectedAutoArchiveBranches)
      await host.assertAutoArchiveBranches(context, retained.handle);
    const archiveTarget: W5ArchiveContainerTarget = {
      ...target,
      containerId: request.containerId,
      expectedCreatedAt: retained.view.createdAt,
    };
    const plan = await steps.step('checkout-quarantine', () =>
      ports.capture.prepareTeardown(
        archiveTarget,
        host.teardownInput(request.host, retained.handle, {
          deleteBranches:
            effectiveDeleteBranch === false ? false : mode ? true : undefined,
          branchDeletionMode: mode,
          verifyCapturedBranches:
            request.expectedAutoArchiveBranches !== undefined,
        }),
      ),
    );
    const removals = host.teardownRemovals(plan);
    let warnings: string[] = [];
    if (!removals.alreadyRemoved) {
      const { checkout } = removals;
      if (!checkout)
        throw new Error(
          'Archived single-repository teardown target is missing.',
        );
      warnings = await steps.step('git-worktree-removal', () =>
        ports.capture.removeCheckout(archiveTarget, checkout.removal),
      );
      // A tolerated Git-removal residue is not a completed archive teardown.
      // Keep the verified journal and refs until the quarantine is truly gone.
      await steps.step('quarantine-directory-removal', () =>
        ports.capture.removeQuarantine(archiveTarget, removals.quarantine),
      );
      const { branch } = checkout;
      if (
        !request.resumeRecordedBranchDeletion &&
        branch !== undefined &&
        !removals.hasPendingBranches &&
        mode
      )
        await steps.step('branch-deletion', () =>
          deleteBranchRef(
            host,
            steps,
            branch,
            mode,
            effectiveDeleteBranch === true,
          ),
        );
    }
    await steps.step('branch-deletion', () =>
      ports.capture.deleteBranches(archiveTarget, removals.pendingBranches),
    );
    return warnings;
  };

  const removeCheckoutWithoutContainer = async (): Promise<string[]> => {
    const warnings = branchPreservationWarning
      ? [branchPreservationWarning]
      : [];
    const recorded = rowView?.hasPendingBranchDeletion === true;
    const shouldDeleteBranch =
      effectiveDeleteBranch === true ||
      (effectiveDeleteBranch === undefined && recorded);
    let pending = shouldDeleteBranch
      ? await host.readPendingDeletion(row, context)
      : null;
    if (shouldDeleteBranch && recorded && !pending)
      throw new Error(
        `Cannot safely delete local branch "${rowView?.branchName}" because its pending deletion journal is invalid or its repository is unavailable.`,
      );
    if (pending && !pending.view.inProjectRepository)
      throw new Error(
        `Cannot safely delete local branch "${pending.view.branchName}" because its pending deletion repository no longer matches the project repository.`,
      );
    if (
      effectiveDeleteBranch === false &&
      recorded &&
      !(await host.clearPendingDeletion(request.host))
    )
      throw new Error(
        'Cannot safely preserve the local branch because its pending deletion journal could not be cleared.',
      );
    let branchToDelete = pending?.view.branchName ?? null;
    const expected = normalizeRequestedBranch(request.expectedBranchName);
    const branch = await host.currentBranch(context);
    if (expected && branch === 'HEAD') throw host.branchChanged(expected, null);
    if (branch && branch !== 'HEAD') {
      if (expected && branch !== expected)
        throw host.branchChanged(expected, branch);
      branchToDelete = branch;
      if (shouldDeleteBranch) {
        if (pending && pending.view.branchName !== branch)
          throw new Error(
            `Cannot safely delete local branch "${pending.view.branchName}" because the worktree branch changed after deletion was confirmed.`,
          );
        const tip = await host.branchTip(context, pending?.handle, branch);
        if (pending && pending.view.expectedTip !== tip)
          throw new Error(
            `Cannot safely delete local branch "${branch}" because it changed after deletion was confirmed.`,
          );
        if (!pending) {
          pending = await host.recordPendingDeletion(
            request.host,
            context,
            branch,
            tip,
          );
          if (!pending)
            throw new Error(
              `Cannot safely delete local branch "${branch}" because its archived tip could not be persisted.`,
            );
        }
      }
    }
    if (expected && pending && pending.view.branchName !== expected)
      throw new Error(
        `Cannot safely archive the worktree because its pending deletion branch does not match the confirmed branch "${expected}".`,
      );
    if (shouldDeleteBranch && rowView?.branchName && !pending)
      throw new Error(
        `Cannot safely delete local branch "${rowView.branchName}" because its archived tip was not recorded.`,
      );
    warnings.push(
      ...(await steps.step('checkout-removal', () =>
        host.removeCheckout(context, target),
      )),
    );
    if (!branchToDelete) return warnings;
    if (shouldDeleteBranch && pending) {
      const recordedDeletion = pending.handle;
      if (await host.pendingBranchExists(recordedDeletion))
        await steps.step('branch-deletion', () =>
          host.deleteBranchIfMatches(recordedDeletion),
        );
      return warnings;
    }
    const mode = branchDeleteMode(
      effectiveDeleteBranch,
      await host.deleteBranchOnArchive(),
    );
    const projectBranch = host.projectBranch(context, branchToDelete);
    if (mode)
      await steps.step('branch-deletion', () =>
        deleteBranchRef(host, steps, projectBranch, mode, false),
      );
    return warnings;
  };

  const [teardown] = await Promise.allSettled([
    host.verifyWriters(
      context,
      container?.handle,
      async (): Promise<string[]> => {
        host.setPhase('teardown');
        if (container?.view.teardownCompleted) return [];
        if (container?.view.manifestVersion === 3)
          return steps.step('retained-git-cleanup', () =>
            host.finishRetainedRecovery(container.handle),
          );
        if (container?.view.manifestVersion === 2)
          return removeRetainedCheckout(container);
        // Without a container, or with an older one, the checkout goes as is.
        return removeCheckoutWithoutContainer();
      },
    ),
  ]);
  return finishArchive(host, steps, request, begun, {
    context,
    container: container?.handle,
    usage,
    teardown,
    cleanupTurnDiffs: () =>
      steps.cleanup('turn-diff-cleanup', () =>
        host.cleanupTurnDiffs(target, context),
      ),
  });
}

/**
 * A multi-repo worktree's archive or delete. Unlike a single-repo one, a
 * failure before the teardown settles also releases the watcher fence once
 * held, and the preservation warning leads every layout's warnings.
 */
export async function archiveMultiRepoWorktreeInCore<
  T extends W5MultiRepoArchiveHostTypes,
>(
  ports: W5MultiRepoArchivePorts<T>,
  request: W5WorktreeArchiveRequest<T>,
): Promise<{ success: true } & W5ArchiveFinalized> {
  const { host, steps } = ports;
  const { row } = request;
  const begun: W5ArchiveBegun = await beginArchive(host, steps, request);
  const { target, rowView } = begun;

  let watcherFenceHeld = false;
  let archived: {
    context: T['context'];
    container: T['container'] | undefined;
    turnDiffRepos: readonly T['turnDiffRepo'][];
    usage: T['usage'] | null;
    teardown: PromiseSettledResult<string[]>;
  };
  try {
    const { context, container, effectiveDeleteBranch, branchesPreserved } =
      await prepareArchive(host, request, begun.deleteBranch);
    // The host read this preference before it prepared the container.
    const mode = branchDeleteMode(
      effectiveDeleteBranch,
      await host.deleteBranchOnArchive(),
    );
    if (!container || container.view.teardownCompleted)
      await host.cancelWatcherScope(target);
    watcherFenceHeld = true;
    const turnDiffRepos = await host.turnDiffRepos(target, context);
    const usage = await host.captureDeletionUsage(target, context);

    const removeRetainedCheckouts = async (
      retained: { handle: T['container']; view: W5ArchiveContainerView },
      warnings: string[],
    ): Promise<string[]> => {
      const expected = normalizeRequestedBranch(request.expectedBranchName);
      const capturedRoot = retained.view.capturedRepositories.find(
        ({ repoId }) => repoId === WORKSPACE_ROOT_REPO_ID,
      );
      if (expected && capturedRoot && capturedRoot.branchName !== expected)
        throw host.branchChanged(expected, null, WORKSPACE_ROOT_REPO_ID);
      if (request.expectedAutoArchiveBranches)
        await host.assertAutoArchiveBranches(context, retained.handle);
      const archiveTarget: W5ArchiveContainerTarget = {
        ...target,
        containerId: request.containerId,
        expectedCreatedAt: retained.view.createdAt,
      };
      const plan = await steps.step('checkout-quarantine', () =>
        ports.capture.prepareTeardown(
          archiveTarget,
          host.teardownInput(request.host, context, retained.handle, {
            deleteBranches:
              effectiveDeleteBranch === false ? false : mode ? true : undefined,
            branchDeletionMode: mode,
            verifyCapturedBranches:
              request.expectedAutoArchiveBranches !== undefined,
          }),
        ),
      );
      const removals = host.teardownRemovals(plan);
      if (removals.alreadyRemoved) {
        await steps.step('branch-deletion', () =>
          ports.capture.deleteBranches(archiveTarget, removals.pendingBranches),
        );
        return warnings;
      }
      const rootTarget = removals.targets.find(
        ({ repoId }) => repoId === WORKSPACE_ROOT_REPO_ID,
      );
      // Each child, then the root. A deletion fills the plan's pending
      // branches, so the final step deletes every captured branch.
      for (const { removal } of [
        ...removals.targets.filter(
          ({ repoId }) => repoId !== WORKSPACE_ROOT_REPO_ID,
        ),
        ...(rootTarget ? [rootTarget] : []),
      ])
        warnings.push(
          ...(await steps.step('git-worktree-removal', () =>
            ports.capture.removeCheckout(archiveTarget, removal),
          )),
        );
      await steps.step('quarantine-directory-removal', () =>
        ports.capture.removeQuarantine(archiveTarget, removals.quarantine),
      );
      await steps.step('branch-deletion', () =>
        ports.capture.deleteBranches(archiveTarget, removals.pendingBranches),
      );
      return warnings;
    };

    const removeCheckoutsWithoutContainer = async (
      warnings: string[],
    ): Promise<string[]> => {
      const layout = host.legacyLayout(target, context, row);
      const shouldDeleteBranches =
        effectiveDeleteBranch === true ||
        (effectiveDeleteBranch === undefined && layout.hasPendingDeletions);
      const pending: {
        handle: T['pendingDeletion'];
        view: W5RepoPendingDeletionView;
      }[] = shouldDeleteBranches ? await host.readPendingDeletions(row) : [];
      const expected = normalizeRequestedBranch(request.expectedBranchName);
      for (const { handle, view } of pending) {
        const repository = await host.pendingDeletionRepository(
          context,
          handle,
        );
        if (repository === 'unconfigured')
          throw new Error(
            `Cannot safely delete local branch "${view.branchName}" because repository "${view.repoId}" is not part of the project configuration.`,
          );
        if (repository === 'replaced')
          throw new Error(
            `Cannot safely delete local branch "${view.branchName}" because repository "${view.repoId}" no longer matches its pending deletion repository.`,
          );
        if (
          expected &&
          view.repoId === WORKSPACE_ROOT_REPO_ID &&
          view.branchName !== expected
        )
          throw host.branchChanged(expected, null, WORKSPACE_ROOT_REPO_ID);
      }
      if (
        effectiveDeleteBranch === false &&
        layout.hasPendingDeletions &&
        !(await host.clearPendingDeletions(request.host))
      )
        throw new Error(
          'Cannot safely preserve local branches because their pending deletion journal could not be cleared.',
        );

      const recordPendingDeletion = async (
        repoId: string,
        checkout: T['checkout'],
        branchName: string,
      ): Promise<void> => {
        if (!shouldDeleteBranches) return;
        const recorded = pending.find(({ view }) => view.repoId === repoId);
        if (recorded) {
          if (
            !(await host.recordedRepositoryMatches(recorded.handle, checkout))
          )
            throw new Error(
              `Cannot safely delete local branch "${recorded.view.branchName}" because repository "${repoId}" no longer matches its pending deletion repository.`,
            );
          if (recorded.view.branchName !== branchName)
            throw new Error(
              `Cannot safely delete local branch "${recorded.view.branchName}" because repository "${repoId}" changed branches after deletion was confirmed.`,
            );
          return;
        }
        if (
          expected &&
          repoId === WORKSPACE_ROOT_REPO_ID &&
          branchName !== expected
        )
          throw new Error(
            `Cannot safely archive the worktree because repository "${repoId}" changed branches after deletion was confirmed for "${expected}".`,
          );
        pending.push(await host.capturePendingDeletion(checkout, branchName));
      };

      // A group's branch is read from its first member on a branch.
      const groupBranches: (string | null)[] = [];
      for (const group of layout.groups) {
        let branchName: string | null = null;
        for (const { checkout } of group.members) {
          const branch = await host.checkoutBranch(checkout);
          if (branch && branch !== 'HEAD') {
            branchName = branch;
            break;
          }
        }
        groupBranches.push(branchName);
        if (!branchName) continue;
        for (const { repoId, checkout } of group.members)
          await recordPendingDeletion(repoId, checkout, branchName);
      }

      let rootBranch: string | null = null;
      if (layout.root) {
        const branch = await host.checkoutBranch(layout.root);
        if (expected && branch === 'HEAD')
          throw host.branchChanged(expected, null, WORKSPACE_ROOT_REPO_ID);
        if (branch && branch !== 'HEAD') {
          rootBranch = branch;
          if (expected && branch !== expected)
            throw host.branchChanged(expected, branch, WORKSPACE_ROOT_REPO_ID);
          await recordPendingDeletion(
            WORKSPACE_ROOT_REPO_ID,
            layout.root,
            branch,
          );
        }
      }

      const staleTargets = await host.listStaleTargets(context);

      if (shouldDeleteBranches) {
        if (pending.length === 0 && rowView?.branchName)
          throw new Error(
            `Cannot safely delete local branches for "${rowView.branchName}" because their archived tips were not recorded.`,
          );
        if (
          !(await host.recordPendingDeletions(
            request.host,
            pending.map(({ handle }) => handle),
          ))
        )
          throw new Error(
            'Cannot safely delete local branches because their archived tips could not be persisted.',
          );
      }

      for (const [index, group] of layout.groups.entries()) {
        for (const { checkout, outOfScope } of group.members) {
          // Explicitly excluded, absent children grant no source cleanup.
          // Retention's worktreeMissing flag does not cover explicit deletes.
          if (outOfScope && (await host.checkoutAbsent(checkout))) continue;
          warnings.push(
            ...(await steps.step('checkout-removal', () =>
              host.removeCheckoutAt(checkout),
            )),
          );
        }
        const branchName = groupBranches[index];
        if (branchName && mode && !shouldDeleteBranches) {
          const branch = host.branchAt(group.owner, branchName);
          await steps.step('branch-deletion', () =>
            deleteBranchRef(host, steps, branch, mode, false),
          );
        }
      }

      for (const { handle, view } of staleTargets) {
        if (view.linkedWorktree)
          warnings.push(
            ...(await steps.step('checkout-removal', () =>
              host.removeStaleTarget(handle),
            )),
          );
        else
          await steps.step('directory-removal', async () => {
            await host.removeStaleTarget(handle);
          });
      }

      const { root } = layout;
      if (root) {
        warnings.push(
          ...(await steps.step('checkout-removal', () =>
            host.removeCheckoutAt(root),
          )),
        );
        if (rootBranch && mode && !shouldDeleteBranches) {
          const branch = host.branchAt(root, rootBranch);
          await steps.step('branch-deletion', () =>
            deleteBranchRef(host, steps, branch, mode, false),
          );
        }
      } else {
        const quiet = warnings.length === 0;
        warnings.push(
          ...(await steps.step('directory-removal', () =>
            host.removeTopLevelDirectory(target, context, quiet),
          )),
        );
      }
      if (shouldDeleteBranches)
        await steps.step('branch-deletion', () =>
          host.deletePendingDeletions(pending.map(({ handle }) => handle)),
        );
      return warnings;
    };

    const [teardown] = await Promise.allSettled([
      host.verifyWriters(
        context,
        container?.handle,
        async (): Promise<string[]> => {
          host.setPhase('teardown');
          const warnings = branchesPreserved ? [BRANCHES_PRESERVED] : [];
          if (container?.view.teardownCompleted) return warnings;
          if (container?.view.manifestVersion === 3)
            return [
              ...warnings,
              ...(await steps.step('retained-git-cleanup', () =>
                host.finishRetainedRecovery(container.handle),
              )),
            ];
          if (container?.view.manifestVersion === 2)
            return removeRetainedCheckouts(container, warnings);
          // Without a container, or an older one, each checkout goes as is.
          return removeCheckoutsWithoutContainer(warnings);
        },
      ),
    ]);
    archived = {
      context,
      container: container?.handle,
      turnDiffRepos,
      usage,
      teardown,
    };
  } catch (error) {
    if (watcherFenceHeld) await host.releaseWatcherFence(target);
    begun.fail(error);
  }
  const { turnDiffRepos } = archived;
  return finishArchive(host, steps, request, begun, {
    context: archived.context,
    container: archived.container,
    usage: archived.usage,
    teardown: archived.teardown,
    cleanupTurnDiffs: async () => {
      // Every repository's cleanup settles before one failure reports.
      const cleanups = await Promise.allSettled(
        turnDiffRepos.map((repo) =>
          steps.cleanup('turn-diff-cleanup', () =>
            host.cleanupTurnDiffRepo(target, repo),
          ),
        ),
      );
      const failed = cleanups.find(({ status }) => status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
    },
  });
}
