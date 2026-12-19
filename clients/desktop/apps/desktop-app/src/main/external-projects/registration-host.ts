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
import { readExternalProjectImportLedger } from './ledger';
import { readSidebarItemsViaRuntime } from './workspace-reads';

/*
 * The desktop ports of core's external project registration (CAN-4096 D):
 * the sidebar and ledger reads, the single-repo register through the
 * workspace-creation adapter, and the external Cowork create, which `publish`
 * wraps (W6a2 has no P0 decision type).
 */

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
    // A refused workspace read fails the registration rather than risk
    // registering a folder that already has a workspace.
    readItems: async () =>
      await readSidebarItemsViaRuntime('external-project-registration'),
    rootPath: (item) =>
      item.type === 'single-repo'
        ? item.repoPath
        : item.type === 'cowork'
          ? item.externalPath
          : item.sourceRepoPath,
    recordedWorkspaceId: async (candidateId) =>
      (await readExternalProjectImportLedger()).imports[candidateId]
        ?.workspaceId,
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

/** The user changed the Work Entry while it was being rolled back. */
class WorkEntryKeptByUserError extends Error {}

/*
 * The Work Entry removal stays whole here rather than calling the item store's
 * `purge` (CAN-4098): `cleanupPersistedWorktreeData` already purges the
 * worktree's data through it, beside the chat, browser, code graph and other
 * sidecar tasks a purge alone would skip.
 */
export const externalProjectChatDestinationPort: ExternalProjectChatDestinationPort<SidebarItem> =
  {
    createWorkEntry: async (workspaceId) => {
      // No title: the entry is named from the chats it holds, the same way
      // every other Work Entry is, and a user rename still overrides that.
      // The explicit id makes it a fresh entry rather than adopting an empty
      // one the user already has open.
      const { entry } = await createWorkEntry(workspaceId, {
        id: randomUUID(),
      });
      return entry.id;
    },
    workEntryIds: (workspaceId) => listWorkEntryIds(workspaceId),
    removeWorkEntry: async (workspaceId, worktreeId) => {
      // Defer the browser lifecycle graph to this rollback-only path so normal
      // external-project imports do not eagerly load the browser service stack.
      const { withBrowserTaskOwnerRemoval } =
        await import('../browser/browser-profile-lifecycle');
      let cleanupAttempted = false;
      try {
        await withBrowserTaskOwnerRemoval(
          workspaceId,
          worktreeId,
          // The row is gone; its data follows under the cleanup holds.
          () => {
            cleanupAttempted = true;
            return rollbackWorkEntryWithCleanupHolds(
              workspaceId,
              worktreeId,
              () => Promise.resolve(),
            );
          },
          // The decision, once the browser retirement is recorded (it needs
          // the row to name its owner) and before any view, download or data
          // of the entry is touched: in the registry's write queue, a user
          // change (rename, pin, done, layout, browser use) that landed first
          // keeps the row and everything of it; one that comes after finds no
          // row.
          async ({ browserUsed }) => {
            // A browser opened in the entry may have downloaded or saved
            // files that cleanup would delete, so the entry stays. The
            // retirement recorded first refuses new browser work for it, so
            // nothing can start after this check.
            if (browserUsed) throw new WorkEntryKeptByUserError();
            let kept = false;
            await removeWorkEntryRow(workspaceId, worktreeId, {
              onlyIfUncustomized: true,
              onKept: () => {
                kept = true;
              },
            });
            if (kept) throw new WorkEntryKeptByUserError();
          },
        );
      } catch (error) {
        if (error instanceof WorkEntryKeptByUserError) return false;
        // Gone only when a strict registry read proves the row absent; an
        // unreadable registry keeps the destination.
        const state = await readWorkEntryRegistryRowState(
          workspaceId,
          worktreeId,
        ).catch(() => 'unknown');
        if (state !== 'absent') return false;
        // If removal committed before throwing before `removeOwner` could run,
        // still run or durably queue sidecar cleanup.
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
        // This import created the branch and nothing landed on it.
        deleteBranch: true,
        retainAsArchivedContainer: false,
      });
    },
  };
