import { worktreeIdForSavedReference } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { join } from 'node:path';
import {
  beginDirectoryDeletion,
  directoryRemovalOutcome,
  drainDirectoryEffects,
} from './directory-effect-admission';
import { rm } from 'node:fs/promises';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  parseCodeReviewScopeKey,
} from '@canopy/desktop-shared/types';
import {
  acquireWorktreePanelLayoutCleanupHold,
  removeWorktreeDataDirectoryPreservingPanelLayout,
} from './worktree-item-store';
import { terminalPersistenceStore } from '../terminal/persistence';
import { getChatScopeDeletion } from '../canopy-runtime/daemon-chat-scope-queue-deletion';
import { getChatSearchService } from '../chat-search/service';
import { cleanupWorktreeChatPluginDirs } from '../plugins/plugin-cleanup';
import { logMainProcessWarn } from './main-process-logging';
import {
  detachCodeReviewTarget,
  isAmbiguousHistoricalCodeReviewKey,
  listCodeReviewTargets,
  markCodeReviewTargetRetiring,
  removeCodeReviewTarget,
  type CodeReviewTargetEntry,
  type CodeReviewTargetRef,
} from './code-review-registry';
import {
  assertCodeReviewStorageWriter,
  ensureCodeReviewNamespaceQualification,
  noteCodeReviewNamespaceEffect,
  withCodeReviewTargetLifecycle,
} from './code-review-storage-admission';
import {
  cleanupLiveWorktreeState,
  purgeLiveWorktreeObservabilityData,
} from './worktree-live-cleanup';
import {
  getCodeReviewRegistryFilePath,
  getWorktreeAttachmentsDir,
  getWorktreeDataRootDir,
  withCodeReviewStorageIdentity,
} from './paths';
import { hasChatStorage, listStoredChatScopes } from './plan-explore-cleanup';
import { removeTreeWithoutAsar } from './remove-tree-without-asar';

export async function retireCodeReviewTarget(
  registryPath: string,
  scopeKey: string,
  owner: CodeReviewTargetEntry,
  onChatRemoved?: () => void,
): Promise<void> {
  const path = join(
    getWorktreeDataRootDir(CODE_REVIEW_CHAT_PROJECT_ID),
    scopeKey,
  );
  const directory = beginDirectoryDeletion(path);
  let committed = false;
  try {
    await retireCodeReviewTargetWithDirectory(
      registryPath,
      scopeKey,
      owner,
      () => {
        committed = true;
        onChatRemoved?.();
      },
    );
  } finally {
    directory.settle(
      committed ? await directoryRemovalOutcome(path) : 'abandoned',
    );
  }
}

async function retireCodeReviewTargetWithDirectory(
  registryPath: string,
  scopeKey: string,
  owner: CodeReviewTargetEntry,
  onCommitted: () => void,
): Promise<void> {
  const scope = {
    projectId: CODE_REVIEW_CHAT_PROJECT_ID,
    worktreeId: scopeKey,
  };
  const attachments = getWorktreeAttachmentsDir(scope.projectId, scopeKey);
  const worktreeDataRootDir = getWorktreeDataRootDir(scope.projectId);
  const assertIdentity = (): void => {
    if (
      getCodeReviewRegistryFilePath() !== registryPath ||
      getWorktreeAttachmentsDir(scope.projectId, scopeKey) !== attachments ||
      getWorktreeDataRootDir(scope.projectId) !== worktreeDataRootDir
    )
      throw new Error('Code review storage routing changed during retirement.');
    for (const namespace of [
      'code_review_chats_dir',
      'code_review_state',
    ] as const)
      assertCodeReviewStorageWriter(namespace, 'main/lib/code-review-cleanup');
  };
  assertIdentity();
  const chats = getChatScopeDeletion();
  noteCodeReviewNamespaceEffect('cleanup');
  await chats.runWithScopeDeletionLifecycle(scope, async () => {
    assertIdentity();
    await markCodeReviewTargetRetiring(registryPath, scopeKey, owner);
    assertIdentity();
    await cleanupLiveWorktreeState(scope.projectId, scopeKey);
    assertIdentity();
    const deletion = <T>(operation: () => Promise<T>): Promise<T> =>
      chats.routesToDaemon?.(scope) === true
        ? operation()
        : chats.runWithScopeDeletion(scope, operation);
    await deletion(async () => {
      await chats.deleteScope(scope);
      onCommitted();
      assertIdentity();
      try {
        await getChatSearchService().deleteWorktreeDocs(
          scope.projectId,
          scopeKey,
        );
      } catch (error) {
        // eslint-disable-next-line no-console
        console.error(
          `[code-review-cleanup] Failed to remove derived chat search rows for legacy review chat ${scopeKey}`,
          error,
        );
      }
      assertIdentity();
      await purgeLiveWorktreeObservabilityData(scope.projectId, scopeKey);
      assertIdentity();
      cleanupWorktreeChatPluginDirs(scope.projectId, scopeKey);
      // eslint-disable-next-line admitted-writers/no-unadmitted-write -- Removes only the captured attachment directory, never registry.json; remove when cleanup no longer resolves the registry identity.
      await rm(attachments, { recursive: true, force: true });
      assertIdentity();
      await terminalPersistenceStore.retireTerminalRecord({
        projectId: scope.projectId,
        worktreeId: scopeKey,
      });
      await drainDirectoryEffects(join(worktreeDataRootDir, scopeKey));
      const layoutHold = await acquireWorktreePanelLayoutCleanupHold(
        scope.projectId,
        scopeKey,
        scopeKey,
      );
      try {
        await removeWorktreeDataDirectoryPreservingPanelLayout(
          scope.projectId,
          scopeKey,
          {
            worktreeDataRootDir,
            worktreeDataTargetPath: join(worktreeDataRootDir, scopeKey),
            removeTree: removeTreeWithoutAsar,
          },
        );
        assertIdentity();
        await removeCodeReviewTarget(scopeKey, owner, registryPath);
        await layoutHold.queueDeferredPurge();
      } finally {
        layoutHold.release();
      }
    });
  });
}

