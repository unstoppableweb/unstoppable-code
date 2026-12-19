import type {
  CoreWorktreeCreationReservationDecision,
  CoreWorktreeCreationSetupDecision,
  W5LifecycleTypes,
  WorktreeCreationReservationOutcome,
} from '../w5/lifecycle-ports';

/*
 * W6b (CAN-4947): the pure worktree creation record apply (CAN-3810), moved
 * from desktop-shared (CAN-10304) so the daemon applies the same records. A
 * refusal is returned for the port to throw inside its locked update, before
 * it writes. Generic over the host's row, which keeps the fields these read.
 */

/** The row fields the creation records read; a host row keeps its others. */
export interface CreatedWorktreeRow {
  readonly uuid: string;
  readonly createdAt: string;
  readonly displayName?: string;
  readonly branchName: string;
  readonly creation?: {
    readonly state: string;
    readonly phase: unknown;
    readonly checkouts: readonly { readonly checkoutPath: string }[];
  };
}

/** A reserved row's incarnation. */
export interface CreatedWorktreeIncarnation {
  readonly uuid: string;
  readonly createdAt: string;
}

export type WorktreeCreationRecordRefusal =
  | { reason: 'branch-reserved'; branchName: string }
  | { reason: 'checkout-reserved' };

type SetupDecision = CoreWorktreeCreationSetupDecision<W5LifecycleTypes>;

export function applyWorktreeCreationReservationTo<
  R extends CreatedWorktreeRow,
>(
  rows: R[],
  decision: Omit<
    CoreWorktreeCreationReservationDecision<W5LifecycleTypes>,
    'worktree'
  > & { readonly worktree: R },
):
  | { worktrees: R[]; status: WorktreeCreationReservationOutcome['status'] }
  | { refusal: WorktreeCreationRecordRefusal } {
  const { worktree } = decision;
  if (
    rows.some(
      (entry) =>
        entry.uuid === worktree.uuid ||
        entry.displayName === worktree.displayName,
    )
  )
    return { worktrees: rows, status: 'collision' };
  if (rows.some((entry) => entry.branchName === worktree.branchName))
    return {
      refusal: { reason: 'branch-reserved', branchName: worktree.branchName },
    };
  const paths = new Set(
    worktree.creation?.checkouts.map((checkout) => checkout.checkoutPath),
  );
  if (
    rows.some((entry) =>
      entry.creation?.checkouts.some((checkout) =>
        paths.has(checkout.checkoutPath),
      ),
    )
  )
    return { refusal: { reason: 'checkout-reserved' } };
  // New worktrees lead the manual order, so the one just created sits at the
  // top of its project without recency reordering the rest.
  return { worktrees: [worktree, ...rows], status: 'reserved' };
}

export function applyWorktreeCreationSetupTo<R extends CreatedWorktreeRow>(
  row: R,
  decision: SetupDecision,
): R {
  switch (decision.kind) {
    case 'worktree.create.phase':
      return {
        ...row,
        ...(row.creation
          ? {
              creation: {
                ...row.creation,
                state: decision.recoveryRequired
                  ? 'recovery-required'
                  : row.creation.state,
                phase: decision.phase ?? row.creation.phase,
              },
            }
          : {}),
        ...(decision.healthIssue ? { healthIssue: decision.healthIssue } : {}),
      };
    case 'worktree.create.branch':
      return { ...row, branchName: decision.branchName };
    case 'worktree.create.promote':
      return {
        ...row,
        branchName: decision.branchName,
        ...(decision.workspaceKind === 'single-repo'
          ? { trackedBaseBranch: decision.trackedBaseBranch }
          : { trackedRepoBaseBranches: decision.trackedRepoBaseBranches }),
        setupPhase: 'git-ready',
        ...(row.creation
          ? {
              creation: {
                ...row.creation,
                state: 'complete',
                phase: 'git-ready',
              },
            }
          : {}),
      };
  }
}

/**
 * Applies a setup record to the reserved incarnation only, keeping every other
 * row. A changed branch another row holds is refused.
 */
export function applyReservedWorktreeRecordTo<R extends CreatedWorktreeRow>(
  rows: R[],
  reserved: CreatedWorktreeIncarnation,
  decision: SetupDecision,
):
  | { worktrees: R[]; updated: boolean }
  | { refusal: WorktreeCreationRecordRefusal } {
  let updated = false;
  // Always a new list: the record writes even when its incarnation is gone.
  const worktrees: R[] = [];
  for (const row of rows) {
    if (row.uuid !== reserved.uuid || row.createdAt !== reserved.createdAt) {
      worktrees.push(row);
      continue;
    }
    const next = applyWorktreeCreationSetupTo(row, decision);
    if (
      next.branchName !== row.branchName &&
      rows.some(
        (entry) =>
          entry.uuid !== row.uuid && entry.branchName === next.branchName,
      )
    )
      return {
        refusal: { reason: 'branch-reserved', branchName: next.branchName },
      };
    updated = true;
    worktrees.push(next);
  }
  return { worktrees, updated };
}

/**
 * A setup record as one list write, to the reserved incarnation only: no
 * write (`rows: null`) when the list has none. A row restored under the same
 * id is another incarnation, left as a missing row is.
 */
export function applySetupToReservedRow<R extends CreatedWorktreeRow>(
  rows: R[],
  reserved: CreatedWorktreeIncarnation,
  decision: SetupDecision,
): { rows: R[] | null; result: boolean } {
  let found = false;
  const next = rows.map((row) => {
    if (row.uuid !== reserved.uuid || row.createdAt !== reserved.createdAt)
      return row;
    found = true;
    return applyWorktreeCreationSetupTo(row, decision);
  });
  return { rows: found ? next : null, result: found };
}

export function removesReservedWorktree(
  row: CreatedWorktreeIncarnation,
  reserved: CreatedWorktreeIncarnation,
): boolean {
  return row.uuid === reserved.uuid && row.createdAt === reserved.createdAt;
}
