import { isPlanExploreRegistryPlanId } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import { basename, dirname, join } from 'node:path';
import {
  beginDirectoryDeletion,
  directoryRemovalOutcome,
  drainDirectoryEffects,
} from './directory-effect-admission';
import { readdir, readFile, rm, stat } from 'node:fs/promises';
import { isSavedReferenceOfWorktreeRow } from '@canopy/desktop-shared/lib/worktree-saved-references';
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
import { errorKindForLog } from './error-properties';
import { isMissingFileError } from './fs-utils';
import { logMainProcessWarn } from './main-process-logging';
import {
  getArchivedContainersRootDir,
  getArchivedContainerTrackedPlansPath,
  getPlanExploreFileDir,
  getPlanExploreRegistryFilePath,
  getWorktreeAttachmentsDir,
  getWorktreeDataRootDir,
} from './paths';
import {
  isPlanExploreRegistryFile,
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
  resolveTrackedPlansFilePath,
} from './resolve-worktree';
import { isRecord } from './type-guards';
import { guardBotStorage } from '../bots/bot-entry-guard';
import { validateId } from './validation';
import { cleanupLiveWorktreeState } from './worktree-live-cleanup';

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

async function pathExists(
  path: string,
  whenUnreadable: boolean,
): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    return whenUnreadable && !isMissingFileError(error);
  }
}

function chatStoragePaths(
  projectId: string,
  scopeId: string,
): readonly string[] {
  const legacy = {
    tabs: resolveChatTabsFilePath(projectId, scopeId),
    archives: resolveChatArchivesFilePath(projectId, scopeId),
    journal: resolveChatJournalFilePath(projectId, scopeId),
  };
  const store = ChatStorageV2.fromLegacyPaths(legacy);
  return [
    store.manifestPath,
    store.directory,
    legacy.tabs,
    legacy.archives,
    legacy.journal,
  ];
}

export async function hasChatStorage(
  projectId: string,
  scopeId: string,
  whenUnreadable = true,
): Promise<boolean> {
  for (const path of chatStoragePaths(projectId, scopeId))
    if (await pathExists(path, whenUnreadable)) return true;
  return false;
}

export async function listStoredChatScopes(
  projectId: string,
): Promise<readonly string[]> {
  const anyScope = 'any-scope-id';
  const scopeIds = new Set<string>();
  for (const path of chatStoragePaths(projectId, anyScope)) {
    const [before, after] = basename(path).split(anyScope);
    const names = await readdir(dirname(path)).catch((error: unknown) => {
      if (isMissingFileError(error)) return [];
      throw error;
    });
    for (const name of names) {
      if (!name.startsWith(before) || !name.endsWith(after)) continue;
      const scopeId = name.slice(before.length, name.length - after.length);
      if (scopeId) scopeIds.add(scopeId);
    }
  }
  return Array.from(scopeIds);
}

async function readJsonIfPresent(path: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (isMissingFileError(error)) return undefined;
    throw error;
  }
  return JSON.parse(text);
}

export interface PlanIdsRead {
  readonly planIds: readonly string[];
  readonly complete: boolean;
}

export async function readPlanIds(path: string): Promise<PlanIdsRead> {
  const file = await readJsonIfPresent(path);
  if (file === undefined) return { planIds: [], complete: true };
  if (!isRecord(file) || !Array.isArray(file.plans))
    throw new Error('A list of plans could not be read.');
  const planIds = file.plans.flatMap((plan: unknown) =>
    isRecord(plan) && isValidId(plan.id) ? [plan.id] : [],
  );
  return { planIds, complete: planIds.length === file.plans.length };
}

export async function readPlanChatOwners(): Promise<
  ReadonlyMap<string, PlanExploreTargetRef>
> {
  const file = await readJsonIfPresent(getPlanExploreRegistryFilePath());
  if (file === undefined) return new Map();
  if (!isPlanExploreRegistryFile(file))
    throw new Error('The list of plan chats could not be read.');
  return new Map(Object.entries(file.targets));
}

async function listStoredPlanChats(): Promise<readonly string[]> {
  return (await listStoredChatScopes(PLAN_EXPLORE_CHAT_PROJECT_ID)).filter(
    (planId) => !isPlanExploreRegistryPlanId(planId),
  );
}

export function hasMalformedPlanId(
  owners: ReadonlyMap<string, PlanExploreTargetRef>,
  owns: (owner: PlanExploreTargetRef) => boolean,
): boolean {
  return Array.from(owners).some(
    ([planId, owner]) => !isValidId(planId) && owns(owner),
  );
}

