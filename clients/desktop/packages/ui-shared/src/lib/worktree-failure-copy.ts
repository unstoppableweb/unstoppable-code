export type WorktreeFailureReason = 'storage-unavailable' | 'source-no-commits';

export const SOURCE_NO_COMMITS_HINT = 'No commits on this branch yet';

const PREPARE_FAILED = "Couldn't prepare the worktree.";

export function formatWorktreePrepareFailure({
  reason,
  sourceName,
  hasDetails,
}: {
  reason?: WorktreeFailureReason;
  sourceName?: string;
  hasDetails: boolean;
}): string {
  if (reason === 'source-no-commits') {
    const name = sourceName?.trim();
    const where = name ? `in ${name}` : 'in this project';
    return `${PREPARE_FAILED} The current branch ${where} has no commits yet. Create a first commit on this branch, then send again.`;
  }
  return hasDetails
    ? `${PREPARE_FAILED} Check the Git output in Copy details, then try again.`
    : `${PREPARE_FAILED} Try again.`;
}
