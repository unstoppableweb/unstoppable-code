import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { isSavedWorktreeReference } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import type {
  ExternalProjectChatDestinationPort,
  ExternalProjectRegistrationPorts,
} from '@canopy/core-runtime/node/workspace/create-orchestration';
import type { SidebarItem } from '@canopy/desktop-shared/types';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import {
  createWorkEntry,
  listWorkEntryIds,
  readWorkEntriesFileStrict,
  readWorkEntryRegistryRowState,
  removeWorkEntryRow,
} from '../lib/cowork-work-entries';
import { createExternalCoworkWorkspace } from '../lib/cowork-workspace-crud';
import { assertFolderIsImportable } from '../lib/workspace-service';
import { createWorkspace } from '../lib/workspace-creation';
import { rollbackWorkEntryWithCleanupHolds } from '../lib/worktree-data-cleanup';
import {
  archiveSingleRepoWorktree,
  createSingleRepoWorktree,
} from '../lib/worktree-service';
import { readSidebarItemsViaRuntime } from './workspace-reads';

export const externalProjectRegistrationPorts: ExternalProjectRegistrationPorts<SidebarItem> =
  {
    canonicalPath: (path) => realpath(path),
    resolvesTo: async (path, canonicalPath) => {
      try {
        return (await realpath(path)) === canonicalPath;
      } catch {
        return false;
      }
    },
    readItems: async () =>
      await readSidebarItemsViaRuntime('external-project-registration'),
    rootPath: (item) =>
      item.type === 'single-repo'
        ? item.repoPath
        : item.type === 'cowork'
          ? item.externalPath
          : item.sourceRepoPath,
    registerRepository: async (repoPath, name) =>
      (
        await createWorkspace({
          source: 'external_projects_import',
          variant: { kind: 'repository-without-manifest', repoPath, name },
        })
      ).workspace,
    admitFolder: (folderPath, items) =>
      assertFolderIsImportable(folderPath, items),
    publish: (folderPath, name) =>
      createExternalCoworkWorkspace(folderPath, name),
  };

class WorkEntryKeptByUserError extends Error {}

export const externalProjectChatDestinationPort: ExternalProjectChatDestinationPort<SidebarItem> =
  {
    createWorkEntry: async (workspaceId) => {
      const { entry } = await createWorkEntry(workspaceId, {
        id: randomUUID(),
      });
      return entry.id;
    },
    workEntryIds: (workspaceId) => listWorkEntryIds(workspaceId),
    removeWorkEntry: async (workspaceId, worktreeId) => {
      const { withBrowserTaskOwnerRemoval } =
        await import('../browser/browser-profile-lifecycle');
      let cleanupAttempted = false;
      try {
        await withBrowserTaskOwnerRemoval(
          workspaceId,
          worktreeId,
          () => Promise.resolve(),
          async ({ browserUsed }) => {
            const { entries } = await readWorkEntriesFileStrict(workspaceId);
            const row = entries.find(({ id }) => id === worktreeId);
            if (browserUsed || row?.hasUserChanges === true)
              throw new WorkEntryKeptByUserError();
            cleanupAttempted = true;
            await rollbackWorkEntryWithCleanupHolds(
              workspaceId,
              worktreeId,
              async (removeChats) => {
                let kept = false;
                await removeWorkEntryRow(workspaceId, worktreeId, {
                  onlyIfUncustomized: true,
                  ...(removeChats && { removeChats }),
                  onKept: () => {
                    kept = true;
                  },
                });
                if (kept) throw new WorkEntryKeptByUserError();
              },
              { removesRowWithChats: true },
            );
          },
        );
      } catch (error) {
        if (error instanceof WorkEntryKeptByUserError) return false;
        const state = await readWorkEntryRegistryRowState(
          workspaceId,
          worktreeId,
        ).catch(() => 'unknown');
        if (state !== 'absent') return false;
        if (!cleanupAttempted) {
          await rollbackWorkEntryWithCleanupHolds(workspaceId, worktreeId, () =>
            Promise.resolve(),
          ).catch(() => undefined);
        }
        return true;
      }
      return true;
    },
    createWorktree: async (workspaceId, existingWorktreeNames) =>
      (
        await createSingleRepoWorktree({
          workspaceId,
          existingWorktreeIds: existingWorktreeNames,
        })
      ).id,
    worktreeNames: (item) =>
      item.type === 'single-repo'
        ? item.worktrees.map((worktree) => worktreeNameOf(worktree))
        : [],
    savedWorktreeId: (destination, savedWorktreeId) => {
      if (destination.item.type !== 'single-repo') return null;
      const match = destination.item.worktrees.find((worktree) =>
        isSavedWorktreeReference(
          destination.id,
          worktree.uuid,
          savedWorktreeId,
        ),
      );
      return match?.uuid ?? null;
    },
    removeWorktree: async (workspaceId, worktreeId) => {
      await archiveSingleRepoWorktree({
        archiveTrigger: 'import',
        workspaceId,
        worktreeId,
        deleteBranch: true,
        retainAsArchivedContainer: false,
      });
    },
  };
