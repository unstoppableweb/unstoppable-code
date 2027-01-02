import { create } from 'zustand';
import { lifecycleJournalRefusalKind } from '@canopy/protocol/remote-control/shell/lifecycle-journal-refusal';
import { WorktreeRecoveryDescriptionSchema } from '@canopy/protocol/remote-control/shell/worktree-discard-schemas';

const lifecycleJournalQuarantineRequests = create<{ readonly token: number }>()(
  () => ({
    token: 0,
  }),
);

export function useLifecycleJournalQuarantineRequest(): number {
  return lifecycleJournalQuarantineRequests((state) => state.token);
}

export function offerLifecycleJournalQuarantine(
  error: unknown,
  structuredReason?: 'unreadable-entry' | 'directory-unreadable',
): boolean {
  const recovery = WorktreeRecoveryDescriptionSchema.safeParse(
    typeof error === 'object' && error !== null && 'recovery' in error
      ? error.recovery
      : undefined,
  );
  const typedJournalReview =
    recovery.success && recovery.data.destination.kind === 'journal-review';
  if (
    !structuredReason &&
    !typedJournalReview &&
    lifecycleJournalRefusalKind(error) === null
  )
    return false;
  lifecycleJournalQuarantineRequests.setState((state) => ({
    token: state.token + 1,
  }));
  return true;
}
