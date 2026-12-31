import { sanitizeBranchName } from '../worktree-branch-names';

interface BranchNameIssue {
  readonly identifier: string;
  readonly title: string;
}

export const ISSUE_BRANCH_SLUG_MAX_LENGTH = 60;

export function deriveIssueBranchName(
  issue: BranchNameIssue,
  prefix = '',
): string {
  const key = sanitizeBranchName(issue.identifier.replace(/\//g, '-'));
  const words = sanitizeBranchName(issue.title.replace(/[/.]/g, ' '));
  let slug = [key, words].filter((part) => part !== null).join('-');
  if (slug.length > ISSUE_BRANCH_SLUG_MAX_LENGTH) {
    const cut = slug.slice(0, ISSUE_BRANCH_SLUG_MAX_LENGTH + 1);
    const boundary = cut.lastIndexOf('-');
    slug =
      boundary > (key?.length ?? 0)
        ? cut.slice(0, boundary)
        : slug.slice(0, ISSUE_BRANCH_SLUG_MAX_LENGTH);
  }
  return `${prefix}${slug.length > 0 ? slug : 'issue'}`;
}

export function issueBranchName(
  issue: BranchNameIssue & { branchName?: string },
  prefix = '',
): string {
  const supplied = issue.branchName?.trim();
  return supplied ? supplied : deriveIssueBranchName(issue, prefix);
}
