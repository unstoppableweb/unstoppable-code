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

/**
 * The data root's freshness store. CAN-9912: the daemon also records into it
 * (routed branch lists), so main reads it from disk each time.
 */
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
