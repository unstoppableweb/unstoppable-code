import {
  readGitDefaultBranchFreshnessAt,
  recordGitDefaultBranchAt,
  type GitDefaultBranchFreshnessEntry,
  type GitDefaultBranchFreshnessIdentity,
} from '@canopy/core-runtime/node/git';
import { getGitDefaultBranchFreshnessFilePath } from './paths';

export type {
  GitDefaultBranchFreshnessEntry,
  GitDefaultBranchFreshnessIdentity,
};

export function readGitDefaultBranchFreshness(
  identity: GitDefaultBranchFreshnessIdentity,
): Promise<GitDefaultBranchFreshnessEntry | null> {
  return readGitDefaultBranchFreshnessAt(
    getGitDefaultBranchFreshnessFilePath(),
    identity,
  );
}

export function recordGitDefaultBranch(args: {
  identity: GitDefaultBranchFreshnessIdentity;
  defaultBranch: string;
  resolvedAt: number;
}): Promise<void> {
  return recordGitDefaultBranchAt(getGitDefaultBranchFreshnessFilePath(), args);
}
