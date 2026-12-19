import {
  isWorkflowChatScope,
  WorkflowChatScopeAccessError,
} from '../pipeline-editor/workflow-scope-access';
import { stripPendingBind } from './remote-turn-pending-bind';
import { keepRemoteSeedFields } from './remote-seed-tab-fields';
import { clearTruncatedForkUsage } from './historical-fork-usage';
import { prepareOpenCodeVisibleFork } from '@canopy/desktop-shared/lib/opencode-fork-context';
import type { ModelHarness } from '@canopy/execution-engine/model-harnesses';
import { randomUUID } from 'node:crypto';
import { isAbsolute, join, relative, sep } from 'node:path';
import {
  getExecutionHarnessForModel,
  getModelSource,
  type ChatTabsFile,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  forkPanelLayoutForTabs,
  type ForkedPanelTabBinding,
} from '@canopy/desktop-shared/panels/fork-layout';
import type { SerializablePanelLayoutFile } from '@canopy/protocol/panels';
import { forkCodexThreadByIdViaOneShot } from '@canopy/core-runtime/node/agent/providers/codex';
import { settlePersistedForkMessages } from './persisted-chat-settle';
import { withWorktreeRelocationInstruction } from '@canopy/desktop-shared/lib/pending-system-instructions';
import { withChatAddressChangedInstruction } from '@canopy/desktop-shared/lib/chat-address-prompt';
import { agentChatAddress } from './agent-chat-address';
import { panelLayoutPersistenceStore } from '../panels/persistence';
import { readChatTabsFile } from './chat-tabs-reader';
import {
  readMcpServersBefore,
  saveReturningChats,
} from './inherited-plugin-defaults-normalization';
import { getChatStateService } from '../services/chat-state-service';
import { resolveWorktreeCwd } from './resolve-worktree';
import { getCurrentBranch } from './git';
import { resolvePersistedApprovalMode } from './approval-mode-resolution';
import {
  clampToLiveApprovalMode,
  getPendingApprovalMode,
  isApprovalModeDowngrade,
} from '../approvals/live-approval-modes';

export interface ForkOpenWorktreeTabsRequest {
  projectId: string;
  sourceWorktreeId: string;
  destinationWorktreeId: string;
  /**
   * Fork the persisted panel layout alongside the tabs (Portal path). The
   * desktop renderer passes false and forks its own live layout, which can be
   * ahead of the persisted one.
   */
  forkPanelLayout?: boolean;
  selectedTab?: {
    sourceTabId: string;
    destinationTab: PersistedChatTab;
    throughMessageId?: string;
  };
  /** The selected tab comes from another computer (CAN-8896). */
  remoteCaller?: boolean;
}

interface ForkOpenWorktreeTabsDependencies {
  readTabs: typeof readChatTabsFile;
  writeTabs: (
    projectId: string,
    worktreeId: string,
    data: ChatTabsFile,
    beforePublish?: () => void,
    preparePublish?: () => Promise<void>,
  ) => Promise<void>;
  copyTabs: (
    request: ForkOpenWorktreeTabsRequest,
    data: ChatTabsFile,
    sourceChatIds: Readonly<Record<string, string>>,
    throughMessageIds?: Readonly<Record<string, string>>,
    beforePublish?: () => void,
    preparePublish?: () => Promise<void>,
  ) => Promise<void>;
  resolveCwd: typeof resolveWorktreeCwd;
  getCurrentBranch: typeof getCurrentBranch;
  forkCodexThread: typeof forkCodexThreadByIdViaOneShot;
  nextId: () => string;
  now: () => Date;
  loadPanelLayout: (projectId: string, worktreeId: string) => unknown;
  savePanelLayout: (
    projectId: string,
    worktreeId: string,
    layout: SerializablePanelLayoutFile,
  ) => void | Promise<void>;
  nextAuxWindowId: () => string;
}

