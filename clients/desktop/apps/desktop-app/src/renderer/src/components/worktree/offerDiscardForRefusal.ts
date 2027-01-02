import {
  offerWorktreeDiscard,
  offerLifecycleJournalQuarantine,
} from '@canopy/app-state';
import {
  WorktreeArchiveRefusalError,
  WorktreeRemovalRefusedError,
} from '@/lib/worktreeRemovalAdmission';
import { showRefusalNotice } from './DesktopWorktreeDiscardHost';

export function offerDiscardForRefusal(
  error: unknown,
  target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly worktreeName: string;
    readonly retry: () => void;
  },
): boolean {
  if (
    !(error instanceof WorktreeRemovalRefusedError) &&
    !(error instanceof WorktreeArchiveRefusalError)
  )
    return false;
  if (
    error instanceof WorktreeArchiveRefusalError &&
    error.recovery?.destination.kind === 'journal-review'
  ) {
    offerLifecycleJournalQuarantine(
      undefined,
      error.recovery.destination.reason,
    );
    return true;
  }
  const isPlain =
    error instanceof WorktreeArchiveRefusalError &&
    !error.recovery &&
    error.discard.status !== 'discardable';
  (isPlain ? showRefusalNotice : offerWorktreeDiscard)({
    workspaceId: target.projectId,
    worktreeId: target.worktreeId,
    worktreeName: target.worktreeName,
    message: error.message,
    ...(error instanceof WorktreeArchiveRefusalError
      ? {
          description: error.discard,
          ...(error.recovery ? { recovery: error.recovery } : {}),
          ...(error.removal ? { removal: error.removal } : {}),
        }
      : {}),
    retry: target.retry,
  });
  return true;
}
