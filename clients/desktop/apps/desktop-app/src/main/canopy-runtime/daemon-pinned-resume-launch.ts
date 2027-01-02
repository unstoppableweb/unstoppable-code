import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { pinnedResumeRefusalNamed } from '@canopy/protocol/canopy-core';

export type PinnedReplay = 'unclaimed' | 'launched' | 'never_ran' | 'unknown';

function refusalDetails(error: unknown): {
  readonly reason?: unknown;
  readonly claimState?: unknown;
} {
  if (
    !(error instanceof CanopyOperationError) ||
    error.payload.code !== 'core.chat.turn.launch.refused'
  )
    return {};
  const { details } = error.payload;
  return typeof details === 'object' && details !== null
    ? {
        reason: Reflect.get(details, 'reason'),
        claimState: Reflect.get(details, 'claimState'),
      }
    : {};
}

export function isPinnedLaunchRefusal(error: unknown): boolean {
  return refusalDetails(error).reason !== undefined;
}

export function pinnedRefusalOf(
  error: unknown,
): ReturnType<typeof pinnedResumeRefusalNamed> {
  return pinnedResumeRefusalNamed(refusalDetails(error).reason);
}

export async function settleResumeLaunchRefusal(
  error: unknown,
  replay: {
    readonly replayed: boolean;
    readonly claim: PinnedReplay | undefined;
    readonly withdraw: () => Promise<boolean>;
  },
): Promise<'launched' | 'never_ran' | 'unknown' | 'refused'> {
  const { reason, claimState } = refusalDetails(error);
  if (reason === undefined) return 'refused';
  const { replayed, claim, withdraw } = replay;
  if (claim === 'launched') return claim;
  if (replayed && (claim === 'never_ran' || claim === 'unknown')) return claim;
  if (replayed && reason === 'stopped_before_handoff')
    return claimState === 'stopped' ? 'never_ran' : 'refused';
  const withdrawn = await withdraw();
  return replayed && withdrawn && reason === 'not_admitted'
    ? 'never_ran'
    : 'refused';
}
