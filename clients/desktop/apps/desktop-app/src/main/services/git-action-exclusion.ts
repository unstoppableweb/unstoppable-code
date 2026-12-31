import {
  beginGitActionCancellationScope,
  type GitActionCancellationScope,
} from '../ipc/git-action-cancellation';
import { assertNotSplitLocked } from './split-lock-service';

interface GitActionTarget {
  projectId: string;
  worktreeId: string;
  operationId?: string;
}

export function beginExclusiveGitAction(
  target: GitActionTarget,
): GitActionCancellationScope {
  assertNotSplitLocked(
    target.projectId,
    target.worktreeId,
    'running a Git action',
  );
  return beginGitActionCancellationScope(target);
}