async function keepCodeReviewTarget(
  registryPath: string,
  scopeKey: string,
  owner: CodeReviewTargetEntry,
): Promise<void> {
  const scope = {
    projectId: CODE_REVIEW_CHAT_PROJECT_ID,
    worktreeId: scopeKey,
  };
  noteCodeReviewNamespaceEffect('cleanup');
  await getChatScopeDeletion().runWithScopeDeletionLifecycle(
    scope,
    async () => {
      await detachCodeReviewTarget(registryPath, scopeKey, owner);
      await cleanupLiveWorktreeState(scope.projectId, scopeKey);
    },
  );
}

function isReviewOf(
  owner: CodeReviewTargetRef,
  projectId: string,
  worktreeId: string,
): boolean {
  return (
    owner.projectId === projectId &&
    (owner.worktreeId === worktreeId ||
      worktreeIdForSavedReference(owner.projectId, owner.worktreeId) ===
        worktreeId)
  );
}

function outlivesItsWorktree(
  scopeKey: string,
  owner: CodeReviewTargetEntry,
): boolean {
  return (
    owner.state !== 'retiring' &&
    (owner.detached === true ||
      isAmbiguousHistoricalCodeReviewKey(scopeKey, owner))
  );
}

export function mayHaveReviewChat(
  projectId: string,
  worktreeId?: string,
): Promise<boolean> {
  return withCodeReviewStorageIdentity(async () => {
    const mayOwn = (owner: CodeReviewTargetRef): boolean =>
      worktreeId === undefined
        ? owner.projectId === projectId
        : isReviewOf(owner, projectId, worktreeId);
    const targets = await listCodeReviewTargets(
      getCodeReviewRegistryFilePath(),
    ).catch(() => undefined);
    if (targets === undefined) {
      const stored = await listStoredChatScopes(
        CODE_REVIEW_CHAT_PROJECT_ID,
      ).catch(() => undefined);
      return (
        stored === undefined ||
        stored.some((scopeKey) => keyOwners(scopeKey).some(mayOwn))
      );
    }
    for (const [scopeKey, owner] of Object.entries(targets))
      if (
        mayOwn(owner) &&
        !outlivesItsWorktree(scopeKey, owner) &&
        (await hasChatStorage(CODE_REVIEW_CHAT_PROJECT_ID, scopeKey))
      )
        return true;
    return false;
  });
}

function keyOwners(scopeKey: string): readonly CodeReviewTargetRef[] {
  const identity = parseCodeReviewScopeKey(scopeKey);
  if (identity.version === 2) return [identity.target];
  return identity.version === 1 ? identity.candidates : [];
}

export async function removeCodeReviewChatsForWorktree(
  projectId: string,
  worktreeId: string,
  onChatKept?: (warning: string) => void,
): Promise<string[]> {
  return withCodeReviewStorageIdentity(async () => {
    const warnings: string[] = [];
    await ensureCodeReviewNamespaceQualification();
    noteCodeReviewNamespaceEffect('cleanup');
    const registryPath = getCodeReviewRegistryFilePath();
    const targets = await listCodeReviewTargets(registryPath);
    for (const [scopeKey, owner] of Object.entries(targets)) {
      if (!isReviewOf(owner, projectId, worktreeId)) continue;
      if (outlivesItsWorktree(scopeKey, owner)) {
        try {
          await withCodeReviewTargetLifecycle(registryPath, scopeKey, () =>
            keepCodeReviewTarget(registryPath, scopeKey, owner),
          );
          logMainProcessWarn(
            '[code-review-cleanup] Kept a legacy review chat whose key another worktree shares',
            { scopeKey, projectId, worktreeId },
          );
        } catch (error) {
          const message = `Failed to detach legacy review chat ${scopeKey}: ${error instanceof Error ? error.message : 'unknown error'}`;
          if (owner.detached === true)
            logMainProcessWarn(`[code-review-cleanup] ${message}`);
          else warnings.push(message);
        }
        continue;
      }
      let chatRemoved = false;
      try {
        await withCodeReviewTargetLifecycle(registryPath, scopeKey, () =>
          retireCodeReviewTarget(registryPath, scopeKey, owner, () => {
            chatRemoved = true;
          }),
        );
      } catch (error) {
        const warning = `Failed to remove legacy review chat ${scopeKey}: ${error instanceof Error ? error.message : 'unknown error'}`;
        warnings.push(warning);
        if (!chatRemoved) onChatKept?.(warning);
      }
    }
    return warnings;
  });
}