const DEFAULT_DEPENDENCIES: ForkOpenWorktreeTabsDependencies = {
  readTabs: readChatTabsFile,
  writeTabs: async (
    projectId,
    worktreeId,
    data,
    beforePublish,
    preparePublish,
  ) => {
    await getChatStateService().replaceCompatibilityTabs(
      { projectId, worktreeId },
      data,
      { authoritative: true, beforePublish, preparePublish },
    );
  },
  copyTabs: async (
    request,
    data,
    sourceChatIds,
    throughMessageIds,
    beforePublish,
    preparePublish,
  ) =>
    getChatStateService().copyStorageChats(
      { projectId: request.projectId, worktreeId: request.sourceWorktreeId },
      {
        projectId: request.projectId,
        worktreeId: request.destinationWorktreeId,
      },
      data,
      { version: 1, archived: [] },
      sourceChatIds,
      undefined,
      throughMessageIds,
      beforePublish,
      preparePublish,
      'fork',
    ),
  resolveCwd: resolveWorktreeCwd,
  getCurrentBranch,
  forkCodexThread: forkCodexThreadByIdViaOneShot,
  nextId: () => `chat-${randomUUID()}`,
  now: () => new Date(),
  loadPanelLayout: (projectId, worktreeId) =>
    panelLayoutPersistenceStore.loadWorktreeLayout(projectId, worktreeId),
  savePanelLayout: (projectId, worktreeId, layout) =>
    panelLayoutPersistenceStore.saveWorktreeLayout(
      projectId,
      worktreeId,
      layout,
    ),
  nextAuxWindowId: () => `aux-${randomUUID()}`,
};

function rewriteFilePath(
  filePath: string,
  sourceRoot: string,
  destinationRoot: string,
): string | null {
  const relativePath = relative(sourceRoot, filePath);
  if (
    relativePath === '..' ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath)
  ) {
    return null;
  }
  return relativePath === ''
    ? destinationRoot
    : join(destinationRoot, relativePath);
}

function stripForkLifecycleState(
  tab: PersistedChatTab,
  options: { stripApprovalState?: boolean } = {},
): void {
  delete tab.role;
  if (resolvePersistedTabHarness(tab) === 'opencode') {
    prepareOpenCodeVisibleFork(tab);
    delete tab.pendingSystemInstructions;
  }
  // A fork inherits transcript/configuration but none of the source tab's
  // delivery, sharing, archive, attention, or error-banner lifecycle.
  delete tab.customTitle;
  delete tab.automaticTitleState;
  delete tab.mcpActivation;
  delete tab.claudeConnectorAvailability;
  delete tab.newChatStartedWatcherFiredAt;
  delete tab.adhocMigrationSource;
  delete tab.sharedRun;
  delete tab.pendingRevertAttachmentPath;
  delete tab.scheduledSendDraft;
  delete tab.readOnly;
  delete tab.staleSessionDetected;
  delete tab.llmProviderUsageLimitBanner;
  delete tab.dismissedLlmProviderUsageLimitBannerKey;
  delete tab.attentionDismissedAt;
  delete tab.autoArchive;
  delete tab.unread;
  delete tab.unreadMarkedManually;
  delete tab.markerRevision;
  delete tab.codexReconstructionSeedId;
  delete tab.claudeTerminal;
  // The source chat's parked provider sessions stay its own (CAN-6445).
  delete tab.providerSessions;
  if (options.stripApprovalState) {
    delete tab.approvalMode;
    delete tab.sessionApprovalRules;
  }
}

export function clonePersistedWorktreeTab(
  source: PersistedChatTab,
  request: ForkOpenWorktreeTabsRequest,
  sourceRoot: string,
  destinationRoot: string,
  id: string,
  createdAt: string,
): PersistedChatTab | null {
  if (source.kind === 'file') {
    if (!source.filePath) return null;
    const filePath =
      rewriteFilePath(source.filePath, sourceRoot, destinationRoot) ??
      source.filePath;
    const cloned: PersistedChatTab = {
      // The source turn's pending bind isn't the fork's (CAN-8423).
      ...stripPendingBind(structuredClone(source)),
      id,
      filePath,
      description: filePath,
      createdAt,
      messages: [],
    };
    delete cloned.role;
    return cloned;
  }

  const cloned: PersistedChatTab = {
    // The source turn's pending bind isn't the fork's; the fork keeps the
    // latch until a turn of its own clears it (CAN-8423).
    ...stripPendingBind(structuredClone(source)),
    id,
    createdAt,
    // Settle a snapshot cloned out of a still-streaming source so the fork is
    // an idle, independently editable record while the original turn runs on.
    messages: source.transcript
      ? []
      : settlePersistedForkMessages(
          structuredClone(source.messages),
          Date.now(),
        ),
    newChatStartedWatcherPending: true,
    forkedFrom: {
      projectId: request.projectId,
      worktreeId: request.sourceWorktreeId,
      chatId: source.id,
      ...((source.transcript?.messageCount ?? source.messages.length) > 0
        ? {
            atMessageId: source.transcript
              ? source.transcript.lastMessageId
              : source.messages[source.messages.length - 1]?.id,
          }
        : {}),
    },
  };

  stripForkLifecycleState(cloned);

  const sourceHarness = resolvePersistedTabHarness(source);
  if (sourceHarness === 'claude' && source.sdkSessionId) {
    cloned.sdkSessionId = source.sdkSessionId;
    cloned.claudeForkSessionOnNextSend = true;
    if (cloned.forkedFrom) {
      cloned.forkedFrom.resumePointRequired = true;
    }
  } else {
    delete cloned.sdkSessionId;
    delete cloned.claudeForkSessionOnNextSend;
    if (
      sourceHarness === 'claude' &&
      source.forkedFrom?.modelContext === 'fresh' &&
      cloned.forkedFrom
    ) {
      cloned.forkedFrom.modelContext = 'fresh';
    }
  }
  return cloned;
}