export async function mayHavePlanChatUnderMalformedId(
  planIds: readonly string[],
): Promise<boolean> {
  try {
    const stored = await listStoredPlanChats();
    if (stored.length === 0) return false;
    const owners = await readPlanChatOwners();
    return stored.some(
      (planId) => !owners.has(planId) && !planIds.includes(planId),
    );
  } catch {
    return true;
  }
}

export async function mayHavePlanChat(of: {
  readonly owns: (owner: PlanExploreTargetRef) => boolean;
  readonly planIds: readonly string[];
  readonly plansRead: boolean;
}): Promise<boolean> {
  let stored: readonly string[];
  try {
    stored = await listStoredPlanChats();
  } catch {
    return true;
  }
  if (stored.length === 0) return false;
  const owners = await readPlanChatOwners().catch(() => undefined);
  const mayBeOwned = stored.some((planId) => {
    const owner = owners?.get(planId);
    return owner
      ? of.owns(owner)
      : !of.plansRead || of.planIds.includes(planId);
  });
  if (!mayBeOwned && !owners)
    logMainProcessWarn(
      'The list of plan chats could not be read; plan chats of unknown owners stay.',
      { chats: stored.length },
    );
  return mayBeOwned;
}

export const MALFORMED_PLAN_ID_WARNING =
  'Failed to look up the plan chats: a plan has a malformed ID, and a stored plan chat has no known owner.';

export function planLookupWarning(error: unknown): string {
  return `Failed to look up the plan chats: ${error instanceof Error ? sanitizeMessage(error.message) : 'unknown error'}`;
}

function trackedPlansFileOf({
  projectId,
  worktreeId,
}: PlanExploreTargetRef): string | undefined {
  try {
    return resolveTrackedPlansFilePath(projectId, worktreeId);
  } catch {
    return undefined;
  }
}

export async function removePlanChatsOrKeep(
  projectId: string,
  worktreeId: string,
  onChatKept: (warning: string) => void,
): Promise<string[]> {
  const scope: PlanExploreTargetRef = { projectId, worktreeId };
  const owns = (owner: PlanExploreTargetRef): boolean =>
    isSamePlanExploreScope(owner, scope);
  const plansFile = trackedPlansFileOf(scope);
  let planIds: readonly string[] = [];
  let plansRead = plansFile === undefined;
  try {
    if (plansFile !== undefined) {
      const read = await readPlanIds(plansFile);
      planIds = read.planIds;
      plansRead = read.complete;
      const owners = await readPlanChatOwners();
      if (
        (!read.complete || hasMalformedPlanId(owners, owns)) &&
        (await mayHavePlanChatUnderMalformedId(planIds))
      ) {
        onChatKept(MALFORMED_PLAN_ID_WARNING);
        return [];
      }
    }
  } catch (error) {
    if (await mayHavePlanChat({ owns, planIds, plansRead })) {
      onChatKept(planLookupWarning(error));
      return [];
    }
  }
  try {
    return await removePlanExploreChatsForWorktree(
      projectId,
      worktreeId,
      planIds,
      onChatKept,
    );
  } catch (error) {
    if (!(await mayHavePlanChat({ owns, planIds, plansRead }))) throw error;
    onChatKept(planLookupWarning(error));
    return [];
  }
}

const hasPlanExploreChatStorage = (
  planId: string,
  whenUnreadable: boolean,
): Promise<boolean> =>
  hasChatStorage(PLAN_EXPLORE_CHAT_PROJECT_ID, planId, whenUnreadable);

interface SentinelSteps {
  readonly steps: CleanupStep[];
  readonly chatScopeRemoved: () => boolean;
}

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
    steps.push({
      label: 'live sessions',
      run: (): Promise<void> =>
        cleanupLiveWorktreeState(scope.projectId, scope.worktreeId),
    });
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
      if (!chatScopeRemoved()) return;
      const directory = getPlanExploreFileDir(
        owner.projectId,
        owner.worktreeId,
        planId,
      );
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

