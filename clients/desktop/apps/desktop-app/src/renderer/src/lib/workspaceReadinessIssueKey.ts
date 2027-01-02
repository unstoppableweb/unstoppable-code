import type { WorkspaceReadinessIssue } from '@canopy/desktop-shared/types';

export function workspaceReadinessIssueKey(
  issue: WorkspaceReadinessIssue,
): string {
  if (issue.code === 'recovery-required' && issue.recovery) {
    return JSON.stringify([
      issue.code,
      issue.recovery.repositoryPath,
      issue.recovery.checkoutPath,
    ]);
  }
  return `${issue.repoId ?? issue.repoName}:${issue.code}`;
}