function resolvePersistedTabHarness(source: PersistedChatTab): ModelHarness {
  return (
    source.executionHarness ??
    (source.model ? getExecutionHarnessForModel(source.model) : undefined) ??
    (source.providerType === 'opencode'
      ? 'opencode'
      : source.providerType === 'copilot'
        ? 'copilot'
        : source.providerType === 'cursor'
          ? 'cursor'
          : source.providerType === 'codex'
            ? 'codex'
            : 'claude')
  );
}

/**
 * Persist live tabs from a source worktree as independent forks in a newly
 * created sibling worktree, then copy its panel layout with the new tab ids.
 * Chat archives are stored separately and are never read by this helper, so
 * they remain attached only to the source worktree.
 */
export async function forkOpenWorktreeTabs(
  request: ForkOpenWorktreeTabsRequest,
  dependencies: Partial<ForkOpenWorktreeTabsDependencies> = {},
): Promise<ReadonlyMap<string, ForkedPanelTabBinding>> {
  if (
    isWorkflowChatScope(request.projectId, request.sourceWorktreeId) ||
    isWorkflowChatScope(request.projectId, request.destinationWorktreeId)
  ) {
    throw new WorkflowChatScopeAccessError();
  }
  const deps = { ...DEFAULT_DEPENDENCIES, ...dependencies };
  return forkOpenWorktreeTabsLocked(request, deps);
}

export class SourceApprovalChangedDuringBranchError extends Error {
  public constructor() {
    super('Source approval mode became more restrictive while branching');
    this.name = 'SourceApprovalChangedDuringBranchError';
  }
}