async function mayBePlanOfAnother(
  planId: string,
  owner: PlanExploreTargetRef,
): Promise<boolean> {
  if (trackedPlansFileOf(owner) === undefined) return false;
  const { projectId, worktreeId } = owner;
  const unknown = (reason: string): true => {
    logMainProcessWarn(
      'Could not tell if another worktree or archive has the same plan; its chat has no known owner and stays.',
      { reason, projectId, planId },
    );
    return true;
  };
  try {
    const { readWorkspaceWorktreesDetailed } =
      await import('./workspace-persistence');
    const { worktrees, authority } = await readWorkspaceWorktreesDetailed(
      projectId,
      { persistRemovalCleanup: false },
    );
    if (authority !== 'ok') return unknown(authority);
    const archiveIds = await readdir(
      getArchivedContainersRootDir(projectId),
    ).catch((error: unknown) => {
      if (isMissingFileError(error)) return [];
      throw error;
    });
    const planFiles = [
      ...worktrees
        .filter((row) => !isSavedReferenceOfWorktreeRow(row, worktreeId))
        .map((row) => resolveTrackedPlansFilePath(projectId, row.uuid)),
      ...archiveIds
        .filter(
          (id) =>
            isValidId(id) &&
            !isSamePlanExploreScope({ projectId, worktreeId: id }, owner),
        )
        .map((id) => getArchivedContainerTrackedPlansPath(projectId, id)),
    ];
    for (const file of planFiles) {
      const { planIds, complete } = await readPlanIds(file);
      if (!complete || planIds.includes(planId)) return true;
    }
    return false;
  } catch (error) {
    return unknown(errorKindForLog(error));
  }
}

async function sentinelChatScope(
  planId: string,
  owner: PlanExploreTargetRef,
  whenUnreadable: boolean,
  wholeProject = false,
): Promise<{
  verified: boolean;
  ownsSentinel: boolean;
  hasChatScope: boolean;
}> {
  const ownership = await readPlanExploreTargetStrict(planId);
  if (ownership.status !== 'ok')
    return {
      verified: false,
      ownsSentinel: false,
      hasChatScope: await hasPlanExploreChatStorage(planId, whenUnreadable),
    };
  const row = ownership.target;
  const ownsSentinel = row === null || isSamePlanExploreScope(row, owner);
  if (!ownsSentinel)
    return { verified: true, ownsSentinel, hasChatScope: false };
  const hasChatScope =
    row !== null || (await hasPlanExploreChatStorage(planId, whenUnreadable));
  if (
    row === null &&
    hasChatScope &&
    !wholeProject &&
    (await mayBePlanOfAnother(planId, owner))
  )
    return { verified: true, ownsSentinel: false, hasChatScope: false };
  return { verified: true, ownsSentinel, hasChatScope };
}

export async function assertPlanExploreChatDeletable(
  planId: string,
  owner: PlanExploreTargetRef,
): Promise<void> {
  validateId(planId, 'planId');
  const { hasChatScope } = await sentinelChatScope(planId, owner, true);
  if (!hasChatScope) return;
  getChatScopeDeletion().assertScopeDeletable({
    projectId: PLAN_EXPLORE_CHAT_PROJECT_ID,
    worktreeId: planId,
  });
}

export async function removePlanExploreChat(
  planId: string,
  owner: PlanExploreTargetRef,
  onChatKept?: (warning: string) => void,
  wholeProject = false,
): Promise<string[]> {
  validateId(planId, 'planId');
  const { verified, ownsSentinel, hasChatScope } = await sentinelChatScope(
    planId,
    owner,
    onChatKept !== undefined,
    wholeProject,
  );
  const layoutHoldBox: { current: WorktreePanelLayoutCleanupHold | null } = {
    current: null,
  };
  const setLayoutHold = (hold: WorktreePanelLayoutCleanupHold): void => {
    layoutHoldBox.current?.release();
    layoutHoldBox.current = hold;
  };
  const steps: CleanupStep[] = [];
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
    for (const step of steps) {
      try {
        await step.run();
      } catch (error) {
        warnings.push(buildWarning(planId, step.label, error));
      }
    }
    if (hasChatScope && !chatScopeRemoved()) onChatKept?.(warnings.join(' '));
    if (warnings.length === 0) {
      try {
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

export async function removePlanExploreChatsForWorktree(
  projectId: string,
  worktreeId: string,
  knownPlanIds: readonly string[],
  onChatKept?: (warning: string) => void,
  wholeProject = false,
): Promise<string[]> {
  const owner: PlanExploreTargetRef = { projectId, worktreeId };
  const planIds = new Set(knownPlanIds);
  for (const planId of await listPlanExploreTargetIdsForScope(owner)) {
    planIds.add(planId);
  }
  const warnings: string[] = [];
  for (const planId of Array.from(planIds)) {
    if (onChatKept && !isValidId(planId)) continue;
    warnings.push(
      ...(await removePlanExploreChat(planId, owner, onChatKept, wholeProject)),
    );
  }
  getPlanFileSyncService().forgetScope(owner);
  return warnings;
}

export function releasePlanFileSyncForWorktree(
  projectId: string,
  worktreeId: string,
): void {
  getPlanFileSyncService().forgetScope({ projectId, worktreeId });
}
