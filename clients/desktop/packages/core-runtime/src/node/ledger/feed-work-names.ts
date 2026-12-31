import type { LedgerContainer } from '@canopy/protocol/canopy-core';
import {
  DEFAULT_WORKTREE_DISPLAY_NAME,
  isDefaultWorktreeBranchName,
  worktreeNameFromId,
} from '@canopy/protocol/worktree-branch-names';
import { worktreeSavedReferencesOfRow } from '../w5/worktree-storage-keys';

const SAFE_REGISTRY_ID = /^[a-z0-9][a-z0-9-]*$/;

export interface LedgerFeedScopeNames {
  readonly projectName: string | null;
  readonly taskName: string | null;
}

export interface LedgerFeedWorktreeNameRow {
  readonly uuid: string;
  readonly storageKey?: string;
  readonly label?: unknown;
  readonly branchName?: unknown;
}

export interface LedgerFeedArchivedWorktreeManifest {
  readonly kind: string;
  readonly id: string;
  readonly projectId: string;
  readonly label?: string;
  readonly branchName?: string;
  readonly originalWorktree?: {
    readonly displayName?: string;
    readonly branchName?: string;
  };
}

export interface LedgerFeedWorkEntryNameRow {
  readonly id: string;
  readonly title?: string;
  readonly summary?: { readonly title?: string };
}

export interface LedgerFeedWorkNameReaders {
  readonly readWorkspaceName: (projectId: string) => Promise<string | null>;
  readonly readWorkspaceWorktrees: (
    projectId: string,
  ) => Promise<readonly LedgerFeedWorktreeNameRow[]>;
  readonly readArchivedWorktree: (
    projectId: string,
    worktreeId: string,
  ) => Promise<LedgerFeedArchivedWorktreeManifest | null>;
  readonly readWorkEntries: (projectId: string) => Promise<{
    readonly entries: readonly LedgerFeedWorkEntryNameRow[];
  } | null>;
}

function nonemptyName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

export async function readLedgerFeedWorkNames(
  container: LedgerContainer,
  readers: LedgerFeedWorkNameReaders,
): Promise<LedgerFeedScopeNames> {
  if (container.kind === 'global') return { projectName: null, taskName: null };
  const projectId =
    container.kind === 'advisor_entry'
      ? container.appWorkspaceId
      : container.workspaceId;
  if (!SAFE_REGISTRY_ID.test(projectId)) {
    return { projectName: null, taskName: null };
  }

  const [workspaceName, taskName] = await Promise.all([
    readers.readWorkspaceName(projectId).catch(() => null),
    (async (): Promise<string | null> => {
      if (container.kind === 'code_worktree') {
        if (!SAFE_REGISTRY_ID.test(container.worktreeId)) return null;
        const worktrees = await readers
          .readWorkspaceWorktrees(projectId)
          .catch(() => []);
        const worktree = worktrees.find((candidate) =>
          worktreeSavedReferencesOfRow(candidate).includes(
            container.worktreeId,
          ),
        );
        const liveTaskName =
          nonemptyName(worktree?.label) ?? nonemptyName(worktree?.branchName);
        if (worktree !== undefined) {
          return liveTaskName;
        }

        const archivedWorktree = await readers
          .readArchivedWorktree(projectId, container.worktreeId)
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
      const registry = await readers
        .readWorkEntries(projectId)
        .catch(() => null);
      const entry = registry?.entries.find(
        (candidate) => candidate.id === container.entryId,
      );
      return nonemptyName(entry?.title) ?? nonemptyName(entry?.summary?.title);
    })(),
  ]);

  return {
    projectName: nonemptyName(workspaceName),
    taskName,
  };
}
