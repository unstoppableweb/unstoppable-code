import {
  reusesExistingBranch,
  type WorktreeCreateBranchFacts,
  type WorktreeCreateCheckoutDirs,
  type WorktreeCreateGitPort,
  type WorktreeCreateRootFiles,
  type WorktreeCreateTarget,
} from './create-orchestration';

/*
 * Worktree repair orchestration (CAN-10303) for `workspace:repair-worktree`:
 * a multi-repository worktree's root files and member checkouts restored
 * after its create stopped at the source-root repair, or after a checkout
 * went missing. Core decides the order, the add mode for each checkout, the
 * retained creation's guard and its completion. The host keeps admission,
 * every read and path, the after-answer effects (the ready event, the held
 * sends, discovery, telemetry), and binds these ports, reusing create's own
 * port shapes so a daemon binding serves both (desktop:
 * `main/ipc/workspaces.ts`).
 */

/** The repair request, as the renderer sends it. */
export interface WorktreeRepairRequest {
  readonly workspaceId: string;
  readonly worktreeId: string;
  /** The branch a new checkout makes. */
  readonly branchName: string;
  /** The existing (or reused suggested) branch the create checked out. */
  readonly existingBranch?: string;
  readonly restoreClaudeMd: boolean;
  /** Each member's tracked base branch, by configured repository id. */
  readonly trackedRepoBaseBranches?: Readonly<Record<string, string>>;
}

/** The fields of a worktree's listed row that repair reads. */
export interface WorktreeRepairRow {
  readonly createdAt: string;
  readonly setupPhase?: string;
  readonly creation?: {
    readonly state?: string;
    readonly phase?: string;
    readonly operationId?: string;
  };
}

/** The row a completed source-root repair left, as its decision answers. */
export interface WorktreeRepairCompletedRow {
  readonly createdAt: string;
  readonly branchName: string;
  readonly creation?: {
    readonly state?: string;
    readonly operationId?: string;
  };
}

/**
 * One checkout repair restores: a `repos/` folder (`target.repoId` names the
 * folder), the configured repository it is made from, and each member it
 * serves with that member's own folder.
 */
export interface WorktreeRepairCheckout {
  readonly target: WorktreeCreateTarget;
  /** The configured repository id, which keys its tracked base. */
  readonly repoId: string;
  /** The repository's name, for messages. */
  readonly name: string;
  readonly members: readonly {
    readonly target: WorktreeCreateTarget;
    readonly name: string;
  }[];
}

export interface WorktreeRepairPorts<
  Row extends WorktreeRepairRow,
  Issue extends { readonly blocking: boolean; readonly message: string },
> {
  /** The worktree's listed row now; undefined when the list has none. */
  readRow(): Promise<Row | undefined>;
  /** Makes the worktree's metadata directory. */
  ensureDataDir(): Promise<void>;
  rootFiles: Pick<WorktreeCreateRootFiles<Issue>, 'repair'>;
  /** The checkouts to restore for the row first read (or none). */
  checkouts(row: Row | undefined): Promise<readonly WorktreeRepairCheckout[]>;
  folders: {
    exists(target: WorktreeCreateTarget): Promise<boolean>;
    /** Whether `target` is a registered worktree of `checkout`'s repository. */
    isRegistered(
      target: WorktreeCreateTarget,
      checkout: WorktreeRepairCheckout,
    ): Promise<boolean>;
  };
  dirs: Pick<WorktreeCreateCheckoutDirs, 'prepareParent'>;
  branchFacts: Pick<WorktreeCreateBranchFacts, 'existsAfterFetch'>;
  git: WorktreeCreateGitPort;
  decisions: {
    /** Records the repository a present checkout was made from (CAN-9520). */
    recordCheckoutRepository(
      checkout: WorktreeRepairCheckout,
      createdAt: string,
    ): Promise<void>;
    /** Completes a retained creation; the row it left, or none. */
    completeSourceRootRepair(
      createdAt: string,
      operationId: string,
    ): Promise<WorktreeRepairCompletedRow | null>;
  };
}

export interface WorktreeRepairOutcome {
  /** The completed creation's incarnation, when the repair completed one. */
  readonly createdAt?: string;
  /** The completed row's branch, for its ready event. */
  readonly completedBranchName?: string;
}

/** The workspace root's target in a multi-repository worktree. */
export function worktreeRepairRootTarget(
  request: Pick<WorktreeRepairRequest, 'workspaceId' | 'worktreeId'>,
): WorktreeCreateTarget {
  return { workspaceId: request.workspaceId, worktreeId: request.worktreeId };
}

/** A row whose creation waits on its source-root repair: repair completes it. */
export function isRetainedWorktreeCreation(row: WorktreeRepairRow): boolean {
  return (
    row.creation?.state === 'recovery-required' &&
    row.creation.phase === 'source-root-repair' &&
    row.setupPhase === 'git-pending'
  );
}

/**
 * Repairs a worktree's root files and its missing member checkouts, then
 * completes a creation retained at its source-root repair.
 */
