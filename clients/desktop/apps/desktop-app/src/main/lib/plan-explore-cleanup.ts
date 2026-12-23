import { join } from 'node:path';
import {
  beginDirectoryDeletion,
  directoryRemovalOutcome,
  drainDirectoryEffects,
} from './directory-effect-admission';
import { rm, stat } from 'node:fs/promises';
import { PLAN_EXPLORE_CHAT_PROJECT_ID } from '@canopy/desktop-shared/types';
import {
  acquireWorktreePanelLayoutCleanupHold,
  removeWorktreeDataDirectoryPreservingPanelLayout,
  type WorktreePanelLayoutCleanupHold,
} from './worktree-item-store';
import { terminalPersistenceStore } from '../terminal/persistence';
import { removeTreeWithoutAsar } from './remove-tree-without-asar';
import { getChatSearchService } from '../chat-search/service';
import { getChatScopeDeletion } from '../canopy-runtime/daemon-chat-scope-queue-deletion';
import { ChatStorageV2 } from './chat-storage-v2';
import {
  getPlanExploreFileDir,
  getWorktreeAttachmentsDir,
  getWorktreeDataRootDir,
} from './paths';
import {
  isSamePlanExploreScope,
  readPlanExploreTargetStrict,
  listPlanExploreTargetIdsForScope,
  removePlanExploreTarget,
  type PlanExploreTargetRef,
} from './plan-explore-registry';
import { getPlanFileSyncService } from './plan-file-sync';
import {
  resolveChatArchivesFilePath,
  resolveChatJournalFilePath,
  resolveChatTabsFilePath,
} from './resolve-worktree';
import { guardBotStorage } from '../bots/bot-entry-guard';
import { validateId } from './validation';
import { cleanupLiveWorktreeState } from './worktree-live-cleanup';

/**
 * Reclaims everything a tracked plan's explore/plan-file state owns. The
 * legacy takeover chat is keyed `(PLAN_EXPLORE_CHAT_PROJECT_ID, planId)`, so
 * its data is spread across:
 *
 * - `{dataDir}/plan-explore-chats/registry.json` (the target row)
 * - `{dataDir}/chat-storage-manifests/plan-explore-chats-{planId}.json` and
 *   `{dataDir}/chat-storage-v2/plan-explore-chats-{planId}/` (canonical chat)
 * - `app-workspaces/plan-explore-chat/attachments/{planId}/`
 * - `app-workspaces/plan-explore-chat/worktree-data/{planId}/`
 *
 * The materialized `plan.md` is scoped to the REAL owner:
 * `worktree-data/{worktreeId}/plan-explore/{planId}/`.
 *
 * Plan ids are unique only within one worktree, so every removal names the
 * owning `(projectId, worktreeId)`. The sentinel pieces above are reclaimed
 * only when the registry row is absent or belongs to that owner; another
 * worktree's same-id plan keeps its row, takeover chat, and plan file.
 *
 * Nothing else ever removes these, so plan deletion and worktree cleanup both
 * route through here. Every step is idempotent: missing pieces are fine and
 * other plans' data is never touched.
 */

interface CleanupStep {
  label: string;
  run: () => Promise<void>;
}

function sanitizeMessage(message: string): string {
  return message
    .trim()
    .replace(/'\/[^'\n]+'/g, "'<path>'")
    .replace(/"\/[^"\n]+"/g, '"<path>"');
}

