import {
  readLedgerFeedWorkNames as readLedgerFeedWorkNamesWith,
  type LedgerFeedScopeNames,
} from '@canopy/core-runtime/node/ledger/feed-work-names';
import type { LedgerContainer } from '@canopy/protocol/canopy-core';

export function readLedgerFeedWorkNames(
  container: LedgerContainer,
): Promise<LedgerFeedScopeNames> {
  return readLedgerFeedWorkNamesWith(container, {
    readWorkspaceName: (projectId) =>
      import('../lib/sidebar-items')
        .then(({ readWorkspaceIndexEntry }) =>
          readWorkspaceIndexEntry(projectId),
        )
        .then((workspace) => workspace?.name ?? null),
    readWorkspaceWorktrees: (projectId) =>
      import('../lib/workspace-persistence').then(
        ({ readWorkspaceWorktrees }) =>
          readWorkspaceWorktrees(projectId, {
            persistRemovalCleanup: false,
          }),
      ),
    readArchivedWorktree: (projectId, worktreeId) =>
      import('../lib/archived-containers').then(
        ({ readArchivedContainerManifestIncludingExpired }) =>
          readArchivedContainerManifestIncludingExpired(projectId, worktreeId),
      ),
    readWorkEntries: (projectId) =>
      import('../lib/cowork-work-entries-file').then(
        ({ readWorkEntriesFile }) => readWorkEntriesFile(projectId),
      ),
  });
}
