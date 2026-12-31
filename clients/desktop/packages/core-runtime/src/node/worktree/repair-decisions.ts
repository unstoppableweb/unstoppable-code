import {
  readRecordedCheckouts,
  withRecordedCheckoutRepository,
  type RecordedCheckout,
} from '../workspace/member-checkouts';

export interface RepairableWorktreeCreation {
  readonly operationId?: string;
  readonly state?: string;
  readonly phase?: string;
  readonly checkouts?: unknown;
}

function isRecordedCheckoutList(value: unknown): value is RecordedCheckout[] {
  return readRecordedCheckouts({ checkouts: value }) !== undefined;
}

export interface RepairableWorktreeRow {
  readonly setupPhase?: string;
  readonly creation?: RepairableWorktreeCreation;
}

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
