/**
 * The typed outcome a renderer resolved from a failed IPC removal, when
 * preload could attribute one (`resolveIpcOperationFailure`).
 */
export type AccountMcpRemovalFailure = {
  readonly status: string;
  readonly code?: string;
  readonly effects?: 'none' | 'unknown';
};

export type CancelledRemovalSteps = {
  /** The account's connections as the cloud reports them now. */
  readonly list: () => Promise<readonly { readonly id: string }[]>;
  /**
   * Signs the connection out: the cancelled sign-in's fallback cleanup.
   * Rejects when the row could not be signed out.
   */
  readonly disconnect: () => Promise<void>;
};

/**
 * Refusals that settle a removal before it reached the cloud: the row is
 * still there, so signing it out is the next step.
 *
 * `not_found` and `failed_precondition` are not here: the daemon control
 * plane answers an admitted call whose client lease expired (`not_found`) or
 * moved (`failed_precondition`) with those kinds whatever the call did, so
 * they leave the removal's outcome unknown.
 */
const DEFINITE_REFUSALS: ReadonlySet<string> = new Set([
  'invalid_argument',
  'capability_unavailable',
  'permission_denied',
  'unauthenticated',
]);

/**
 * What a cancelled sign-in does after removing its row failed (CAN-9911 S12).
 *
 * A removal whose outcome is unknown (the daemon answered `outcomeUnknown` or
 * `daemonUnavailable`, a deadline passed, or preload could not attribute the
 * failure) may have completed, so it refreshes first and signs the row out
 * only if the refresh still lists it. A refresh that fails mutates nothing.
 * `not_found` and `failed_precondition` refresh too, since a client lease that
 * ended mid-call answers them. Only a definite refusal signs the row out
 * without a refresh.
 *
 * Resolves `'unresolved'` when cleanup could not settle (the refresh or the
 * sign-out failed) and may be retried.
 */
export async function cleanUpAfterFailedCancelledRemoval(
  id: string,
  failure: AccountMcpRemovalFailure | undefined,
  steps: CancelledRemovalSteps,
): Promise<'settled' | 'unresolved'> {
  const definite =
    failure !== undefined &&
    failure.effects !== 'unknown' &&
    DEFINITE_REFUSALS.has(failure.status);
  if (!definite) {
    let rows: readonly { readonly id: string }[];
    try {
      rows = await steps.list();
    } catch {
      return 'unresolved';
    }
    if (!rows.some((row): boolean => row.id === id)) return 'settled';
  }
  try {
    await steps.disconnect();
  } catch {
    return 'unresolved';
  }
  return 'settled';
}

/**
 * A cancelled sign-in's removal that is still unresolved: which row, so a
 * later cleanup of the same flow resumes with a refresh instead of sending
 * the removal again.
 */
export type CancelledRemovalState = { uncertainRemovalId?: string };

export type CancelledRemovalFlowSteps = CancelledRemovalSteps & {
  /** Asks the cloud to delete the row. */
  readonly remove: () => Promise<void>;
  /** Reports a failed removal and resolves its typed outcome, if any. */
  readonly failure: (error: unknown) => AccountMcpRemovalFailure | undefined;
};

/**
 * Removes a cancelled sign-in's row once per flow (CAN-9911 S12). When an
 * earlier attempt left the removal's outcome unresolved (`state`), every later
 * attempt (a Retry, the sign-in poll's rollback) only refreshes and signs the
 * row out if it is still listed: the removal is never sent twice. A failed
 * sign-out leaves it unresolved too.
 */
export async function removeCancelledConnection(
  id: string,
  state: CancelledRemovalState,
  steps: CancelledRemovalFlowSteps,
): Promise<'settled' | 'unresolved'> {
  let failure: AccountMcpRemovalFailure | undefined;
  if (state.uncertainRemovalId !== id) {
    try {
      await steps.remove();
      return 'settled';
    } catch (error) {
      failure = steps.failure(error);
    }
  }
  // Marked before anything awaits, so a cleanup that starts meanwhile resumes.
  state.uncertainRemovalId = id;
  const result = await cleanUpAfterFailedCancelledRemoval(id, failure, steps);
  if (result === 'settled' && state.uncertainRemovalId === id)
    delete state.uncertainRemovalId;
  return result;
}
