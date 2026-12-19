import {
  readRecordedCheckouts,
  withRecordedCheckoutRepository,
  type RecordedCheckout,
} from '../workspace/member-checkouts';

/*
 * Worktree repair's two row decisions (CAN-10303), pure, so the desktop's
 * record port and the daemon's W5 host apply the same rule. Each takes the
 * stored row of the incarnation the decision names and answers the row it
 * leaves: the row itself when nothing changes.
 */

/** The creation record of a row, as repair's decisions read it. */
export interface RepairableWorktreeCreation {
  readonly operationId?: string;
  readonly state?: string;
  readonly phase?: string;
  /** Read only when it is a well-formed record. */
  readonly checkouts?: unknown;
}

/** Whether `value` is a well-formed `creation.checkouts` record. */
function isRecordedCheckoutList(value: unknown): value is RecordedCheckout[] {
  return readRecordedCheckouts({ checkouts: value }) !== undefined;
}

/** The row fields repair's decisions read. */
export interface RepairableWorktreeRow {
  readonly setupPhase?: string;
  readonly creation?: RepairableWorktreeCreation;
}

/**
 * `recovery.complete-source-root-repair`: completes the creation retained at
 * its source-root repair. A newer reservation at this id (another operation)
 * answers `null`, so this repair never completes it.
 */
export function completeSourceRootRepair<Row extends RepairableWorktreeRow>(
  current: Row,
  operationId: string,
): Row | null {
  if (current.creation?.operationId !== operationId) return null;
  if (
    current.creation.state !== 'recovery-required' ||
    current.creation.phase !== 'source-root-repair' ||
    current.setupPhase !== 'git-pending'
  )
    return current;
  return {
    ...current,
    setupPhase: 'git-ready',
    creation: {
      ...current.creation,
      state: 'complete',
      phase: 'git-ready',
    },
  };
}

/**
 * `recovery.record-checkout-repository`: the recorded checkout at
 * `checkoutPath` names `repositoryPath`. A row with no usable record is left
 * as it is.
 */
export function recordCheckoutRepository<Row extends RepairableWorktreeRow>(
  current: Row,
  checkoutPath: string,
  repositoryPath: string,
): Row {
  const recorded = current.creation?.checkouts;
  if (!current.creation || !isRecordedCheckoutList(recorded)) return current;
  const checkouts = withRecordedCheckoutRepository(
    recorded,
    checkoutPath,
    repositoryPath,
  );
  return checkouts === recorded
    ? current
    : { ...current, creation: { ...current.creation, checkouts } };
}