async function forkOpenWorktreeTabsLocked(
  request: ForkOpenWorktreeTabsRequest,
  deps: ForkOpenWorktreeTabsDependencies,
): Promise<ReadonlyMap<string, ForkedPanelTabBinding>> {
  // Before the source: the defaults its chats ran under (CAN-7661).
  const before = await readMcpServersBefore(request.projectId);
  const source = await deps.readTabs(
    request.projectId,
    request.sourceWorktreeId,
  );
  const sourceTabs = request.selectedTab
    ? source.tabs.filter((tab) => tab.id === request.selectedTab?.sourceTabId)
    : source.tabs;
  if (sourceTabs.length === 0) return new Map();

  const { isRegistryPrimaryChat, PrimaryChatProtectedError } =
    await import('../bots/primary-chat');
  if (
    sourceTabs.some(
      (tab) =>
        tab.role === 'primary' ||
        isRegistryPrimaryChat(
          request.projectId,
          request.sourceWorktreeId,
          tab.id,
        ),
    )
  )
    throw new PrimaryChatProtectedError('fork');

  const sourceRoot = deps.resolveCwd(
    request.projectId,
    request.sourceWorktreeId,
  );
  const destinationRoot = deps.resolveCwd(
    request.projectId,
    request.destinationWorktreeId,
  );
  const createdAt = deps.now().toISOString();
  const idMap = new Map<string, string>();
  const tabBindings = new Map<string, ForkedPanelTabBinding>();
  const clonedTabs: PersistedChatTab[] = [];
  let selectedCopiedApprovalMode: PersistedChatTab['approvalMode'];
  let selectedDefaultApprovalMode: PersistedChatTab['approvalMode'];
  let selectedApprovalWasDefaultDerived = false;
  // Resolve each source repository once even when many open chats share it.
  const sourceBranches = new Map<string, Promise<string | undefined>>();

  for (const sourceTab of sourceTabs) {
    const selected = request.selectedTab;
    const id = selected?.destinationTab.id ?? deps.nextId();
    const base = clonePersistedWorktreeTab(
      sourceTab,
      request,
      sourceRoot,
      destinationRoot,
      id,
      createdAt,
    );
    if (!base) continue;
    // Another computer chooses only settings: lineage, the session fork,
    // instructions and plan state stay this computer's copy (CAN-8896).
    const remote = request.remoteCaller === true;
    const truncated =
      remote &&
      selected?.throughMessageId !== undefined &&
      selected.throughMessageId !== base.forkedFrom?.atMessageId;
    const callerTab = selected
      ? stripPendingBind(structuredClone(selected.destinationTab))
      : undefined;
    const cloned =
      callerTab && sourceTab.kind !== 'file'
        ? {
            ...base,
            ...(remote ? keepRemoteSeedFields(callerTab) : callerTab),
            id,
            messages: [],
          }
        : base;
    // The window copied the source's plugins before it made the worktree,
    // so they can be older than this read. Another computer chooses them.
    if (callerTab && !remote) {
      cloned.pluginSelections = base.pluginSelections;
      cloned.disabledGlobalPluginSelections =
        base.disabledGlobalPluginSelections;
      cloned.inheritedPluginDefaultsVersion =
        base.inheritedPluginDefaultsVersion;
    }
    if (selected && sourceTab.kind !== 'file') {
      if (resolvePersistedTabHarness(sourceTab) === 'opencode') {
        // Native IDs belong to the source profile; ordinary branches seed text.
        delete cloned.sdkSessionId;
        delete cloned.claudeForkSessionOnNextSend;
        cloned.forkedFrom = {
          projectId: request.projectId,
          worktreeId: request.sourceWorktreeId,
          chatId: sourceTab.id,
          atMessageId:
            selected.throughMessageId ?? base.forkedFrom?.atMessageId,
        };
      }
      // Optional session fields are omitted from renderer persistence when the
      // selected branch must start fresh. A spread cannot clear the base
      // clone's carried source session, so honor that omission explicitly.
      if (remote) {
        if (cloned.forkedFrom && selected.throughMessageId)
          cloned.forkedFrom.atMessageId = selected.throughMessageId;
        // A branch moved to another harness can't keep the source's harness
        // pin: the caller's new model or provider decides it, and a selected
        // OpenCode provider wins as it does when the session starts.
        const chosen = { ...cloned };
        delete chosen.executionHarness;
        delete chosen.executionHarnessExplicitlyChosen;
        const sourceHarness = resolvePersistedTabHarness(sourceTab);
        const chosenHarness =
          cloned.providerType === 'opencode'
            ? 'opencode'
            : resolvePersistedTabHarness(chosen);
        const providerChanged = cloned.providerType !== sourceTab.providerType;
        const harnessChanged =
          (providerChanged || cloned.model !== sourceTab.model) &&
          chosenHarness !== sourceHarness;
        if (harnessChanged) {
          delete cloned.executionHarness;
          delete cloned.executionHarnessExplicitlyChosen;
        }
        // The session resumes only for the same provider and model source,
        // so a local model's conversation never reaches a hosted one.
        if (
          harnessChanged ||
          providerChanged ||
          (cloned.model && sourceTab.model
            ? getModelSource(cloned.model) !== getModelSource(sourceTab.model)
            : cloned.model !== sourceTab.model)
        ) {
          delete cloned.sdkSessionId;
          delete cloned.claudeForkSessionOnNextSend;
          if (cloned.forkedFrom) {
            delete cloned.forkedFrom.resumePointRequired;
            cloned.forkedFrom.modelContext = 'fresh';
          }
        }
        if (truncated) {
          // As does usage from the replies it excludes.
          clearTruncatedForkUsage(cloned.usage);
          // A pending plan can belong to a dropped turn, as in branchTab.
          for (const key of [
            'pendingPlanExit',
            'pendingPlanExitRequestId',
            'trackedPlanId',
            'trackedPlanSource',
            'trackedPlanReviewStatus',
            'hasOutstandingProposal',
          ] as const)
            delete cloned[key];
          if (
            resolvePersistedTabHarness(sourceTab) === 'claude' &&
            !cloned.sdkSessionId &&
            cloned.forkedFrom
          )
            cloned.forkedFrom.modelContext = 'fresh';
        }
      } else if (!selected.destinationTab.sdkSessionId) {
        delete cloned.sdkSessionId;
        delete cloned.claudeForkSessionOnNextSend;
      }
      // The selected branch metadata crosses the renderer-to-main trust
      // boundary. Strip host-owned approval state and re-apply the same
      // lifecycle reset after the renderer metadata merge so it cannot
      // restore fields removed from the source snapshot above.
      stripForkLifecycleState(cloned, { stripApprovalState: true });
      // Put the trusted mode in the same destination commit as the transcript.
      // A publish-boundary guard below rejects the commit if the source becomes
      // more restrictive while the potentially long payload copy is prepared.
      cloned.approvalMode =
        clampToLiveApprovalMode(
          request.projectId,
          request.sourceWorktreeId,
          sourceTab.id,
          await resolvePersistedApprovalMode(
            request.projectId,
            request.sourceWorktreeId,
            sourceTab.approvalMode,
          ),
        ) ?? 'ask';
      selectedCopiedApprovalMode = cloned.approvalMode;
      selectedDefaultApprovalMode = cloned.approvalMode;
      selectedApprovalWasDefaultDerived = sourceTab.approvalMode === undefined;
      cloned.newChatStartedWatcherPending = true;
    }
    if (
      sourceTab.kind !== 'file' &&
      (!selected ||
        remote ||
        resolvePersistedTabHarness(sourceTab) === 'opencode')
    ) {
      const sourceCwd = deps.resolveCwd(
        request.projectId,
        request.sourceWorktreeId,
        sourceTab.selectedRepoId,
      );
      let sourceBranch = sourceBranches.get(sourceCwd);
      if (!sourceBranch) {
        sourceBranch = deps.getCurrentBranch(sourceCwd).catch(() => undefined);
        sourceBranches.set(sourceCwd, sourceBranch);
      }
      cloned.pendingSystemInstructions = withWorktreeRelocationInstruction(
        resolvePersistedTabHarness(sourceTab) !== 'opencode' &&
          !truncated &&
          sourceTab.pendingSystemInstructions
          ? structuredClone(sourceTab.pendingSystemInstructions)
          : undefined,
        sourceCwd,
        // The branch's own repository, which another computer may choose.
        deps.resolveCwd(
          request.projectId,
          request.destinationWorktreeId,
          cloned.selectedRepoId,
        ),
        {
          sourceBranch: await sourceBranch,
          // Compared as checkouts, so an omitted repository and the
          // workspace root's id are the same repository.
          ...(deps.resolveCwd(
            request.projectId,
            request.destinationWorktreeId,
            cloned.selectedRepoId,
          ) !==
          deps.resolveCwd(
            request.projectId,
            request.destinationWorktreeId,
            sourceTab.selectedRepoId,
          )
            ? { otherRepository: true as const }
            : {}),
        },
      );
    }
    if (sourceTab.kind !== 'file') {
      cloned.pendingSystemInstructions = withChatAddressChangedInstruction(
        cloned.pendingSystemInstructions,
        agentChatAddress(request.projectId, request.destinationWorktreeId, id),
        agentChatAddress(
          request.projectId,
          request.sourceWorktreeId,
          sourceTab.id,
        ),
      );
    }
    idMap.set(sourceTab.id, id);
    tabBindings.set(sourceTab.id, {
      destinationTabId: id,
      ...(cloned.kind === 'file' && cloned.filePath
        ? { destinationFilePath: cloned.filePath }
        : {}),
    });

    if (
      sourceTab.kind !== 'file' &&
      !selected &&
      resolvePersistedTabHarness(sourceTab) === 'codex' &&
      sourceTab.sdkSessionId
    ) {
      try {
        cloned.sdkSessionId = await deps.forkCodexThread({
          cwd: deps.resolveCwd(
            request.projectId,
            request.destinationWorktreeId,
            sourceTab.selectedRepoId,
          ),
          projectId: request.projectId,
          worktreeId: request.destinationWorktreeId,
          chatId: id,
          sourceThreadId: sourceTab.sdkSessionId,
          sourceProjectId: request.projectId,
          sourceWorktreeId: request.sourceWorktreeId,
          sourceChatId: sourceTab.id,
          ...(sourceTab.pluginSelections
            ? { pluginSelections: sourceTab.pluginSelections }
            : {}),
          ...(sourceTab.modelConfig
            ? { modelConfig: sourceTab.modelConfig }
            : {}),
        });
      } catch {
        // Match the renderer fork behavior: the transcript still transfers,
        // and the destination starts a fresh Codex thread on its next turn.
        delete cloned.sdkSessionId;
      }
    }
    clonedTabs.push(cloned);
  }

  if (clonedTabs.length === 0) return tabBindings;
  const lastActiveEditableChatId = source.lastActiveEditableChatId
    ? idMap.get(source.lastActiveEditableChatId)
    : undefined;
  const destination: ChatTabsFile = {
    version: 1,
    tabs: clonedTabs,
    activeTabId: idMap.get(source.activeTabId) ?? clonedTabs[0]?.id ?? '',
    ...(lastActiveEditableChatId ? { lastActiveEditableChatId } : {}),
    ...(source.lastActiveChatProvider
      ? { lastActiveChatProvider: source.lastActiveChatProvider }
      : {}),
  };
  const assertSelectedApprovalModeStillAllowed = (): void => {
    const selected = request.selectedTab;
    const copiedMode = selectedCopiedApprovalMode;
    if (!selected || !copiedMode) return;
    // This guard runs while the storage transaction already owns both scope
    // leases. It must remain an in-memory check: re-reading canonical state or
    // entering the approval queue here would invert those locks. Restrictive
    // setters synchronously update the live registry before awaiting either.
    const liveClampedMode =
      clampToLiveApprovalMode(
        request.projectId,
        request.sourceWorktreeId,
        selected.sourceTabId,
        copiedMode,
      ) ?? 'ask';
    const pendingMode = getPendingApprovalMode(
      request.projectId,
      request.sourceWorktreeId,
      selected.sourceTabId,
    );
    const pendingClampedMode =
      pendingMode !== undefined &&
      isApprovalModeDowngrade(liveClampedMode, pendingMode)
        ? pendingMode
        : liveClampedMode;
    const latestMode =
      selectedApprovalWasDefaultDerived &&
      selectedDefaultApprovalMode !== undefined &&
      isApprovalModeDowngrade(pendingClampedMode, selectedDefaultApprovalMode)
        ? selectedDefaultApprovalMode
        : pendingClampedMode;
    if (isApprovalModeDowngrade(copiedMode, latestMode)) {
      throw new SourceApprovalChangedDuringBranchError();
    }
  };
  const refreshSelectedDefaultApprovalMode = async (): Promise<void> => {
    const selected = request.selectedTab;
    if (!selected || !selectedApprovalWasDefaultDerived) return;
    selectedDefaultApprovalMode = await resolvePersistedApprovalMode(
      request.projectId,
      request.sourceWorktreeId,
    );
  };
  await saveReturningChats(request.projectId, before, async (keep) => {
    const kept = { ...destination, tabs: destination.tabs.map(keep) };
    if (sourceTabs.some((tab) => tab.transcript)) {
      const throughMessageIds =
        request.selectedTab?.throughMessageId === undefined
          ? undefined
          : {
              [request.selectedTab.destinationTab.id]:
                request.selectedTab.throughMessageId,
            };
      await deps.copyTabs(
        request,
        kept,
        Object.fromEntries(
          Array.from(idMap.entries()).map(([from, to]) => [to, from]),
        ),
        throughMessageIds,
        assertSelectedApprovalModeStillAllowed,
        refreshSelectedDefaultApprovalMode,
      );
    } else {
      await deps.writeTabs(
        request.projectId,
        request.destinationWorktreeId,
        kept,
        assertSelectedApprovalModeStillAllowed,
        refreshSelectedDefaultApprovalMode,
      );
    }
  });

  if (request.forkPanelLayout !== false) {
    const panelLayout = forkPanelLayoutForTabs(
      await deps.loadPanelLayout(request.projectId, request.sourceWorktreeId),
      tabBindings,
      { nextAuxWindowId: deps.nextAuxWindowId },
    );
    if (panelLayout !== null) {
      await deps.savePanelLayout(
        request.projectId,
        request.destinationWorktreeId,
        panelLayout,
      );
    }
  }
  return tabBindings;
}
