import {
  type CopiedChatTab,
  stripPendingBind,
} from './remote-turn-pending-bind';
import { randomUUID } from 'node:crypto';
import {
  adhocArtifactCarry,
  adhocCopySource,
  changedAdhocCopies,
  isUnchangedAdhocCopy,
  markAdhocCopy,
  replacedEditableChat,
} from '@canopy/core-runtime/node/chat/state/lib/adhoc-migration';
import {
  captureWorktreeKeys,
  runWithCapturedWorktreeKeys,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { withChatAddressChangedInstruction } from '@canopy/desktop-shared/lib/chat-address-prompt';
import { agentChatAddress } from './agent-chat-address';
import {
  getProviderForModel,
  type AgentProviderType,
  type ChatAdhocMigrateTabsRequest,
  type ChatAdhocMigrateTabsResponse,
  type ChatTabsFile,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { forkCodexThreadForNewChat } from '../canopy-runtime/daemon-codex-thread-fork-route';
import { prepareOpenCodeVisibleFork } from '@canopy/desktop-shared/lib/opencode-fork-context';
import {
  codexSpeedFastMode,
  isCodexSpeed,
  readCodexSpeedRecord,
  withCodexSpeed,
} from '@canopy/execution-engine/lib/codex-speed';
import type { AdhocCopyRemoval } from '../services/chat-state-v2-backend';
import { readChatTabsFile } from './chat-tabs-reader';
import { getChatStateService } from '../services/chat-state-service';
import { readWorkspaceWorktrees } from './workspace-persistence';

interface AdhocMigrateTabsDependencies {
  readTabs: typeof readChatTabsFile;
  updateTabs: (
    projectId: string,
    worktreeId: string,
    update: (current: ChatTabsFile) => ChatTabsFile,
  ) => Promise<ChatTabsFile>;
  replaceTabs: (
    projectId: string,
    worktreeId: string,
    tabsFile: ChatTabsFile,
    change: {
      expectedRevision?: number;
      protectAdhocCopies: AdhocCopyRemoval;
      changedTabIds: string[];
      removedTabIds: string[];
      activeTabId?: string;
    },
  ) => Promise<ChatTabsFile>;
  copyTabs: (
    request: ChatAdhocMigrateTabsRequest,
    data: ChatTabsFile,
    sourceChatIds: Readonly<Record<string, string>>,
  ) => Promise<void>;
  forkCodexThread: typeof forkCodexThreadForNewChat;
  nextId: () => string;
  now: () => Date;
}

const DEFAULT_DEPENDENCIES: AdhocMigrateTabsDependencies = {
  readTabs: readChatTabsFile,
  updateTabs: async (projectId, worktreeId, update) =>
    getChatStateService().updateCompatibilityTabs(
      { projectId, worktreeId },
      update,
    ),
  replaceTabs: async (projectId, worktreeId, tabsFile, change) =>
    getChatStateService().replaceCompatibilityTabs(
      { projectId, worktreeId },
      tabsFile,
      change,
    ),
  copyTabs: async (request, data, sourceChatIds) =>
    getChatStateService().copyStorageChats(
      {
        projectId: request.sourceWorkspaceId,
        worktreeId: request.sourceWorktreeId,
      },
      {
        projectId: request.destinationWorkspaceId,
        worktreeId: request.destinationWorktreeId,
      },
      data,
      { version: 1, archived: [] },
      sourceChatIds,
    ),
  forkCodexThread: forkCodexThreadForNewChat,
  nextId: () => `chat-${randomUUID()}`,
  now: () => new Date(),
};

function rewriteFilePathForMigration(
  filePath: string,
  rewrites: readonly { fromRoot: string; toRoot: string }[],
): string | null {
  for (const rewrite of rewrites) {
    const { fromRoot, toRoot } = rewrite;
    if (!fromRoot) continue;
    if (filePath === fromRoot) {
      return toRoot;
    }
    if (
      filePath.startsWith(fromRoot) &&
      (filePath[fromRoot.length] === '/' || filePath[fromRoot.length] === '\\')
    ) {
      return `${toRoot}${filePath.slice(fromRoot.length)}`;
    }
  }
  return null;
}

function splitFilePathSegments(filePath: string): string[] {
  return filePath.split(/[\\/]+/).filter((segment) => segment.length > 0);
}

function getFilePathSuffix(filePath: string, segmentCount: number): string {
  return splitFilePathSegments(filePath).slice(-segmentCount).join('/');
}

function buildFileTabTitle(
  filePath: string,
  allFilePaths: readonly string[],
): string {
  const segments = splitFilePathSegments(filePath);
  if (segments.length === 0) {
    return filePath;
  }
  for (
    let segmentCount = 1;
    segmentCount <= segments.length;
    segmentCount += 1
  ) {
    const suffix = getFilePathSuffix(filePath, segmentCount);
    const duplicateCount = allFilePaths.filter(
      (candidatePath) =>
        getFilePathSuffix(candidatePath, segmentCount) === suffix,
    ).length;
    if (duplicateCount === 1) {
      return suffix;
    }
  }
  return filePath;
}

function relabelPersistedFileTabs(
  tabs: readonly PersistedChatTab[],
): PersistedChatTab[] {
  const filePaths = tabs.flatMap((tab) =>
    tab.kind === 'file' && tab.filePath ? [tab.filePath] : [],
  );
  return tabs.map((tab) => {
    if (tab.kind !== 'file' || !tab.filePath) {
      return tab;
    }
    const title = buildFileTabTitle(tab.filePath, filePaths);
    const description = tab.filePath;
    if (tab.title === title && tab.description === description) {
      return tab;
    }
    return { ...tab, title, description };
  });
}

function migratedModelSettings(
  source: PersistedChatTab,
  providerType: AgentProviderType | undefined,
): Pick<
  PersistedChatTab,
  'modelConfig' | 'codexFastModeEnabled' | 'retainedCodexSpeed'
> {
  const speed = readCodexSpeedRecord(
    source.modelConfig,
    source.codexFastModeEnabled,
  );
  const modelConfig =
    speed === undefined
      ? source.modelConfig && structuredClone(source.modelConfig)
      : withCodexSpeed(structuredClone(source.modelConfig), speed);
  return {
    ...(modelConfig ? { modelConfig } : {}),
    ...(providerType === 'codex' && speed !== undefined
      ? { codexFastModeEnabled: codexSpeedFastMode(speed) }
      : {}),
    ...(isCodexSpeed(source.retainedCodexSpeed)
      ? { retainedCodexSpeed: source.retainedCodexSpeed }
      : {}),
  };
}

export function cloneChatTabForMigration(
  source: PersistedChatTab,
  id: string,
  createdAt: string,
  request: ChatAdhocMigrateTabsRequest,
  selectedRepoId: string | undefined,
  streamVersion?: string,
): CopiedChatTab {
  const providerType =
    source.providerType ??
    (source.model ? getProviderForModel(source.model) : 'claude');
  const carriedSdkSessionId =
    providerType === 'claude' ? source.sdkSessionId : undefined;
  const messages = source.transcript ? [] : structuredClone(source.messages);
  const forkAnchorMessageId = source.transcript
    ? source.transcript.lastMessageId
    : messages[messages.length - 1]?.id;
  const agentArtifactCarryByTurn = adhocArtifactCarry(source);
  const cloned: PersistedChatTab = {
    id,
    title: source.title,
    messages,
    createdAt,
    providerType,
    ...(source.description ? { description: source.description } : {}),
    ...(source.model ? { model: source.model } : {}),
    ...(source.planMode !== undefined ? { planMode: source.planMode } : {}),
    ...(source.proposalMode ? { proposalMode: source.proposalMode } : {}),
    ...(source.thinkingLevel ? { thinkingLevel: source.thinkingLevel } : {}),
    ...migratedModelSettings(source, providerType),
    ...(carriedSdkSessionId
      ? { sdkSessionId: carriedSdkSessionId, claudeForkSessionOnNextSend: true }
      : {}),
    forkedFrom: {
      projectId: request.sourceWorkspaceId,
      worktreeId: request.sourceWorktreeId,
      chatId: source.id,
      ...(forkAnchorMessageId ? { atMessageId: forkAnchorMessageId } : {}),
      ...(carriedSdkSessionId ? { resumePointRequired: true } : {}),
      ...(!carriedSdkSessionId &&
      providerType !== 'opencode' &&
      source.forkedFrom?.modelContext === 'fresh'
        ? { modelContext: 'fresh' }
        : {}),
    },
    adhocMigrationSource: adhocCopySource(
      request.sourceWorkspaceId,
      request.sourceWorktreeId,
      source,
      streamVersion,
    ),
    ...(source.remoteTurnLatch !== undefined
      ? { remoteTurnLatch: source.remoteTurnLatch }
      : {}),
    ...(source.pluginSelections
      ? { pluginSelections: structuredClone(source.pluginSelections) }
      : {}),
    ...(agentArtifactCarryByTurn ? { agentArtifactCarryByTurn } : {}),
    ...(source.discovery
      ? { discovery: structuredClone(source.discovery) }
      : {}),
    ...(source.usage ? { usage: structuredClone(source.usage) } : {}),
    ...(source.agentUsage
      ? { agentUsage: structuredClone(source.agentUsage) }
      : {}),
    ...(source.turnDiffs
      ? { turnDiffs: structuredClone(source.turnDiffs) }
      : {}),
    ...(source.pendingPlanExit
      ? { pendingPlanExit: structuredClone(source.pendingPlanExit) }
      : {}),
    ...(source.trackedPlanId ? { trackedPlanId: source.trackedPlanId } : {}),
    ...(source.trackedPlanSource
      ? { trackedPlanSource: source.trackedPlanSource }
      : {}),
    ...(source.trackedPlanReviewStatus
      ? { trackedPlanReviewStatus: source.trackedPlanReviewStatus }
      : {}),
    ...(source.hasOutstandingProposal !== undefined
      ? { hasOutstandingProposal: source.hasOutstandingProposal }
      : {}),
    ...(source.latestRevisionNumber !== undefined
      ? { latestRevisionNumber: source.latestRevisionNumber }
      : {}),
    ...(selectedRepoId ? { selectedRepoId } : {}),
    pendingSystemInstructions: withChatAddressChangedInstruction(
      undefined,
      agentChatAddress(
        request.destinationWorkspaceId,
        request.destinationWorktreeId,
        id,
      ),
      agentChatAddress(
        request.sourceWorkspaceId,
        request.sourceWorktreeId,
        source.id,
      ),
    ),
  };
  if (providerType === 'opencode') prepareOpenCodeVisibleFork(cloned);
  return stripPendingBind(cloned);
}

function migrationSourceKey(tab: PersistedChatTab): string | null {
  if (tab.kind === 'file' || !tab.adhocMigrationSource) return null;
  return `${tab.adhocMigrationSource.projectId}/${tab.adhocMigrationSource.worktreeId}/${tab.adhocMigrationSource.tabId}`;
}

function copiesOf(
  destination: readonly PersistedChatTab[],
  migrated: readonly PersistedChatTab[],
  changed: ReadonlySet<string>,
): { current: Map<string, string>; older: PersistedChatTab[] } {
  const lastMessageIds = new Map(
    migrated.map((tab) => [
      migrationSourceKey(tab),
      tab.forkedFrom?.atMessageId,
    ]),
  );
  const current = new Map<string, string>();
  const older: PersistedChatTab[] = [];
  for (const tab of destination) {
    const key = migrationSourceKey(tab);
    if (key === null || !lastMessageIds.has(key)) continue;
    const lastMessageId = lastMessageIds.get(key);
    if (
      !changed.has(tab.id) &&
      (tab.forkedFrom === undefined ||
        lastMessageId === undefined ||
        tab.forkedFrom.atMessageId === lastMessageId)
    )
      current.set(key, tab.id);
    else older.push(tab);
  }
  return { current, older };
}

function supersededCopyIds(
  file: ChatTabsFile,
  protectedCopies: ReadonlySet<string>,
  migrated: readonly PersistedChatTab[],
  changed: ReadonlySet<string>,
): Map<string, string> {
  const { current, older } = copiesOf(file.tabs, migrated, changed);
  const replacements = new Map<string, string>();
  for (const tab of older) {
    const replacement = current.get(migrationSourceKey(tab) ?? '');
    if (
      replacement !== undefined &&
      isUnchangedAdhocCopy(tab, file, protectedCopies)
    )
      replacements.set(tab.id, replacement);
  }
  return replacements;
}

async function removeTabs(
  deps: Pick<AdhocMigrateTabsDependencies, 'readTabs' | 'replaceTabs'>,
  request: ChatAdhocMigrateTabsRequest,
  undo: boolean,
  pick: (
    file: ChatTabsFile,
    protectedCopies: ReadonlySet<string>,
  ) => ReadonlyMap<string, string | undefined>,
): Promise<ChatTabsFile> {
  const {
    destinationWorkspaceId: projectId,
    destinationWorktreeId: worktreeId,
  } = request;
  const removal = {
    source: {
      projectId: request.sourceWorkspaceId,
      worktreeId: request.sourceWorktreeId,
    },
    undo,
  };
  const protectedCopies = new Set<string>();
  const latest = await deps.readTabs(projectId, worktreeId, {
    adhocMigration: { protectedCopies, removal },
  });
  const replacements = pick(latest, protectedCopies);
  const removedTabIds = [...replacements.keys()];
  if (removedTabIds.length === 0) return latest;
  const kept = latest.tabs.filter(({ id }) => !removedTabIds.includes(id));
  const tabs = relabelPersistedFileTabs(kept);
  const activeTabId = kept.some(({ id }) => id === latest.activeTabId)
    ? latest.activeTabId
    : (replacements.get(latest.activeTabId) ?? kept[0]?.id);
  const remembered = latest.lastActiveEditableChatId;
  const lastActiveEditableChatId =
    remembered && replacements.has(remembered)
      ? replacedEditableChat(remembered, replacements, kept)
      : remembered;
  return deps.replaceTabs(
    projectId,
    worktreeId,
    {
      ...latest,
      tabs,
      activeTabId: activeTabId ?? '',
      lastActiveEditableChatId,
    },
    {
      expectedRevision: latest.revision,
      protectAdhocCopies: removal,
      changedTabIds: tabs
        .filter((tab, index) => tab !== kept[index])
        .map(({ id }) => id),
      removedTabIds,
      ...(activeTabId === undefined ? {} : { activeTabId }),
    },
  );
}

export async function undoAdhocMigrateWorktreeTabs(
  request: ChatAdhocMigrateTabsRequest,
  undoTabIds: readonly string[],
  dependencies: Partial<AdhocMigrateTabsDependencies> = {},
): Promise<readonly string[]> {
  const fromSource = ({
    adhocMigrationSource: from,
    kind,
  }: PersistedChatTab): boolean =>
    kind !== 'file' &&
    from?.projectId === request.sourceWorkspaceId &&
    from.worktreeId === request.sourceWorktreeId;
  const remaining = await removeTabs(
    { ...DEFAULT_DEPENDENCIES, ...dependencies },
    request,
    true,
    (file, protectedCopies) => {
      const { tabs } = file;
      const isUnusedCopy = (tab: PersistedChatTab): boolean =>
        isUnchangedAdhocCopy(tab, file, protectedCopies);
      const removed = [
        ...tabs
          .filter(fromSource)
          .filter(isUnusedCopy)
          .map(({ id }) => id),
        ...tabs
          .filter(({ kind, id }) => kind === 'file' && undoTabIds.includes(id))
          .map(({ id }) => id),
      ];
      return new Map(removed.map((id) => [id, undefined]));
    },
  );
  return remaining.tabs.filter(fromSource).map(({ id }) => id);
}

export async function adhocMigrateWorktreeTabs(
  request: ChatAdhocMigrateTabsRequest,
  dependencies: Partial<AdhocMigrateTabsDependencies> = {},
): Promise<ChatAdhocMigrateTabsResponse> {
  const worktrees = await readWorkspaceWorktrees(
    request.destinationWorkspaceId,
    { persistRemovalCleanup: false },
  );
  const destination = worktrees.find(
    (worktree) => worktree.uuid === request.destinationWorktreeId,
  );
  const transition = destination?.adhocTransitionSource;
  const joined = transition?.joinedWorktreeMigration;
  const sourceKeys =
    transition?.sourceWorkspaceId === request.sourceWorkspaceId &&
    transition.sourceWorktreeId === request.sourceWorktreeId
      ? transition.sourceKeys
      : joined?.workspaceId === request.sourceWorkspaceId &&
          joined.worktreeId === request.sourceWorktreeId
        ? joined.sourceKeys
        : undefined;
  const capturedSource =
    sourceKeys?.workspaceId === request.sourceWorkspaceId &&
    sourceKeys.worktreeId === request.sourceWorktreeId
      ? sourceKeys
      : undefined;
  const capturedDestination = destination
    ? captureWorktreeKeys(request.destinationWorkspaceId, destination)
    : undefined;
  return runWithCapturedWorktreeKeys(capturedSource, () =>
    runWithCapturedWorktreeKeys(capturedDestination, () =>
      migrateWorktreeTabs(request, dependencies),
    ),
  );
}

async function migrateWorktreeTabs(
  request: ChatAdhocMigrateTabsRequest,
  dependencies: Partial<AdhocMigrateTabsDependencies>,
): Promise<ChatAdhocMigrateTabsResponse> {
  const deps = { ...DEFAULT_DEPENDENCIES, ...dependencies };
  const sourceStreams = new Map<string, string>();
  const source = await deps.readTabs(
    request.sourceWorkspaceId,
    request.sourceWorktreeId,
    {
      adhocMigration: {
        sourceStreams,
        destination: {
          projectId: request.destinationWorkspaceId,
          worktreeId: request.destinationWorktreeId,
        },
      },
    },
  );
  if (source.tabs.length === 0) {
    return { migratedTabIds: [] };
  }

  const { isRegistryPrimaryChat, PrimaryChatProtectedError } =
    await import('../bots/primary-chat');
  if (
    source.tabs.some(
      (tab) =>
        tab.role === 'primary' ||
        isRegistryPrimaryChat(
          request.sourceWorkspaceId,
          request.sourceWorktreeId,
          tab.id,
        ),
    )
  )
    throw new PrimaryChatProtectedError('move');

  const rewrites = [...request.filePathRewrites].sort(
    (a, b) => b.fromRoot.length - a.fromRoot.length,
  );

  const createdAt = deps.now().toISOString();
  const idMap = new Map<string, string>();
  let migratedTabs: PersistedChatTab[] = [];
  const codexForks: Array<{
    tab: PersistedChatTab;
    sourceTab: PersistedChatTab;
  }> = [];

  for (const sourceTab of source.tabs) {
    if (sourceTab.kind === 'file') {
      if (!sourceTab.filePath) continue;
      const nextPath = rewriteFilePathForMigration(
        sourceTab.filePath,
        rewrites,
      );
      if (nextPath === null) continue;
      const clonedFile: PersistedChatTab = {
        ...structuredClone(sourceTab),
        id: deps.nextId(),
        filePath: nextPath,
        description: nextPath,
        title: nextPath,
        messages: [],
      };
      delete clonedFile.role;
      idMap.set(sourceTab.id, clonedFile.id);
      migratedTabs.push(clonedFile);
      continue;
    }

    const remappedSelectedRepoId =
      sourceTab.selectedRepoId !== undefined
        ? (request.selectedRepoIdRewrites[sourceTab.selectedRepoId] ??
          sourceTab.selectedRepoId)
        : request.sourceRootRepoIdRewrite;
    const cloned = cloneChatTabForMigration(
      sourceTab,
      deps.nextId(),
      createdAt,
      request,
      remappedSelectedRepoId,
      sourceStreams.get(sourceTab.id),
    );
    idMap.set(sourceTab.id, cloned.id);
    migratedTabs.push(cloned);
    if (
      (sourceTab.providerType ??
        (sourceTab.model ? getProviderForModel(sourceTab.model) : 'claude')) ===
        'codex' &&
      sourceTab.sdkSessionId
    ) {
      codexForks.push({ tab: cloned, sourceTab });
    }
  }

  const destination = await deps.readTabs(
    request.destinationWorkspaceId,
    request.destinationWorktreeId,
  );
  const existingTabIds = new Set(destination.tabs.map((tab) => tab.id));
  const existingFilePaths = new Set(
    destination.tabs.flatMap((tab) =>
      tab.kind === 'file' && tab.filePath ? [tab.filePath] : [],
    ),
  );
  const changed = changedAdhocCopies(
    {
      projectId: request.sourceWorkspaceId,
      worktreeId: request.sourceWorktreeId,
    },
    source.tabs,
    destination.tabs,
    sourceStreams,
  );
  const allMigrated = migratedTabs;
  const { current: existingMigrationSources, older } = copiesOf(
    destination.tabs,
    allMigrated,
    changed,
  );
  const removeSuperseded = async (): Promise<void> => {
    if (older.length > 0)
      await removeTabs(deps, request, false, (file, protectedCopies) =>
        supersededCopyIds(file, protectedCopies, allMigrated, changed),
      );
  };
  migratedTabs = migratedTabs.filter((tab) => {
    if (existingTabIds.has(tab.id)) return false;
    if (tab.kind === 'file' && tab.filePath) {
      return !existingFilePaths.has(tab.filePath);
    }
    if (tab.kind !== 'file' && tab.adhocMigrationSource) {
      return !existingMigrationSources.has(migrationSourceKey(tab) ?? '');
    }
    return true;
  });
  if (migratedTabs.length === 0) {
    await removeSuperseded();
    return { migratedTabIds: [] };
  }

  const appendedIds = new Set(migratedTabs.map((tab) => tab.id));
  await Promise.all(
    codexForks
      .filter((fork) => appendedIds.has(fork.tab.id))
      .map(async ({ tab, sourceTab }): Promise<void> => {
        if (!sourceTab.sdkSessionId) return;
        try {
          tab.sdkSessionId = await deps.forkCodexThread({
            projectId: request.destinationWorkspaceId,
            worktreeId: request.destinationWorktreeId,
            chatId: tab.id,
            ...(tab.selectedRepoId
              ? { selectedRepoId: tab.selectedRepoId }
              : {}),
            sourceThreadId: sourceTab.sdkSessionId,
            ...(tab.modelConfig ? { modelConfig: tab.modelConfig } : {}),
            codexFastModeEnabled: tab.codexFastModeEnabled,
          });
        } catch {
          delete tab.sdkSessionId;
        }
      }),
  );

  const migratedActiveTabId = source.activeTabId
    ? idMap.get(source.activeTabId)
    : undefined;
  const copyingTranscripts = source.tabs.some((tab) => tab.transcript);
  for (const tab of migratedTabs) markAdhocCopy(tab, copyingTranscripts);
  if (copyingTranscripts) {
    const activeTabId =
      destination.activeTabId || migratedActiveTabId || migratedTabs[0].id;
    await deps.copyTabs(
      request,
      {
        version: 1,
        tabs: migratedTabs,
        activeTabId,
        lastActiveEditableChatId: destination.lastActiveEditableChatId,
      },
      Object.fromEntries(
        Array.from(idMap.entries())
          .filter(([, to]) => migratedTabs.some((tab) => tab.id === to))
          .map(([from, to]) => [to, from]),
      ),
    );
    await deps.updateTabs(
      request.destinationWorkspaceId,
      request.destinationWorktreeId,
      (latest) => ({
        ...latest,
        tabs: relabelPersistedFileTabs(latest.tabs),
      }),
    );
    await removeSuperseded();
    return { migratedTabIds: migratedTabs.map((tab) => tab.id) };
  }
  let committedTabIds: string[] = [];
  await deps.updateTabs(
    request.destinationWorkspaceId,
    request.destinationWorktreeId,
    (latestDestination) => {
      const { current: latestSources } = copiesOf(
        latestDestination.tabs,
        allMigrated,
        changed,
      );
      const latestFilePaths = new Set(
        latestDestination.tabs.flatMap((tab) =>
          tab.kind === 'file' && tab.filePath ? [tab.filePath] : [],
        ),
      );
      const tabsToAdd = migratedTabs.filter((tab) => {
        if (tab.kind === 'file' && tab.filePath) {
          return !latestFilePaths.has(tab.filePath);
        }
        if (tab.adhocMigrationSource) {
          return !latestSources.has(migrationSourceKey(tab) ?? '');
        }
        return true;
      });
      committedTabIds = tabsToAdd.map(({ id }) => id);
      const mergedTabs = relabelPersistedFileTabs([
        ...latestDestination.tabs,
        ...tabsToAdd,
      ]);
      const activeTabId =
        [
          latestDestination.activeTabId,
          migratedActiveTabId,
          tabsToAdd[tabsToAdd.length - 1]?.id,
          mergedTabs[0]?.id,
        ].find(
          (candidateId) =>
            candidateId !== undefined &&
            candidateId !== '' &&
            mergedTabs.some((tab) => tab.id === candidateId),
        ) ?? '';
      return {
        version: 1,
        tabs: mergedTabs,
        activeTabId,
        ...(latestDestination.lastActiveEditableChatId &&
        mergedTabs.some(
          (tab) => tab.id === latestDestination.lastActiveEditableChatId,
        )
          ? {
              lastActiveEditableChatId:
                latestDestination.lastActiveEditableChatId,
            }
          : {}),
        ...((latestDestination.lastActiveChatProvider ??
        source.lastActiveChatProvider)
          ? {
              lastActiveChatProvider:
                latestDestination.lastActiveChatProvider ??
                source.lastActiveChatProvider,
            }
          : {}),
        ...(latestDestination.pendingQuestions
          ? { pendingQuestions: latestDestination.pendingQuestions }
          : {}),
      };
    },
  );
  await removeSuperseded();
  return { migratedTabIds: committedTabIds };
}
