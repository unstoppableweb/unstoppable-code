import type { JSX } from 'react';
import { LoadingSpinner } from '../shared/loading';
import { GitActionProgressTooltip } from '../github/GitActionProgressTooltip';

interface WorktreePrProgressIndicatorProps {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly testId: string;
}

export function WorktreePrCreatingIndicator({
  projectId,
  worktreeId,
  testId,
}: WorktreePrProgressIndicatorProps): JSX.Element {
  return (
    <GitActionProgressTooltip
      projectId={projectId}
      worktreeId={worktreeId}
      action={{ type: 'create-pr' }}
      dataTestId={`${testId}-tooltip`}
    >
      <span
        role="img"
        aria-label="Creating pull request"
        tabIndex={0}
        className="focus-ring inline-flex h-3 w-3 shrink-0 items-center justify-center fg-secondary outline-none"
        data-testid={testId}
      >
        <LoadingSpinner />
      </span>
    </GitActionProgressTooltip>
  );
}

export function WorktreePrMergingIndicator({
  projectId,
  worktreeId,
  testId,
}: WorktreePrProgressIndicatorProps): JSX.Element {
  return (
    <GitActionProgressTooltip
      projectId={projectId}
      worktreeId={worktreeId}
      action={{ type: 'merge-pr' }}
      dataTestId={`${testId}-tooltip`}
    >
      <span
        role="img"
        aria-label="Merging pull request"
        tabIndex={0}
        className="focus-ring inline-flex shrink-0 items-center fg-purple outline-none"
        data-testid={testId}
      >
        <LoadingSpinner />
      </span>
    </GitActionProgressTooltip>
  );
}