export async function repairWorktree<
  Row extends WorktreeRepairRow,
  Issue extends { readonly blocking: boolean; readonly message: string },
>(
  ports: WorktreeRepairPorts<Row, Issue>,
  request: WorktreeRepairRequest,
): Promise<WorktreeRepairOutcome> {
  const repairedRow = await ports.readRow();
  const retainedCreation =
    repairedRow && isRetainedWorktreeCreation(repairedRow)
      ? repairedRow
      : undefined;
  const retainedOperationId = retainedCreation?.creation?.operationId;
  const assertRetainedIncarnation = async (): Promise<void> => {
    if (!retainedCreation || !retainedOperationId) return;
    const current = await ports.readRow();
    if (
      !current ||
      current.createdAt !== retainedCreation.createdAt ||
      current.creation?.operationId !== retainedOperationId
    ) {
      throw new Error(
        'Worktree creation changed while repairing its checkout; recovery is required.',
      );
    }
  };
  await assertRetainedIncarnation();
  await ports.ensureDataDir();

  const issues = await ports.rootFiles.repair(
    worktreeRepairRootTarget(request),
    request.restoreClaudeMd,
  );
  if (issues.some((issue) => issue.blocking)) {
    throw new Error(issues.map((issue) => issue.message).join('\n'));
  }
  await assertRetainedIncarnation();

  const checkouts = await ports.checkouts(repairedRow);
  const results = await Promise.allSettled(
    checkouts.map(async (checkout) => {
      const assertRegisteredWorktree = async (
        target: WorktreeCreateTarget,
        name: string,
      ): Promise<void> => {
        if (!(await ports.folders.isRegistered(target, checkout))) {
          throw new Error(
            `Repo "${name}" has an existing directory that is not a registered worktree`,
          );
        }
      };
      await assertRetainedIncarnation();
      const recordedPresent = await ports.folders.exists(checkout.target);
      if (recordedPresent)
        await assertRegisteredWorktree(checkout.target, checkout.name);
      // Each member's existing own folder, which health counts too: an
      // earlier repair's checkout is kept in place, never moved, and
      // anything else refuses rather than marking the row ready or adding a
      // checkout readers skip.
      let unplaced = false;
      for (const member of checkout.members) {
        if (
          member.target.repoId !== checkout.target.repoId &&
          (await ports.folders.exists(member.target))
        )
          await assertRegisteredWorktree(member.target, member.name);
        else unplaced = true;
      }
      if (recordedPresent || !unplaced) return;

      await ports.dirs.prepareParent(checkout.target);
      await assertRetainedIncarnation();
      const trackedBase = request.trackedRepoBaseBranches?.[checkout.repoId];
      if (request.existingBranch) {
        // CAN-10906: one absent with origin unchecked is refused rather than
        // made new from HEAD.
        const hasExistingBranch = reusesExistingBranch(
          await ports.branchFacts.existsAfterFetch(
            checkout.target,
            request.existingBranch,
          ),
          request.existingBranch,
          checkout.name,
        );
        const createdBranchName = hasExistingBranch
          ? await ports.git.add(checkout.target, request.existingBranch, {
              kind: 'existingBranch',
            })
          : await ports.git.add(checkout.target, request.branchName);
        const expectedBranchName = hasExistingBranch
          ? request.existingBranch
          : request.branchName;
        if (createdBranchName !== expectedBranchName) {
          throw new Error(
            `Repo "${checkout.name}" checked out branch "${createdBranchName}" instead of "${expectedBranchName}"`,
          );
        }
      } else if (trackedBase) {
        const createdBranchName = await ports.git.add(
          checkout.target,
          request.branchName,
          { kind: 'startPoint', startPoint: trackedBase },
        );
        if (createdBranchName !== request.branchName) {
          throw new Error(
            `Repo "${checkout.name}" created branch "${createdBranchName}" instead of "${request.branchName}"`,
          );
        }
      } else {
        await ports.git.add(checkout.target, request.branchName);
      }
    }),
  );

  const failed = results.filter(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  if (failed.length > 0) {
    throw new Error(
      failed
        .map((result) =>
          result.reason instanceof Error
            ? result.reason.message
            : String(result.reason),
        )
        .join('\n'),
    );
  }

  // Each checkout folder that exists was just made from its repository or
  // passed the registration check for it, so its record names it (CAN-9520),
  // before a retained creation completes.
  if (repairedRow)
    for (const checkout of checkouts)
      if (await ports.folders.exists(checkout.target))
        await ports.decisions.recordCheckoutRepository(
          checkout,
          repairedRow.createdAt,
        );

  await assertRetainedIncarnation();
  if (!retainedCreation || !retainedOperationId) return {};
  const completed = await ports.decisions.completeSourceRootRepair(
    retainedCreation.createdAt,
    retainedOperationId,
  );
  if (
    completed?.creation?.operationId !== retainedOperationId ||
    completed.creation.state !== 'complete'
  ) {
    throw new Error('Worktree creation changed while repairing its checkout.');
  }
  return {
    createdAt: completed.createdAt,
    completedBranchName: completed.branchName,
  };
}
