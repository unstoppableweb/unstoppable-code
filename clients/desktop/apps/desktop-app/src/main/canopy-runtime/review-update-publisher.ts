import {
  IPC_CHANNELS,
  type CodeReviewFile,
  type CodeReviewUpdatedEvent,
} from '@canopy/desktop-shared/types';
import type { ReviewScope } from '@canopy/protocol/canopy-core';
import {
  computeReviewFingerprint,
  listReviewRepos,
} from '../lib/code-review-diff';
import { skippedCommentThreadsField } from '../lib/code-review-persistence';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { sendToAllWindows } from '../lib/window-send';

export interface DispatchedReviewChange {
  scope: ReviewScope;
  review: CodeReviewFile;
}

export async function publishDispatchedReviewChange({
  scope,
  review,
}: DispatchedReviewChange): Promise<void> {
  try {
    const fingerprint = await computeReviewFingerprint(
      await listReviewRepos(scope.projectId, scope.worktreeId),
    );
    const event: CodeReviewUpdatedEvent = {
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      fingerprint,
      review,
      ...skippedCommentThreadsField(scope.projectId, scope.worktreeId),
    };
    sendToAllWindows(IPC_CHANNELS.codeReviewUpdated, event);
  } catch (error) {
    logMainProcessWarn('[code-review] update was not published', error);
  }
}
