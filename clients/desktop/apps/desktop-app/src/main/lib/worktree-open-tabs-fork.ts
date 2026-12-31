import {
  isWorkflowChatScope,
  WorkflowChatScopeAccessError,
} from '../pipeline-editor/workflow-scope-access';
import {
  type CopiedChatTab,
  stripPendingBind,
} from './remote-turn-pending-bind';
import { keepRemoteSeedFields } from './remote-seed-tab-fields';
import { clearTruncatedForkUsage } from './historical-fork-usage';
import { prepareOpenCodeVisibleFork } from '@canopy/desktop-shared/lib/opencode-fork-context';
import type { ModelHarness } from '@canopy/execution-engine/model-harnesses';
import { randomUUID } from 'node:crypto';
import { isAbsolute, join, relative, sep } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  CoreChatTabsForkWorktreeModelConfigSchema,
  CoreChatTabsForkWorktreePluginTombstonesSchema,
  CoreWorkspacePluginSelectionsSchema,
  type CoreChatTabsForkWorktreeParams,
  type CoreChatTabsForkWorktreeResult,
} from '@canopy/protocol/canopy-core';
import {
  getExecutionHarnessForModel,
  getModelSource,
  type ApprovalMode,
  type ChatTabsFile,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  forkWorktreeTabsOnDaemon,
  isUncheckedBranchRefusal,
  resolveChatWorktreeForkRoute,
  type ChatWorktreeForkRouteOptions,
} from '../canopy-runtime/daemon-chat-worktree-fork-route';
import {
  forkPanelLayoutForTabs,
  type ForkedPanelTabBinding,
} from '@canopy/desktop-shared/panels/fork-layout';
import type { SerializablePanelLayoutFile } from '@canopy/protocol/panels';
import { forkCodexThreadForNewChat } from '../canopy-runtime/daemon-codex-thread-fork-route';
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
  forkPanelLayout?: boolean;
  selectedTab?: {
    sourceTabId: string;
    destinationTab: PersistedChatTab;
    throughMessageId?: string;
  };
  remoteCaller?: boolean;
  onSelectedTabApprovalMode?: (mode: ApprovalMode) => void;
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
  forkCodexThread: typeof forkCodexThreadForNewChat;
  nextId: () => string;
  now: () => Date;
  loadPanelLayout: (projectId: string, worktreeId: string) => unknown;
  savePanelLayout: (
    projectId: string,
    worktreeId: string,
    layout: SerializablePanelLayoutFile,
  ) => void | Promise<void>;
  nextAuxWindowId: () => string;
  daemonRoute?: ChatWorktreeForkRouteOptions;
  readMcpServersBefore: typeof readMcpServersBefore;
  saveReturningChats: typeof saveReturningChats;
  isRegistryPrimaryChat?: (
    projectId: string,
    worktreeId: string,
    tabId: string,
  ) => boolean;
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
  forkCodexThread: forkCodexThreadForNewChat,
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
  readMcpServersBefore,
  saveReturningChats,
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
  delete tab.guessedSdkSessionId;
  delete tab.claudeTerminal;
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
): CopiedChatTab | null {
  if (source.kind === 'file') {
    if (!source.filePath) return null;
    const filePath =
      rewriteFilePath(source.filePath, sourceRoot, destinationRoot) ??
      source.filePath;
    const cloned: CopiedChatTab = {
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

  const cloned: CopiedChatTab = {
    ...stripPendingBind(structuredClone(source)),
    id,
    createdAt,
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
  const testStorageSeam =
    process.env.NODE_ENV === 'test' &&
    (dependencies.readTabs !== undefined ||
      dependencies.writeTabs !== undefined ||
      dependencies.copyTabs !== undefined);
  if (
    !testStorageSeam &&
    resolveChatWorktreeForkRoute(dependencies.daemonRoute)() === 'daemon'
  ) {
    return forkOpenWorktreeTabsOnDaemon(
      request,
      deps,
      dependencies.daemonRoute,
    );
  }
  return forkOpenWorktreeTabsLocked(request, deps);
}

const VALID_CODEX_SPEEDS: ReadonlySet<string> = new Set(['regular', 'fast']);

function isValidCodexSpeed(value: unknown): value is 'regular' | 'fast' {
  return typeof value === 'string' && VALID_CODEX_SPEEDS.has(value);
}

function isValidExecutionHarness(
  value: unknown,
): value is 'claude' | 'codex' | 'opencode' | 'cursor' | 'copilot' {
  return (
    value === 'claude' ||
    value === 'codex' ||
    value === 'opencode' ||
    value === 'cursor' ||
    value === 'copilot'
  );
}

function buildSelectedTabOverride(
  sourceTabId: string,
  destinationTab: PersistedChatTab,
  approvalMode: ApprovalMode,
  remote: boolean,
): NonNullable<CoreChatTabsForkWorktreeParams['tabOverrides']>[number] {
  const cleaned = stripPendingBind(structuredClone(destinationTab));
  const parsedModelConfig =
    cleaned.modelConfig !== undefined
      ? CoreChatTabsForkWorktreeModelConfigSchema.safeParse(cleaned.modelConfig)
      : undefined;
  const parsedPlugins =
    remote && cleaned.pluginSelections !== undefined
      ? CoreWorkspacePluginSelectionsSchema.safeParse(cleaned.pluginSelections)
      : undefined;
  const clearSdkSessionId = !remote && !cleaned.sdkSessionId;
  return {
    sourceTabId,
    destinationTabId: cleaned.id,
    approvalMode,
    ...(clearSdkSessionId ? { clearSdkSessionId: true as const } : {}),
    ...(typeof cleaned.title === 'string' ? { title: cleaned.title } : {}),
    ...(!remote && typeof cleaned.description === 'string'
      ? { description: cleaned.description }
      : {}),
    ...(cleaned.providerType !== undefined
      ? { providerType: cleaned.providerType }
      : {}),
    ...(typeof cleaned.model === 'string' ? { model: cleaned.model } : {}),
    ...(typeof cleaned.defaultStampModel === 'string'
      ? { defaultStampModel: cleaned.defaultStampModel }
      : {}),
    ...(parsedModelConfig?.success
      ? { modelConfig: parsedModelConfig.data }
      : {}),
    ...(cleaned.modelSelectionMode !== undefined
      ? { modelSelectionMode: cleaned.modelSelectionMode }
      : {}),
    ...(cleaned.modelExplicitlyChosen !== undefined
      ? { modelExplicitlyChosen: cleaned.modelExplicitlyChosen }
      : {}),
    ...(cleaned.billingExplicitlyChosen !== undefined
      ? { billingExplicitlyChosen: cleaned.billingExplicitlyChosen }
      : {}),
    ...(!remote && isValidExecutionHarness(cleaned.executionHarness)
      ? { executionHarness: cleaned.executionHarness }
      : {}),
    ...(!remote && cleaned.executionHarnessExplicitlyChosen !== undefined
      ? {
          executionHarnessExplicitlyChosen:
            cleaned.executionHarnessExplicitlyChosen,
        }
      : {}),
    ...(cleaned.planMode !== undefined ? { planMode: cleaned.planMode } : {}),
    ...(cleaned.proposalMode !== undefined
      ? { proposalMode: cleaned.proposalMode }
      : {}),
    ...(typeof cleaned.thinkingLevel === 'string'
      ? { thinkingLevel: cleaned.thinkingLevel }
      : {}),
    ...(cleaned.codexFastModeEnabled !== undefined
      ? { codexFastModeEnabled: cleaned.codexFastModeEnabled }
      : {}),
    ...(!remote && isValidCodexSpeed(cleaned.retainedCodexSpeed)
      ? { retainedCodexSpeed: cleaned.retainedCodexSpeed }
      : {}),
    ...(cleaned.deferredToolsAllowed !== undefined
      ? { deferredToolsAllowed: cleaned.deferredToolsAllowed }
      : {}),
    ...(cleaned.interfaceMode !== undefined
      ? { interfaceMode: cleaned.interfaceMode }
      : {}),
    ...(cleaned.selectedRepoId !== undefined
      ? { selectedRepoId: cleaned.selectedRepoId }
      : {}),
    ...(cleaned.subscriptionBillingOverride !== undefined
      ? { subscriptionBillingOverride: cleaned.subscriptionBillingOverride }
      : {}),
    ...(cleaned.pinned !== undefined ? { pinned: cleaned.pinned } : {}),
    ...(parsedPlugins?.success ? { pluginSelections: parsedPlugins.data } : {}),
  };
}

type ForkPreflightTab = NonNullable<
  CoreChatTabsForkWorktreeResult['preflightTabs']
>[number];
type ForkTabOverride = NonNullable<
  CoreChatTabsForkWorktreeParams['tabOverrides']
>[number];
type ForkPluginFields = Pick<
  ForkTabOverride,
  | 'pluginSelections'
  | 'disabledGlobalPluginSelections'
  | 'inheritedPluginDefaultsVersion'
>;

function relativeCheckoutDir(root: string, cwd: string): string | undefined {
  const relativePath = relative(root, cwd);
  if (
    relativePath === '' ||
    relativePath === '..' ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath)
  ) {
    return undefined;
  }
  return relativePath.split(sep).join('/');
}

function pinnedPluginFields(
  keep: (tab: PersistedChatTab) => PersistedChatTab,
  sourceTabId: string,
  fields: ForkPluginFields,
): ForkPluginFields | undefined {
  const basis: PersistedChatTab = {
    id: sourceTabId,
    title: '',
    messages: [],
    createdAt: '',
    ...(fields.pluginSelections
      ? { pluginSelections: structuredClone(fields.pluginSelections) }
      : {}),
    ...(fields.disabledGlobalPluginSelections
      ? {
          disabledGlobalPluginSelections: structuredClone(
            fields.disabledGlobalPluginSelections,
          ),
        }
      : {}),
    ...(fields.inheritedPluginDefaultsVersion !== undefined
      ? {
          inheritedPluginDefaultsVersion: fields.inheritedPluginDefaultsVersion,
        }
      : {}),
  };
  const kept = keep(basis);
  if (kept === basis) return undefined;
  const selections =
    kept.pluginSelections !== undefined
      ? CoreWorkspacePluginSelectionsSchema.safeParse(kept.pluginSelections)
      : undefined;
  const tombstones = CoreChatTabsForkWorktreePluginTombstonesSchema.safeParse(
    kept.disabledGlobalPluginSelections ?? {},
  );
  if (selections?.success === false || !tombstones.success) return undefined;
  return {
    ...(selections?.success ? { pluginSelections: selections.data } : {}),
    disabledGlobalPluginSelections: tombstones.data,
    ...(typeof kept.inheritedPluginDefaultsVersion === 'number'
      ? { inheritedPluginDefaultsVersion: kept.inheritedPluginDefaultsVersion }
      : {}),
  };
}

async function forkOpenWorktreeTabsOnDaemon(
  request: ForkOpenWorktreeTabsRequest,
  deps: ForkOpenWorktreeTabsDependencies,
  daemonRoute?: ChatWorktreeForkRouteOptions,
): Promise<ReadonlyMap<string, ForkedPanelTabBinding>> {
  const primaryChat = await import('../bots/primary-chat');
  const { PrimaryChatProtectedError } = primaryChat;
  const isRegistryPrimaryChat =
    deps.isRegistryPrimaryChat ?? primaryChat.isRegistryPrimaryChat;
  const forkError = (error: unknown): unknown => {
    if (error instanceof CanopyOperationError) {
      if (error.payload.code === 'core.chat.primaryProtected') {
        return new PrimaryChatProtectedError('fork');
      }
      if (error.payload.code === 'core.chat.sourceApprovalChanged') {
        return new SourceApprovalChangedDuringBranchError(
          isUncheckedBranchRefusal(error.payload),
        );
      }
    }
    return error;
  };
  const dispatch = async (
    params: CoreChatTabsForkWorktreeParams,
  ): Promise<CoreChatTabsForkWorktreeResult> => {
    let result: CoreChatTabsForkWorktreeResult | null;
    try {
      result = await forkWorktreeTabsOnDaemon(params, daemonRoute);
    } catch (error) {
      throw forkError(error);
    }
    if (result === null) {
      throw new Error('The chat daemon route changed during a worktree fork.');
    }
    return result;
  };

  const before = await deps.readMcpServersBefore(request.projectId);

  const selected = request.selectedTab;
  const selectedParam = selected
    ? {
        sourceTabId: selected.sourceTabId,
        destinationTabId: selected.destinationTab.id,
        ...(selected.throughMessageId
          ? { throughMessageId: selected.throughMessageId }
          : {}),
        ...(request.remoteCaller ? { remoteCaller: true } : {}),
      }
    : undefined;

  const preflight = await dispatch({
    projectId: request.projectId,
    sourceWorktreeId: request.sourceWorktreeId,
    destinationWorktreeId: request.destinationWorktreeId,
    ...(selectedParam ? { selectedTab: selectedParam } : {}),
    admitOnly: true,
    _meta: { idempotencyKey: `worktree-fork-preflight:${randomUUID()}` },
  });
  const preflightTabs = preflight.preflightTabs ?? [];
  if (preflightTabs.length === 0) return new Map();
  if (
    preflightTabs.some((tab) =>
      isRegistryPrimaryChat(
        request.projectId,
        request.sourceWorktreeId,
        tab.sourceTabId,
      ),
    )
  ) {
    throw new PrimaryChatProtectedError('fork');
  }
  const preflightById = new Map<string, ForkPreflightTab>(
    preflightTabs.map((tab) => [tab.sourceTabId, tab]),
  );

  const repoIds = new Set<string>();
  for (const tab of preflightTabs) {
    if (tab.selectedRepoId) repoIds.add(tab.selectedRepoId);
  }
  if (selected?.destinationTab.selectedRepoId) {
    repoIds.add(selected.destinationTab.selectedRepoId);
  }
  const sourceRootCwd = deps.resolveCwd(
    request.projectId,
    request.sourceWorktreeId,
  );
  const destinationRootCwd = deps.resolveCwd(
    request.projectId,
    request.destinationWorktreeId,
  );
  const repoCheckouts: NonNullable<
    CoreChatTabsForkWorktreeParams['repoCheckouts']
  > = [];
  for (const repoId of repoIds) {
    let sourceRelativeDir: string | undefined;
    let destinationRelativeDir: string | undefined;
    try {
      sourceRelativeDir = relativeCheckoutDir(
        sourceRootCwd,
        deps.resolveCwd(request.projectId, request.sourceWorktreeId, repoId),
      );
      destinationRelativeDir = relativeCheckoutDir(
        destinationRootCwd,
        deps.resolveCwd(
          request.projectId,
          request.destinationWorktreeId,
          repoId,
        ),
      );
    } catch {
      continue;
    }
    if (sourceRelativeDir === undefined && destinationRelativeDir === undefined)
      continue;
    repoCheckouts.push({
      repoId,
      ...(sourceRelativeDir !== undefined ? { sourceRelativeDir } : {}),
      ...(destinationRelativeDir !== undefined
        ? { destinationRelativeDir }
        : {}),
    });
  }

  const branchRepoIds = new Set<string | undefined>([undefined]);
  for (const tab of preflightTabs) {
    if (tab.selectedRepoId) branchRepoIds.add(tab.selectedRepoId);
  }
  const sourceBranches: Array<{ repoId?: string; branch: string }> = [];
  await Promise.all(
    Array.from(branchRepoIds).map(async (repoId) => {
      const sourceCwd = deps.resolveCwd(
        request.projectId,
        request.sourceWorktreeId,
        repoId,
      );
      const branch = await deps
        .getCurrentBranch(sourceCwd)
        .catch(() => undefined);
      if (branch) {
        sourceBranches.push({
          ...(repoId !== undefined ? { repoId } : {}),
          branch,
        });
      }
    }),
  );

  const tabOverrides: ForkTabOverride[] = [];
  let assertSelectedModeStillAllowed: (() => Promise<void>) | undefined;
  if (selected) {
    const preflightTab = preflightTabs[0];
    const copiedMode =
      clampToLiveApprovalMode(
        request.projectId,
        request.sourceWorktreeId,
        selected.sourceTabId,
        await resolvePersistedApprovalMode(
          request.projectId,
          request.sourceWorktreeId,
          preflightTab?.approvalMode,
        ),
      ) ?? 'ask';
    const approvalWasDefaultDerived = preflightTab?.approvalMode === undefined;
    tabOverrides.push(
      buildSelectedTabOverride(
        selected.sourceTabId,
        selected.destinationTab,
        copiedMode,
        request.remoteCaller === true,
      ),
    );
    assertSelectedModeStillAllowed = async (): Promise<void> => {
      const latestDefaultMode = approvalWasDefaultDerived
        ? await resolvePersistedApprovalMode(
            request.projectId,
            request.sourceWorktreeId,
          )
        : undefined;
      const liveClamped =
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
      const pendingClamped =
        pendingMode !== undefined &&
        isApprovalModeDowngrade(liveClamped, pendingMode)
          ? pendingMode
          : liveClamped;
      const latestMode =
        latestDefaultMode !== undefined &&
        isApprovalModeDowngrade(pendingClamped, latestDefaultMode)
          ? latestDefaultMode
          : pendingClamped;
      if (isApprovalModeDowngrade(copiedMode, latestMode)) {
        throw new SourceApprovalChangedDuringBranchError();
      }
    };
  } else {
    for (const tab of preflightTabs) {
      const destId = deps.nextId();
      let codexThreadId: string | undefined;
      if (tab.kind === 'chat' && tab.codexSourceThreadId) {
        try {
          codexThreadId = await deps.forkCodexThread({
            projectId: request.projectId,
            worktreeId: request.destinationWorktreeId,
            chatId: destId,
            ...(tab.selectedRepoId
              ? { selectedRepoId: tab.selectedRepoId }
              : {}),
            sourceThreadId: tab.codexSourceThreadId,
            ...(tab.modelConfig ? { modelConfig: tab.modelConfig } : {}),
          });
        } catch {
          codexThreadId = undefined;
        }
      }
      tabOverrides.push({
        sourceTabId: tab.sourceTabId,
        destinationTabId: destId,
        ...(codexThreadId ? { codexThreadId } : {}),
      });
    }
  }

  const committed = await deps.saveReturningChats(
    request.projectId,
    before,
    async (keep) => {
      await assertSelectedModeStillAllowed?.();
      return dispatch({
        projectId: request.projectId,
        sourceWorktreeId: request.sourceWorktreeId,
        destinationWorktreeId: request.destinationWorktreeId,
        ...(selectedParam ? { selectedTab: selectedParam } : {}),
        tabOverrides: tabOverrides.map((override) => {
          const source = preflightById.get(override.sourceTabId);
          if (
            !source ||
            source.kind === 'file' ||
            source.pluginStateUnportable === true
          ) {
            return override;
          }
          const pinned = pinnedPluginFields(keep, override.sourceTabId, {
            ...((override.pluginSelections ?? source.pluginSelections)
              ? {
                  pluginSelections:
                    override.pluginSelections ?? source.pluginSelections,
                }
              : {}),
            ...(source.disabledGlobalPluginSelections
              ? {
                  disabledGlobalPluginSelections:
                    source.disabledGlobalPluginSelections,
                }
              : {}),
            ...(source.inheritedPluginDefaultsVersion !== undefined
              ? {
                  inheritedPluginDefaultsVersion:
                    source.inheritedPluginDefaultsVersion,
                }
              : {}),
          });
          return pinned ? { ...override, ...pinned } : override;
        }),
        ...(sourceBranches.length > 0 ? { sourceBranches } : {}),
        ...(repoCheckouts.length > 0 ? { repoCheckouts } : {}),
        _meta: { idempotencyKey: `worktree-fork:${randomUUID()}` },
      });
    },
  );
  if (committed.selectedTabApprovalMode !== undefined) {
    request.onSelectedTabApprovalMode?.(committed.selectedTabApprovalMode);
  }

  const tabBindings = new Map<string, ForkedPanelTabBinding>();
  for (const binding of committed.tabBindings) {
    const destinationFilePath =
      binding.destinationRelativeFilePath !== undefined
        ? binding.destinationRelativeFilePath === ''
          ? destinationRootCwd
          : join(
              destinationRootCwd,
              ...binding.destinationRelativeFilePath.split('/'),
            )
        : undefined;
    tabBindings.set(binding.sourceTabId, {
      destinationTabId: binding.destinationTabId,
      ...(destinationFilePath !== undefined ? { destinationFilePath } : {}),
    });
  }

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

export class SourceApprovalChangedDuringBranchError extends Error {
  public constructor(public readonly unchecked = false) {
    super(
      unchecked
        ? 'The new chat could not be checked against its source'
        : 'Source approval mode became more restrictive while branching',
    );
    this.name = 'SourceApprovalChangedDuringBranchError';
  }
}

async function forkOpenWorktreeTabsLocked(
  request: ForkOpenWorktreeTabsRequest,
  deps: ForkOpenWorktreeTabsDependencies,
): Promise<ReadonlyMap<string, ForkedPanelTabBinding>> {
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
    if (callerTab && !remote) {
      cloned.pluginSelections = base.pluginSelections;
      cloned.disabledGlobalPluginSelections =
        base.disabledGlobalPluginSelections;
      cloned.inheritedPluginDefaultsVersion =
        base.inheritedPluginDefaultsVersion;
    }
    if (selected && sourceTab.kind !== 'file') {
      if (resolvePersistedTabHarness(sourceTab) === 'opencode') {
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
      if (remote) {
        if (cloned.forkedFrom && selected.throughMessageId)
          cloned.forkedFrom.atMessageId = selected.throughMessageId;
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
          clearTruncatedForkUsage(cloned.usage);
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
      stripForkLifecycleState(cloned, { stripApprovalState: true });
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
        deps.resolveCwd(
          request.projectId,
          request.destinationWorktreeId,
          cloned.selectedRepoId,
        ),
        {
          sourceBranch: await sourceBranch,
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
          projectId: request.projectId,
          worktreeId: request.destinationWorktreeId,
          chatId: id,
          ...(sourceTab.selectedRepoId
            ? { selectedRepoId: sourceTab.selectedRepoId }
            : {}),
          sourceThreadId: sourceTab.sdkSessionId,
          ...(sourceTab.modelConfig
            ? { modelConfig: sourceTab.modelConfig }
            : {}),
        });
      } catch {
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
