export type AccountMcpRemovalFailure = {
  readonly status: string;
  readonly code?: string;
  readonly effects?: 'none' | 'unknown';
};

export type CancelledRemovalSteps = {
  readonly list: () => Promise<readonly { readonly id: string }[]>;
  readonly disconnect: () => Promise<void>;
};

const DEFINITE_REFUSALS: ReadonlySet<string> = new Set([
  'invalid_argument',
  'capability_unavailable',
  'permission_denied',
  'unauthenticated',
]);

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

export type CancelledRemovalState = { uncertainRemovalId?: string };

export type CancelledRemovalFlowSteps = CancelledRemovalSteps & {
  readonly remove: () => Promise<void>;
  readonly failure: (error: unknown) => AccountMcpRemovalFailure | undefined;
};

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
  state.uncertainRemovalId = id;
  const result = await cleanUpAfterFailedCancelledRemoval(id, failure, steps);
  if (result === 'settled' && state.uncertainRemovalId === id)
    delete state.uncertainRemovalId;
  return result;
}
