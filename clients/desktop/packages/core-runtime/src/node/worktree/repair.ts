import {
  reusesExistingBranch,
  WorktreeOriginUncheckedError,
  type WorktreeCreateBranchFacts,
  type WorktreeCreateCheckoutDirs,
  type WorktreeCreateGitPort,
  type WorktreeCreateRootFiles,
  type WorktreeCreateTarget,
} from './create-orchestration';

export interface WorktreeRepairRequest {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly branchName: string;
  readonly existingBranch?: string;
  readonly restoreClaudeMd: boolean;
  readonly trackedRepoBaseBranches?: Readonly<Record<string, string>>;
}

export interface WorktreeRepairRow {
  readonly createdAt: string;
  readonly setupPhase?: string;
  readonly creation?: {
    readonly state?: string;
    readonly phase?: string;
    readonly operationId?: string;
  };
}

export interface WorktreeRepairCompletedRow {
  readonly createdAt: string;
  readonly branchName: string;
  readonly creation?: {
    readonly state?: string;
    readonly operationId?: string;
  };
}

export interface WorktreeRepairCheckout {
  readonly target: WorktreeCreateTarget;
  readonly repoId: string;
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
  readRow(): Promise<Row | undefined>;
  ensureDataDir(): Promise<void>;
  rootFiles: Pick<WorktreeCreateRootFiles<Issue>, 'repair'>;
  checkouts(row: Row | undefined): Promise<readonly WorktreeRepairCheckout[]>;
  folders: {
    exists(target: WorktreeCreateTarget): Promise<boolean>;
    isRegistered(
      target: WorktreeCreateTarget,
      checkout: WorktreeRepairCheckout,
    ): Promise<boolean>;
  };
  dirs: Pick<WorktreeCreateCheckoutDirs, 'prepareParent'>;
  branchFacts: Pick<WorktreeCreateBranchFacts, 'existsAfterFetch'>;
  git: WorktreeCreateGitPort;
  decisions: {
    recordCheckoutRepository(
      checkout: WorktreeRepairCheckout,
      createdAt: string,
    ): Promise<void>;
    completeSourceRootRepair(
      createdAt: string,
      operationId: string,
    ): Promise<WorktreeRepairCompletedRow | null>;
  };
}

export interface WorktreeRepairOutcome {
  readonly createdAt?: string;
  readonly completedBranchName?: string;
}

export function worktreeRepairRootTarget(
  request: Pick<WorktreeRepairRequest, 'workspaceId' | 'worktreeId'>,
): WorktreeCreateTarget {
  return { workspaceId: request.workspaceId, worktreeId: request.worktreeId };
}

export function isRetainedWorktreeCreation(row: WorktreeRepairRow): boolean {
  return (
    row.creation?.state === 'recovery-required' &&
    row.creation.phase === 'source-root-repair' &&
    row.setupPhase === 'git-pending'
  );
}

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
    const message = failed
      .map((result) =>
        result.reason instanceof Error
          ? result.reason.message
          : String(result.reason),
      )
      .join('\n');
    throw failed.every(
      (result) => result.reason instanceof WorktreeOriginUncheckedError,
    )
      ? new WorktreeOriginUncheckedError(message)
      : new Error(message);
  }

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
