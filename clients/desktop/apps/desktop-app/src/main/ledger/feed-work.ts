import { isSavedReferenceOfWorktreeRow } from '@canopy/desktop-shared/lib/worktree-saved-references';
import {
  DEFAULT_WORKTREE_DISPLAY_NAME,
  isDefaultWorktreeBranchName,
  worktreeNameFromId,
} from '@canopy/protocol/worktree-branch-names';
import type { LedgerContainer } from '@canopy/protocol/canopy-core';

const SAFE_REGISTRY_ID = /^[a-z0-9][a-z0-9-]*$/;

/*
 * The Feed's project and task names for a container, from main's workspace
 * index, worktree registry, archive manifests and Work Entry registry (CAN-9905
 * LG-4): core-daemon asks for them as the `workNames` host request, until L6
 * moves those stores. Display names only, never entry text.
 */

export interface LedgerFeedScopeNames {
  readonly projectName: string | null;
  readonly taskName: string | null;
}

function nonemptyName(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? null : trimmed;
}

export async function readLedgerFeedWorkNames(
  container: LedgerContainer,
): Promise<LedgerFeedScopeNames> {
  // A global (workflow) Ledger has no project or task.
  if (container.kind === 'global') return { projectName: null, taskName: null };
  const projectId =
    container.kind === 'advisor_entry'
      ? container.appWorkspaceId
      : container.workspaceId;
  if (!SAFE_REGISTRY_ID.test(projectId)) {
    return { projectName: null, taskName: null };
  }

  const [workspace, taskName] = await Promise.all([
    import('../lib/sidebar-items')
      .then(({ readWorkspaceIndexEntry }) => readWorkspaceIndexEntry(projectId))
      .catch(() => null),
    (async (): Promise<string | null> => {
      if (container.kind === 'code_worktree') {
        if (!SAFE_REGISTRY_ID.test(container.worktreeId)) return null;
        const worktrees = await import('../lib/workspace-persistence')
          .then(({ readWorkspaceWorktrees }) =>
            readWorkspaceWorktrees(projectId, {
              persistRemovalCleanup: false,
            }),
          )
          .catch(() => []);
        const worktree = worktrees.find((candidate) =>
          isSavedReferenceOfWorktreeRow(candidate, container.worktreeId),
        );
        const liveTaskName =
          nonemptyName(worktree?.label) ?? nonemptyName(worktree?.branchName);
        if (worktree !== undefined) {
          return liveTaskName;
        }

        const archivedWorktree = await import('../lib/archived-containers')
          .then(({ readArchivedContainerManifestIncludingExpired }) =>
            readArchivedContainerManifestIncludingExpired(
              projectId,
              container.worktreeId,
            ),
          )
          .catch(() => null);
        if (
          archivedWorktree === null ||
          archivedWorktree.id !== container.worktreeId ||
          archivedWorktree.projectId !== projectId ||
          archivedWorktree.kind !== 'worktree'
        ) {
          return null;
        }

        const originalWorktree = archivedWorktree.originalWorktree;
        const originalDisplayName = nonemptyName(originalWorktree?.displayName);
        const worktreeName =
          originalDisplayName ?? worktreeNameFromId(container.worktreeId);
        const branchName =
          nonemptyName(archivedWorktree.branchName) ??
          nonemptyName(originalWorktree?.branchName);
        const branchDisplayName =
          branchName === null
            ? null
            : isDefaultWorktreeBranchName(branchName, worktreeName)
              ? DEFAULT_WORKTREE_DISPLAY_NAME
              : branchName;
        return (
          nonemptyName(archivedWorktree.label) ??
          branchDisplayName ??
          originalDisplayName ??
          worktreeNameFromId(container.worktreeId)
        );
      }

      if (!SAFE_REGISTRY_ID.test(container.entryId)) return null;
      const registry = await import('../lib/cowork-work-entries-file')
        .then(({ readWorkEntriesFile }) => readWorkEntriesFile(projectId))
        .catch(() => null);
      const entry = registry?.entries.find(
        (candidate) => candidate.id === container.entryId,
      );
      return nonemptyName(entry?.title) ?? nonemptyName(entry?.summary?.title);
    })(),
  ]);

  return {
    projectName: nonemptyName(workspace?.name),
    taskName,
  };
}