function buildWarning(planId: string, label: string, error: unknown): string {
  const detail =
    error instanceof Error && error.message.trim().length > 0
      ? sanitizeMessage(error.message)
      : 'unknown error';
  return `Failed to remove plan-explore ${label} for plan ${planId}: ${detail}`;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the plan's sentinel chat scope has any storage: its V2 manifest or
 * directory, or (CAN-9908 fix round 2, B) any of the legacy file families a
 * pre-V2 explore chat keeps (tabs, archives, journal), so a legacy tabs-only
 * chat with no registry row still counts as present and is never reported
 * removed while its bytes remain.
 */
async function hasPlanExploreChatStorage(planId: string): Promise<boolean> {
  const legacy = {
    tabs: resolveChatTabsFilePath(PLAN_EXPLORE_CHAT_PROJECT_ID, planId),
    archives: resolveChatArchivesFilePath(PLAN_EXPLORE_CHAT_PROJECT_ID, planId),
    journal: resolveChatJournalFilePath(PLAN_EXPLORE_CHAT_PROJECT_ID, planId),
  };
  const store = ChatStorageV2.fromLegacyPaths(legacy);
  for (const path of [
    store.manifestPath,
    store.directory,
    legacy.tabs,
    legacy.archives,
    legacy.journal,
  ])
    if (await pathExists(path)) return true;
  return false;
}

interface SentinelSteps {
  readonly steps: CleanupStep[];
  /** Whether the sentinel chat scope is gone (none, or its deletion ran). */
  readonly chatScopeRemoved: () => boolean;
}

/**
 * Whether `owner` may reclaim `planId`'s sentinel pieces: the strict registry
 * read names no owner or names `owner`. An unreadable or malformed registry
 * proves nothing, so the sentinel is kept (CAN-9905).
 */
async function ownsSentinelStrictly(
  planId: string,
  owner: PlanExploreTargetRef,
): Promise<boolean> {
  const read = await readPlanExploreTargetStrict(planId);
  return (
    read.status === 'ok' &&
    (read.target === null || isSamePlanExploreScope(read.target, owner))
  );
}

function buildSentinelSteps(
  planId: string,
  owner: PlanExploreTargetRef,
  hasChatScope: boolean,
  onLayoutHold: (hold: WorktreePanelLayoutCleanupHold) => void,
): SentinelSteps {
  const scope = { projectId: PLAN_EXPLORE_CHAT_PROJECT_ID, worktreeId: planId };
  const steps: CleanupStep[] = [];
  let chatScopeRemoved = !hasChatScope;
  if (hasChatScope) {
    // Sessions (and any claude-terminal sidecars) must be gone before the
    // chat-state deletion boundary; the scope key is the sentinel + plan id.
    steps.push({
      label: 'live sessions',
      run: (): Promise<void> =>
        cleanupLiveWorktreeState(scope.projectId, scope.worktreeId),
    });
    // Commits removal of live/archived chats under the deletion fence, then
    // drops the manifest and the whole v2 storage closure.
    steps.push({
      label: 'chat state',
      run: async (): Promise<void> => {
        await getChatScopeDeletion().deleteScope(scope);
        chatScopeRemoved = true;
      },
    });
    steps.push({
      label: 'chat search index',
      run: async (): Promise<void> => {
        try {
          await getChatSearchService().deleteWorktreeDocs(
            scope.projectId,
            scope.worktreeId,
          );
        } catch (error) {
          // Search rows are rebuildable derived data. Their worker becoming
          // unavailable must not retain the canonical plan ownership row.
          // eslint-disable-next-line no-console
          console.error(
            '[plan-explore-cleanup] Failed to remove derived chat search rows',
            error,
          );
        }
      },
    });
  }
  steps.push({
    label: 'attachments',
    run: async (): Promise<void> => {
      // CAN-9908 fix round 1 (S-I3): a surviving transcript still
      // references its attachments, so a refused chat deletion keeps them.
      if (!chatScopeRemoved) return;
      await rm(getWorktreeAttachmentsDir(scope.projectId, scope.worktreeId), {
        recursive: true,
        force: true,
      });
    },
  });
  steps.push({
    label: 'runtime metadata',
    run: async (): Promise<void> => {
      // A refused canonical deletion retains its terminal history and metadata.
      if (!chatScopeRemoved) return;
      const path = join(
        getWorktreeDataRootDir(scope.projectId),
        scope.worktreeId,
      );
      const directory = beginDirectoryDeletion(path);
      try {
        await terminalPersistenceStore.retireTerminalRecord(scope);
        await drainDirectoryEffects(path);
        const hold = await acquireWorktreePanelLayoutCleanupHold(
          scope.projectId,
          scope.worktreeId,
          scope.worktreeId,
          // Ownership is read again under the hold, nearer the unlink.
          { admit: () => ownsSentinelStrictly(planId, owner) },
        );
        onLayoutHold(hold);
        if (hold.refused)
          throw new Error(
            'The plan-explore registry could not confirm this owner; its layout is kept.',
          );
        await removeWorktreeDataDirectoryPreservingPanelLayout(
          scope.projectId,
          scope.worktreeId,
          {
            worktreeDataRootDir: getWorktreeDataRootDir(scope.projectId),
            worktreeDataTargetPath: path,
            removeTree: removeTreeWithoutAsar,
          },
        );
      } finally {
        directory.settle(await directoryRemovalOutcome(path));
      }
    },
  });
  return { steps, chatScopeRemoved: () => chatScopeRemoved };
}

function buildPlanFileStep(
  planId: string,
  owner: PlanExploreTargetRef,
  chatScopeRemoved: () => boolean,
): CleanupStep {
  return {
    label: 'materialized plan file',
    run: async (): Promise<void> => {
      // CAN-9908 fix round 1 (S-I3): the plan's surviving explore chat still
      // works on this file, so a refused chat deletion keeps it too.
      if (!chatScopeRemoved()) return;
      // Drop the sync state (pending debounce, baseline, visibility) first so
      // nothing refreshes the working copy after its directory is removed.
      const directory = getPlanExploreFileDir(
        owner.projectId,
        owner.worktreeId,
        planId,
      );
      // A custom Bot's plan file sits in its folder (CAN-7448): a refusal
      // keeps the file and, as a failed step, the registry row.
      await guardBotStorage(owner.projectId, [directory]);
      getPlanFileSyncService().forgetPlanFile({
        projectId: owner.projectId,
        worktreeId: owner.worktreeId,
        planId,
      });
      await rm(directory, {
        recursive: true,
        force: true,
      });
    },
  };
}

/**
 * Remove one plan's explore chat scope and everything keyed by it, on behalf
 * of the worktree that owns the plan. Returns human-readable warnings for
 * steps that failed; it never throws for a plan that was never explored.
 */
/**
 * Whether `owner` reclaims the plan's sentinel takeover chat, and whether
 * that chat has any state. A row registered to another worktree names that
 * worktree's same-id plan: its sentinel takeover chat is not this owner's.
 */
async function sentinelChatScope(
  planId: string,
  owner: PlanExploreTargetRef,
): Promise<{
  verified: boolean;
  ownsSentinel: boolean;
  hasChatScope: boolean;
}> {
  const ownership = await readPlanExploreTargetStrict(planId);
  // A registry that can't be read proves no owner at all, so nothing
  // sentinel-keyed is removed and the failure keeps the cleanup retryable
  // (CAN-9905). Its chat may still exist, so its storage is still reported.
  if (ownership.status !== 'ok')
    return {
      verified: false,
      ownsSentinel: false,
      hasChatScope: await hasPlanExploreChatStorage(planId),
    };
  const row = ownership.target;
  // The owner may name the worktree by its saved storage key while the row
  // reads back under the worktree's current ID, or the other way round:
  // isSamePlanExploreScope normalizes both through the canonical worktree
  // identity (CAN-9908 fix round 2, B).
  const ownsSentinel = row === null || isSamePlanExploreScope(row, owner);
  if (!ownsSentinel)
    return { verified: true, ownsSentinel, hasChatScope: false };
  const hasChatScope =
    row !== null || (await hasPlanExploreChatStorage(planId));
  return { verified: true, ownsSentinel, hasChatScope };
}

/**
 * CAN-9908 fix round 1 (S-I3): refuses, typed, a plan deletion whose explore
 * chat {@link removePlanExploreChat} could not remove: an existing sentinel
 * chat of this owner that no chat writer serves (a legacy-shape plan the
 * daemon's fence refuses, while main builds no chat state service). The
 * plan deletion runs this before it removes the plan row, so the plan, its
 * transcript and its attachments all stay.
 */
export async function assertPlanExploreChatDeletable(
  planId: string,
  owner: PlanExploreTargetRef,
): Promise<void> {
  validateId(planId, 'planId');
  const { hasChatScope } = await sentinelChatScope(planId, owner);
  if (!hasChatScope) return;
  getChatScopeDeletion().assertScopeDeletable({
    projectId: PLAN_EXPLORE_CHAT_PROJECT_ID,
    worktreeId: planId,
  });
}

export async function removePlanExploreChat(
  planId: string,
  owner: PlanExploreTargetRef,
): Promise<string[]> {
  validateId(planId, 'planId');
  const { verified, ownsSentinel, hasChatScope } = await sentinelChatScope(
    planId,
    owner,
  );
  const layoutHoldBox: { current: WorktreePanelLayoutCleanupHold | null } = {
    current: null,
  };
  const setLayoutHold = (hold: WorktreePanelLayoutCleanupHold): void => {
    layoutHoldBox.current?.release();
    layoutHoldBox.current = hold;
  };
  const steps: CleanupStep[] = [];
  // An unverified registry keeps the sentinel chat, so (CAN-9908 S-I3) the
  // plan file it works on stays too until a retry can prove the owner.
  let chatScopeRemoved = (): boolean => verified;
  if (ownsSentinel) {
    const sentinel = buildSentinelSteps(
      planId,
      owner,
      hasChatScope,
      setLayoutHold,
    );
    steps.push(...sentinel.steps);
    chatScopeRemoved = sentinel.chatScopeRemoved;
  }
  steps.push(buildPlanFileStep(planId, owner, chatScopeRemoved));
  const warnings: string[] = [];
  if (!verified)
    warnings.push(
      buildWarning(
        planId,
        'takeover chat',
        new Error('The plan-explore registry could not be read.'),
      ),
    );
  try {
    // Sequential on purpose: live teardown precedes the chat-state deletion
    // boundary, and the registry row is dropped last while the daemon
    // dataCleanup hold remains active so a concurrent save cannot recreate
    // panel-layout.json before row removal commits.
    for (const step of steps) {
      try {
        await step.run();
      } catch (error) {
        warnings.push(buildWarning(planId, step.label, error));
      }
    }
    if (warnings.length === 0) {
      try {
        // Owner-validated: a foreign row reports `'other-scope'` and stays.
        const result = await removePlanExploreTarget(planId, owner);
        if (result !== 'other-scope') {
          await layoutHoldBox.current?.queueDeferredPurge();
        }
      } catch (error) {
        warnings.push(buildWarning(planId, 'registry entry', error));
      }
    }
    return warnings;
  } finally {
    layoutHoldBox.current?.release();
  }
}

/**
 * Remove every plan-explore chat that belongs to `(projectId, worktreeId)`.
 * `knownPlanIds` are the worktree's tracked plan ids read before their file
 * is deleted; the registry sweep additionally catches takeover rows owned by
 * this worktree whose plan row is already gone. Ends by dropping every
 * plan-file sync state held for the scope.
 */
export async function removePlanExploreChatsForWorktree(
  projectId: string,
  worktreeId: string,
  knownPlanIds: readonly string[],
): Promise<string[]> {
  const owner: PlanExploreTargetRef = { projectId, worktreeId };
  const planIds = new Set(knownPlanIds);
  for (const planId of await listPlanExploreTargetIdsForScope(owner)) {
    planIds.add(planId);
  }
  const warnings: string[] = [];
  for (const planId of Array.from(planIds)) {
    warnings.push(...(await removePlanExploreChat(planId, owner)));
  }
  getPlanFileSyncService().forgetScope(owner);
  return warnings;
}

/**
 * Drop the worktree's plan-file sync state without touching its legacy plan
 * chats. Archiving a worktree keeps those chats with the retained archive:
 * a restore gives them back, and a permanent delete reclaims them from the
 * archive's captured plan ids.
 */
export function releasePlanFileSyncForWorktree(
  projectId: string,
  worktreeId: string,
): void {
  getPlanFileSyncService().forgetScope({ projectId, worktreeId });
}
