import { createHash } from 'node:crypto';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { PrimaryChatProtectedError } from '@canopy/core-runtime/node/chat/host/messaging/primary-chat-protected-error';
import { validateChatScopeIds } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import {
  clearTruncatedForkUsage,
  prepareOpenCodeVisibleFork,
  withChatAddressChangedInstruction,
} from '@canopy/core-runtime/node/chat/state/lib/chat-fork-projection';
import { settlePersistedForkMessages } from '@canopy/core-runtime/node/chat/state/lib/persisted-chat-settle';
import {
  type CopiedChatTab,
  stripPendingBind,
} from '@canopy/core-runtime/node/chat/state/lib/remote-turn-pending-bind';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import {
  w5ManifestImagePath,
  w5WorktreesImagePath,
} from '@canopy/core-runtime/node/w5/record-image-repositories';
import { worktreeCheckoutNameOfRow } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { readWorktreeList } from '@canopy/core-runtime/node/workspace/read-formats';
import {
  LEGACY_WORKTREE_CHECKOUTS_DIR,
  WORKTREE_CHECKOUT_ROOT_MANIFEST_KEY,
  worktreeCheckoutRootOfManifest,
} from '@canopy/core-runtime/node/workspace/worktree-checkout-location';
import {
  evaluateStorageWrite,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CORE_CHAT_WORKTREE_FORK_INSTRUCTION_DEFINITIONS,
  CoreChatTabsForkWorktreeModelConfigSchema,
  CoreChatTabsForkWorktreePluginTombstonesSchema,
  CoreWorkspacePluginSelectionsSchema,
  type CoreChatTabsForkWorktreeParams,
  type CoreChatTabsForkWorktreeResult,
} from '@canopy/protocol/canopy-core';
import { SHARED_CONTAINER_VIEWER_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import { isReservedMigrationScope } from './chat-host-adhoc-migrate';
import { projectChatAddress } from './chat-host-fork';
import {
  assertDerivedChatStorageConfined,
  translateChatReadError,
} from './chat-host-reads';
import {
  chatScopeDeletingError,
  chatScopeHolderOf,
  type ChatScopeFenceRegistry,
} from './chat-host-scope';
import { daemonChatExecutionUncomposed } from './chat-host-sessions';
import {
  getExecutionHarnessForModel,
  getModelSource,
} from './chat-repository-port';
import { readNodeW5FileSync } from './chat-workspace-port';
import { isOllamaModel } from './preference-model-facts';

export const DAEMON_CHAT_WORKTREE_FORK_MODULE =
  'core.daemon.chat-worktree-fork';

export const DAEMON_CHAT_WORKTREE_FORK_OPERATIONS = [
  'core.chat.tabs.forkWorktree',
] as const;

type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type PersistedChatTab = ChatState['tabsFile']['tabs'][number];
type PendingSystemInstruction = NonNullable<
  PersistedChatTab['pendingSystemInstructions']
>[number];
type ModelHarness = NonNullable<PersistedChatTab['executionHarness']>;
type ScopeKey = { readonly projectId: string; readonly worktreeId: string };
type TabOverride = NonNullable<
  CoreChatTabsForkWorktreeParams['tabOverrides']
>[number];
type ApprovalMode = 'ask' | 'auto' | 'full-access';

export interface DaemonChatWorktreeForkModuleOptions {
  readonly dataRoot: string;
  readonly ownership: readonly StorageOwnershipRow[];
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly getFences: () =>
    | Pick<ChatScopeFenceRegistry, 'runAdmitted' | 'admitScopeWrite'>
    | undefined;
  readonly confine?: (scope: {
    readonly workspaceId: string;
    readonly worktreeId: string;
  }) => Promise<void>;
  readonly now?: () => number;
  readonly nextId?: () => string;
}

const WORKTREE_RELOCATION_INSTRUCTION_ID = 'worktree-relocation';

function denied(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    message,
    retry: { kind: 'never' },
  });
}

function readOnlyScopeError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.chat.scopeReadOnly',
    message: 'This chat scope is read-only.',
    retry: { kind: 'never' },
  });
}

function primaryProtectedError(
  error: PrimaryChatProtectedError,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: 'core.chat.primaryProtected',
      message: error.message,
      retry: { kind: 'never' },
    },
    error,
  );
}

function sourceApprovalChangedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.chat.sourceApprovalChanged',
    message: 'Source approval mode became more restrictive while branching.',
    retry: { kind: 'never' },
  });
}

const MAX_WITHDRAWN_BRANCHES = 1_000;

const REPOSITORY_SCOPE_DELETING_MESSAGE = 'Chat scope is being deleted';

function isRepositoryScopeDeletingError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.includes(REPOSITORY_SCOPE_DELETING_MESSAGE)
  );
}

function holderOf(context: CanopyHandlerContext): string {
  return chatScopeHolderOf(context);
}

function requestKeyOf(
  context: CanopyHandlerContext,
  idempotencyKey: string,
): string {
  return `${holderOf(context)}:${idempotencyKey}`;
}

function sanitizeSystemInstructionText(text: string): string {
  return text.replace(
    /<\/system_instruction>/gi,
    '[reserved-delimiter-removed]',
  );
}

export function withWorktreeRelocationInstruction(
  instructions: PendingSystemInstruction[] | undefined,
  sourceCwd: string,
  destinationCwd: string,
  branchContext?: {
    sourceBranch?: string;
    otherRepository?: true;
  },
): PendingSystemInstruction[] {
  const retained = (instructions ?? []).filter(
    (instruction) =>
      instruction.id !== WORKTREE_RELOCATION_INSTRUCTION_ID &&
      (!branchContext || instruction.id !== 'independent-agent-start'),
  );
  if (sourceCwd === destinationCwd) return retained;

  return [
    ...retained,
    {
      id: WORKTREE_RELOCATION_INSTRUCTION_ID,
      text: sanitizeSystemInstructionText(
        [
          ...(branchContext
            ? [
                'This conversation is now a forked chat in a fresh branch and working directory.',
                `New working directory: ${JSON.stringify(destinationCwd)}.`,
                `Originating worktree location: ${JSON.stringify(sourceCwd)}.`,
                `Originating branch: ${branchContext.sourceBranch ? JSON.stringify(branchContext.sourceBranch) : 'unavailable'}.`,
                'Use the originating worktree and branch only for read-only reference. Limit all changes to the new working directory; do not edit files, commit, switch branches, or perform other mutating operations in the originating worktree.',
              ]
            : []),
          `This conversation moved from the working directory at ${JSON.stringify(sourceCwd)} into ${JSON.stringify(destinationCwd)}.`,
          `The current working directory and project root are now ${JSON.stringify(destinationCwd)}.`,
          branchContext?.otherRepository
            ? `Absolute paths under ${JSON.stringify(sourceCwd)} in earlier messages or compacted context belong to another repository; treat them as historical references only.`
            : `Treat absolute paths under ${JSON.stringify(sourceCwd)} in earlier messages or compacted context as historical references and rewrite them to the equivalent path under ${JSON.stringify(destinationCwd)} before acting.`,
          'Do not report or use the source directory as the current working directory.',
        ].join(' '),
      ),
    },
  ];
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

function sameSessionSource(
  left: string | undefined,
  right: string | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  const sourceOf = (model: string): string | undefined =>
    isOllamaModel(model) ? 'ollama' : getModelSource(model);
  const source = sourceOf(left);
  return source !== undefined && source === sourceOf(right);
}

function repoKeyOf(repoId: string | undefined): string {
  return repoId === undefined || repoId === WORKSPACE_ROOT_REPO_ID
    ? WORKSPACE_ROOT_REPO_ID
    : repoId;
}

const APPROVAL_MODE_RANK: Readonly<Record<ApprovalMode, number>> = {
  ask: 0,
  auto: 1,
  'full-access': 2,
};

function isApprovalModeDowngrade(
  previous: ApprovalMode,
  next: ApprovalMode,
): boolean {
  return APPROVAL_MODE_RANK[next] < APPROVAL_MODE_RANK[previous];
}

function isApprovalMode(value: unknown): value is ApprovalMode {
  return value === 'ask' || value === 'auto' || value === 'full-access';
}

function rewriteFilePath(
  filePath: string,
  sourceRoot: string,
  destinationRoot: string,
): { readonly destinationPath: string; readonly relativePosix: string } | null {
  const relativePath = relative(sourceRoot, filePath);
  if (
    relativePath === '..' ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath)
  ) {
    return null;
  }
  const destinationPath =
    relativePath === '' ? destinationRoot : join(destinationRoot, relativePath);
  const relativePosix =
    relativePath === '' ? '' : relativePath.split(sep).join('/');
  return { destinationPath, relativePosix };
}

function resolveWorktreeRootDir(
  dataRoot: string,
  projectId: string,
  worktreeId: string,
): string {
  const canonicalDataRoot = resolve(dataRoot);
  const workspacesRoot = join(canonicalDataRoot, 'workspaces');
  let checkoutRoot = LEGACY_WORKTREE_CHECKOUTS_DIR;
  try {
    const manifestRaw = readNodeW5FileSync(
      w5ManifestImagePath(workspacesRoot, projectId),
    );
    if (manifestRaw.state === 'present') {
      const parsed: unknown = JSON.parse(manifestRaw.raw);
      if (
        isRecord(parsed) &&
        Object.prototype.hasOwnProperty.call(
          parsed,
          WORKTREE_CHECKOUT_ROOT_MANIFEST_KEY,
        )
      ) {
        checkoutRoot = worktreeCheckoutRootOfManifest(parsed);
      }
    }
  } catch {
    checkoutRoot = LEGACY_WORKTREE_CHECKOUTS_DIR;
  }

  let checkoutName = worktreeId;
  try {
    const list = readWorktreeList(
      readNodeW5FileSync(w5WorktreesImagePath(workspacesRoot, projectId)),
      projectId,
    );
    if (list.authority === 'ok') {
      const row = list.worktrees.find(
        (candidate) => candidate.uuid === worktreeId,
      );
      const named = row ? worktreeCheckoutNameOfRow(row) : undefined;
      if (named !== undefined && isValidId(named)) checkoutName = named;
    }
  } catch {
    checkoutName = worktreeId;
  }
  return join(workspacesRoot, projectId, checkoutRoot, checkoutName);
}

function resolveRepoCheckoutDir(
  worktreeRoot: string,
  relativeDir: string | undefined,
): string {
  if (relativeDir === undefined) return worktreeRoot;
  const segments = relativeDir.split('/');
  if (!segments.every((segment) => isValidId(segment))) return worktreeRoot;
  return join(worktreeRoot, ...segments);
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

function applySelectedTabOverride(
  base: CopiedChatTab,
  override: TabOverride,
  remote: boolean,
): CopiedChatTab {
  const next: CopiedChatTab = structuredClone(base);
  if (override.title !== undefined) next.title = override.title;
  if (!remote && override.description !== undefined) {
    next.description = override.description;
  }
  if (override.providerType !== undefined) {
    next.providerType = override.providerType;
  }
  if (override.model !== undefined) next.model = override.model;
  if (override.defaultStampModel !== undefined) {
    next.defaultStampModel = override.defaultStampModel;
  }
  if (override.modelConfig !== undefined) {
    next.modelConfig = structuredClone(override.modelConfig);
  }
  if (override.modelSelectionMode !== undefined) {
    next.modelSelectionMode = override.modelSelectionMode;
  }
  if (override.modelExplicitlyChosen !== undefined) {
    next.modelExplicitlyChosen = override.modelExplicitlyChosen;
  }
  if (override.billingExplicitlyChosen !== undefined) {
    next.billingExplicitlyChosen = override.billingExplicitlyChosen;
  }
  if (!remote && override.executionHarness !== undefined) {
    next.executionHarness = override.executionHarness;
  }
  if (!remote && override.executionHarnessExplicitlyChosen !== undefined) {
    next.executionHarnessExplicitlyChosen =
      override.executionHarnessExplicitlyChosen;
  }
  if (override.planMode !== undefined) next.planMode = override.planMode;
  if (override.proposalMode !== undefined) {
    next.proposalMode = override.proposalMode;
  }
  if (override.thinkingLevel !== undefined) {
    next.thinkingLevel = override.thinkingLevel;
  }
  if (override.codexFastModeEnabled !== undefined) {
    next.codexFastModeEnabled = override.codexFastModeEnabled;
  }
  if (!remote && override.retainedCodexSpeed !== undefined) {
    next.retainedCodexSpeed = override.retainedCodexSpeed;
  }
  if (override.deferredToolsAllowed !== undefined) {
    next.deferredToolsAllowed = override.deferredToolsAllowed;
  }
  if (override.interfaceMode !== undefined) {
    next.interfaceMode = override.interfaceMode;
  }
  if (override.clearSelectedRepoId) {
    delete next.selectedRepoId;
  } else if (override.selectedRepoId !== undefined) {
    next.selectedRepoId = override.selectedRepoId;
  }
  if (override.subscriptionBillingOverride !== undefined) {
    next.subscriptionBillingOverride = override.subscriptionBillingOverride;
  }
  if (override.pinned !== undefined) next.pinned = override.pinned;
  if (override.pluginSelections !== undefined) {
    next.pluginSelections = structuredClone(override.pluginSelections);
  }
  if (override.disabledGlobalPluginSelections !== undefined) {
    next.disabledGlobalPluginSelections = structuredClone(
      override.disabledGlobalPluginSelections,
    );
  }
  if (override.inheritedPluginDefaultsVersion !== undefined) {
    next.inheritedPluginDefaultsVersion =
      override.inheritedPluginDefaultsVersion;
  }
  return next;
}

function clonePersistedWorktreeTab(
  source: PersistedChatTab,
  params: CoreChatTabsForkWorktreeParams,
  sourceRoot: string,
  destinationRoot: string,
  id: string,
  createdAt: string,
  nowMs: number,
): {
  readonly tab: CopiedChatTab;
  readonly relativeFilePath?: string;
} | null {
  if (source.kind === 'file') {
    if (!source.filePath) return null;
    const rewritten = rewriteFilePath(
      source.filePath,
      sourceRoot,
      destinationRoot,
    );
    const filePath = rewritten?.destinationPath ?? source.filePath;
    const cloned: CopiedChatTab = {
      ...stripPendingBind(structuredClone(source)),
      id,
      filePath,
      description: filePath,
      createdAt,
      messages: [],
    };
    delete cloned.role;
    return {
      tab: cloned,
      ...(rewritten !== null
        ? { relativeFilePath: rewritten.relativePosix }
        : {}),
    };
  }

  const cloned: CopiedChatTab = {
    ...stripPendingBind(structuredClone(source)),
    id,
    createdAt,
    messages: source.transcript
      ? []
      : settlePersistedForkMessages(structuredClone(source.messages), nowMs),
    newChatStartedWatcherPending: true,
    forkedFrom: {
      projectId: params.projectId,
      worktreeId: params.sourceWorktreeId,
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
  return { tab: cloned };
}

function assertWorktreeForkScopeAllowed(scope: ScopeKey): void {
  if (scope.projectId.toLowerCase() === SHARED_CONTAINER_VIEWER_PROJECT_ID) {
    throw readOnlyScopeError();
  }
  if (isReservedMigrationScope(scope.projectId, scope.worktreeId)) {
    throw denied(
      'Worktree tab forks are only supported for project worktree scopes.',
    );
  }
}

export function createDaemonChatWorktreeForkHandler(
  options: DaemonChatWorktreeForkModuleOptions,
): (
  params: CoreChatTabsForkWorktreeParams,
  context: CanopyHandlerContext,
) => Promise<CoreChatTabsForkWorktreeResult> {
  const now = options.now ?? Date.now;
  const withdrawn = new Set<string>();
  const branchKey = (scope: ScopeKey, tabId: string): string =>
    JSON.stringify([scope.projectId, scope.worktreeId, tabId]);
  const withdraw = (key: string): void => {
    withdrawn.add(key);
    for (const oldest of withdrawn) {
      if (withdrawn.size <= MAX_WITHDRAWN_BRANCHES) break;
      withdrawn.delete(oldest);
    }
  };
  const fallbackId = (requestKey: string, sourceTabId: string): string =>
    options.nextId?.() ??
    `chat-${createHash('sha256')
      .update(`${requestKey}\u0000${sourceTabId}`)
      .digest('hex')
      .slice(0, 32)}`;
  const confine =
    options.confine ??
    ((scope: {
      readonly workspaceId: string;
      readonly worktreeId: string;
    }): Promise<void> =>
      assertDerivedChatStorageConfined(options.dataRoot, scope));

  const requireDaemonWriter = (): void => {
    const namespace = !evaluateStorageWrite(
      'chat_storage_v2',
      'daemon',
      options.ownership,
    ).allowed
      ? 'chat_storage_v2'
      : !evaluateStorageWrite(
            'chat_storage_manifests',
            'daemon',
            options.ownership,
          ).allowed
        ? 'chat_storage_manifests'
        : null;
    if (namespace) {
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message:
          'The daemon does not own chat storage under the current ownership rows.',
        details: { reason: 'ownership', namespace },
        retry: { kind: 'never' },
      });
    }
  };

  const forkWorktree = async (
    params: CoreChatTabsForkWorktreeParams,
    context: CanopyHandlerContext,
  ): Promise<CoreChatTabsForkWorktreeResult> => {
    requireDaemonWriter();
    if (context.caller.interfaceKind !== 'desktop') {
      throw denied('Only this computer can fork worktree chat tabs.');
    }
    if (params.sourceWorktreeId === params.destinationWorktreeId) {
      throw canopyInvalidArgumentError(
        'Fork needs a destination worktree other than the source.',
      );
    }

    const sourceScope: ScopeKey = {
      projectId: params.projectId,
      worktreeId: params.sourceWorktreeId,
    };
    const destScope: ScopeKey = {
      projectId: params.projectId,
      worktreeId: params.destinationWorktreeId,
    };
    assertWorktreeForkScopeAllowed(sourceScope);
    assertWorktreeForkScopeAllowed(destScope);

    try {
      validateChatScopeIds(sourceScope.projectId, sourceScope.worktreeId);
      validateChatScopeIds(destScope.projectId, destScope.worktreeId);
      await confine({
        workspaceId: sourceScope.projectId,
        worktreeId: sourceScope.worktreeId,
      });
      await confine({
        workspaceId: destScope.projectId,
        worktreeId: destScope.worktreeId,
      });
    } catch (error) {
      if (error instanceof CanopyOperationError) throw error;
      translateChatReadError(error, 'list');
    }

    const repository = options.getRepository();
    const fences = options.getFences();
    if (!repository || !fences) {
      throw daemonChatExecutionUncomposed('core.chat.tabs.forkWorktree');
    }

    const orderedScopes =
      sourceScope.worktreeId.localeCompare(destScope.worktreeId) <= 0
        ? ([sourceScope, destScope] as const)
        : ([destScope, sourceScope] as const);

    const runUnderFences = <T>(
      write: boolean,
      run: () => Promise<T>,
    ): Promise<T> => {
      if (!write) {
        return fences.runAdmitted(orderedScopes[0], () =>
          fences.runAdmitted(orderedScopes[1], run),
        );
      }
      const holder = holderOf(context);
      return fences.admitScopeWrite(orderedScopes[0], holder, undefined, () =>
        fences.admitScopeWrite(orderedScopes[1], holder, undefined, run),
      );
    };

    try {
      if (params.admitOnly === true) {
        return await runUnderFences(false, async () => {
          const source = await repository.getState(sourceScope);
          const sourceTabs = params.selectedTab
            ? source.tabsFile.tabs.filter(
                (tab) => tab.id === params.selectedTab?.sourceTabId,
              )
            : source.tabsFile.tabs;
          if (sourceTabs.some((tab) => tab.role === 'primary')) {
            throw new PrimaryChatProtectedError('fork');
          }
          const preflightTabs = sourceTabs.map((tab) => {
            const kind: 'chat' | 'file' = tab.kind === 'file' ? 'file' : 'chat';
            const harness =
              kind === 'chat' ? resolvePersistedTabHarness(tab) : undefined;
            const codexSourceThreadId =
              kind === 'chat' && harness === 'codex' && tab.sdkSessionId
                ? tab.sdkSessionId
                : undefined;
            const parsedModelConfig =
              tab.modelConfig !== undefined
                ? CoreChatTabsForkWorktreeModelConfigSchema.safeParse(
                    tab.modelConfig,
                  )
                : undefined;
            const parsedPlugins =
              tab.pluginSelections !== undefined
                ? CoreWorkspacePluginSelectionsSchema.safeParse(
                    tab.pluginSelections,
                  )
                : undefined;
            const parsedTombstones =
              tab.disabledGlobalPluginSelections !== undefined
                ? CoreChatTabsForkWorktreePluginTombstonesSchema.safeParse(
                    tab.disabledGlobalPluginSelections,
                  )
                : undefined;
            const inheritedVersion = tab.inheritedPluginDefaultsVersion;
            return {
              sourceTabId: tab.id,
              kind,
              ...(tab.selectedRepoId
                ? { selectedRepoId: tab.selectedRepoId }
                : {}),
              ...(codexSourceThreadId ? { codexSourceThreadId } : {}),
              ...(isApprovalMode(tab.approvalMode)
                ? { approvalMode: tab.approvalMode }
                : {}),
              ...(parsedModelConfig?.success
                ? { modelConfig: parsedModelConfig.data }
                : {}),
              ...(parsedPlugins?.success
                ? { pluginSelections: parsedPlugins.data }
                : {}),
              ...(parsedTombstones?.success
                ? { disabledGlobalPluginSelections: parsedTombstones.data }
                : {}),
              ...(parsedPlugins?.success === false ||
              parsedTombstones?.success === false
                ? { pluginStateUnportable: true as const }
                : {}),
              ...(typeof inheritedVersion === 'number' &&
              Number.isInteger(inheritedVersion) &&
              inheritedVersion >= 0 &&
              inheritedVersion <= 1_000
                ? { inheritedPluginDefaultsVersion: inheritedVersion }
                : {}),
            };
          });
          return {
            tabBindings: [],
            preflightTabs,
          };
        });
      }

      if (params.tightenOnly === true) {
        const branchTabId = params.selectedTab?.destinationTabId;
        const target = params.tabOverrides?.[0]?.approvalMode;
        if (branchTabId === undefined || target === undefined) {
          throw canopyInvalidArgumentError(
            'Tightening needs a selected tab and its approval mode.',
          );
        }
        return await fences.admitScopeWrite(
          destScope,
          holderOf(context),
          undefined,
          async () => {
            const committed = await repository.transactWith(
              destScope,
              (current) => {
                const branch = current.tabsFile.tabs.find(
                  (tab) => tab.id === branchTabId,
                );
                if (!branch) {
                  withdraw(branchKey(destScope, branchTabId));
                  return [];
                }
                const next = !isApprovalMode(branch.approvalMode)
                  ? 'ask'
                  : isApprovalModeDowngrade(branch.approvalMode, target)
                    ? target
                    : undefined;
                return next === undefined
                  ? []
                  : [
                      {
                        type: 'tab.metadata_patched' as const,
                        tabId: branchTabId,
                        patch: { approvalMode: next },
                      },
                    ];
              },
              {
                source: 'import',
                mutationId: `worktree-fork-tighten:${requestKeyOf(context, params._meta.idempotencyKey)}`,
              },
            );
            const branch = committed.state.tabsFile.tabs.find(
              (tab) => tab.id === branchTabId,
            );
            const held = branch?.approvalMode;
            return {
              tabBindings:
                branch && params.selectedTab
                  ? [
                      {
                        sourceTabId: params.selectedTab.sourceTabId,
                        destinationTabId: branchTabId,
                      },
                    ]
                  : [],
              selectedTabApprovalMode: isApprovalMode(held) ? held : target,
            };
          },
        );
      }

      return await runUnderFences(true, async () => {
        const sourceRoot = resolveWorktreeRootDir(
          options.dataRoot,
          params.projectId,
          params.sourceWorktreeId,
        );
        const destinationRoot = resolveWorktreeRootDir(
          options.dataRoot,
          params.projectId,
          params.destinationWorktreeId,
        );
        const checkoutsByRepo = new Map<
          string,
          { readonly source?: string; readonly destination?: string }
        >();
        for (const entry of params.repoCheckouts ?? []) {
          checkoutsByRepo.set(entry.repoId, {
            ...(entry.sourceRelativeDir !== undefined
              ? { source: entry.sourceRelativeDir }
              : {}),
            ...(entry.destinationRelativeDir !== undefined
              ? { destination: entry.destinationRelativeDir }
              : {}),
          });
        }
        const sourceCwdOf = (repoId: string | undefined): string =>
          resolveRepoCheckoutDir(
            sourceRoot,
            repoId === undefined
              ? undefined
              : checkoutsByRepo.get(repoId)?.source,
          );
        const destinationCwdOf = (repoId: string | undefined): string =>
          resolveRepoCheckoutDir(
            destinationRoot,
            repoId === undefined
              ? undefined
              : checkoutsByRepo.get(repoId)?.destination,
          );
        const branchByRepo = new Map<string, string>();
        for (const entry of params.sourceBranches ?? []) {
          branchByRepo.set(repoKeyOf(entry.repoId), entry.branch);
        }
        const overridesBySourceId = new Map<string, TabOverride>();
        for (const override of params.tabOverrides ?? []) {
          overridesBySourceId.set(override.sourceTabId, override);
        }

        const requestKey = requestKeyOf(context, params._meta.idempotencyKey);
        const fileOnlyMutationId = `worktree-fork:${requestKey}`;

        const source = await repository.getState(sourceScope);
        const sourceTabs = params.selectedTab
          ? source.tabsFile.tabs.filter(
              (tab) => tab.id === params.selectedTab?.sourceTabId,
            )
          : source.tabsFile.tabs;
        if (sourceTabs.length === 0) {
          return { tabBindings: [] };
        }
        if (sourceTabs.some((tab) => tab.role === 'primary')) {
          throw new PrimaryChatProtectedError('fork');
        }
        const selectedOverride = params.selectedTab
          ? overridesBySourceId.get(params.selectedTab.sourceTabId)
          : undefined;
        const selectedSourceTabId = params.selectedTab?.sourceTabId;
        const allowedSourceMode: ApprovalMode =
          selectedOverride?.approvalMode ?? 'ask';
        const tightensBranch = (mode: unknown): mode is ApprovalMode =>
          selectedSourceTabId !== undefined &&
          isApprovalMode(mode) &&
          isApprovalModeDowngrade(allowedSourceMode, mode);
        if (tightensBranch(sourceTabs[0]?.approvalMode)) {
          throw sourceApprovalChangedError();
        }

        const refuseWithdrawnBranch = (): void => {
          const tabId = params.selectedTab?.destinationTabId;
          if (tabId !== undefined && withdrawn.has(branchKey(destScope, tabId)))
            throw sourceApprovalChangedError();
        };

        const nowMs = now();
        const createdAt = new Date(nowMs).toISOString();
        const idMap = new Map<string, string>();
        const tabBindings: CoreChatTabsForkWorktreeResult['tabBindings'] = [];
        const clonedTabs: CopiedChatTab[] = [];
        let selectedTabApprovalMode: ApprovalMode | undefined;

        for (const sourceTab of sourceTabs) {
          const selected = params.selectedTab;
          const override = overridesBySourceId.get(sourceTab.id);
          const destId =
            selected?.destinationTabId ??
            override?.destinationTabId ??
            fallbackId(requestKey, sourceTab.id);
          const built = clonePersistedWorktreeTab(
            sourceTab,
            params,
            sourceRoot,
            destinationRoot,
            destId,
            createdAt,
            nowMs,
          );
          if (!built) continue;
          const remote = selected?.remoteCaller === true;
          const truncated =
            selected !== undefined &&
            sourceTab.kind !== 'file' &&
            selected.throughMessageId !== undefined &&
            selected.throughMessageId !== built.tab.forkedFrom?.atMessageId;

          const cloned =
            selected && override && sourceTab.kind !== 'file'
              ? applySelectedTabOverride(built.tab, override, remote)
              : built.tab;

          if (!selected && override && sourceTab.kind !== 'file') {
            if (override.pluginSelections !== undefined) {
              cloned.pluginSelections = structuredClone(
                override.pluginSelections,
              );
            }
            if (override.disabledGlobalPluginSelections !== undefined) {
              cloned.disabledGlobalPluginSelections = structuredClone(
                override.disabledGlobalPluginSelections,
              );
            }
            if (override.inheritedPluginDefaultsVersion !== undefined) {
              cloned.inheritedPluginDefaultsVersion =
                override.inheritedPluginDefaultsVersion;
            }
          }

          if (selected && sourceTab.kind !== 'file') {
            if (resolvePersistedTabHarness(sourceTab) === 'opencode') {
              delete cloned.sdkSessionId;
              delete cloned.claudeForkSessionOnNextSend;
              cloned.forkedFrom = {
                projectId: params.projectId,
                worktreeId: params.sourceWorktreeId,
                chatId: sourceTab.id,
                atMessageId:
                  selected.throughMessageId ??
                  built.tab.forkedFrom?.atMessageId,
              };
            }
            if (cloned.forkedFrom && selected.throughMessageId) {
              cloned.forkedFrom.atMessageId = selected.throughMessageId;
            }
            if (remote) {
              const chosen: PersistedChatTab = { ...cloned };
              delete chosen.executionHarness;
              delete chosen.executionHarnessExplicitlyChosen;
              const sourceHarness = resolvePersistedTabHarness(sourceTab);
              const chosenHarness =
                cloned.providerType === 'opencode'
                  ? 'opencode'
                  : resolvePersistedTabHarness(chosen);
              const providerChanged =
                cloned.providerType !== sourceTab.providerType;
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
                !sameSessionSource(cloned.model, sourceTab.model)
              ) {
                delete cloned.sdkSessionId;
                delete cloned.claudeForkSessionOnNextSend;
                if (cloned.forkedFrom) {
                  delete cloned.forkedFrom.resumePointRequired;
                  cloned.forkedFrom.modelContext = 'fresh';
                }
              }
            } else if (override?.clearSdkSessionId === true) {
              const hadSession = cloned.sdkSessionId !== undefined;
              delete cloned.sdkSessionId;
              delete cloned.claudeForkSessionOnNextSend;
              if (cloned.forkedFrom) {
                delete cloned.forkedFrom.resumePointRequired;
                if (
                  hadSession &&
                  resolvePersistedTabHarness(sourceTab) === 'claude'
                ) {
                  cloned.forkedFrom.modelContext = 'fresh';
                }
              }
            }
            if (truncated) {
              clearTruncatedForkUsage(cloned.usage);
              delete cloned.pendingPlanExit;
              delete cloned.pendingPlanExitRequestId;
              delete cloned.trackedPlanId;
              delete cloned.trackedPlanSource;
              delete cloned.trackedPlanReviewStatus;
              delete cloned.hasOutstandingProposal;
              if (
                resolvePersistedTabHarness(sourceTab) === 'claude' &&
                !cloned.sdkSessionId &&
                cloned.forkedFrom
              ) {
                cloned.forkedFrom.modelContext = 'fresh';
              }
            }
            stripForkLifecycleState(cloned, { stripApprovalState: true });
            cloned.approvalMode = override?.approvalMode ?? 'ask';
            selectedTabApprovalMode = cloned.approvalMode;
            cloned.newChatStartedWatcherPending = true;
          } else if (
            sourceTab.kind !== 'file' &&
            !selected &&
            resolvePersistedTabHarness(sourceTab) === 'codex'
          ) {
            if (override?.codexThreadId) {
              cloned.sdkSessionId = override.codexThreadId;
            } else {
              delete cloned.sdkSessionId;
            }
          }

          if (sourceTab.kind !== 'file') {
            const sourceCwd = sourceCwdOf(sourceTab.selectedRepoId);
            const destCwd = destinationCwdOf(cloned.selectedRepoId);
            const sourceMappedDestCwd = destinationCwdOf(
              sourceTab.selectedRepoId,
            );
            const sourceBranch = branchByRepo.get(
              repoKeyOf(sourceTab.selectedRepoId),
            );
            cloned.pendingSystemInstructions =
              withWorktreeRelocationInstruction(
                resolvePersistedTabHarness(sourceTab) !== 'opencode' &&
                  !truncated &&
                  sourceTab.pendingSystemInstructions
                  ? structuredClone(sourceTab.pendingSystemInstructions)
                  : undefined,
                sourceCwd,
                destCwd,
                {
                  ...(sourceBranch !== undefined ? { sourceBranch } : {}),
                  ...(destCwd !== sourceMappedDestCwd
                    ? { otherRepository: true as const }
                    : {}),
                },
              );
          }

          if (sourceTab.kind !== 'file') {
            cloned.pendingSystemInstructions =
              withChatAddressChangedInstruction(
                cloned.pendingSystemInstructions,
                projectChatAddress(
                  params.projectId,
                  params.destinationWorktreeId,
                  destId,
                ),
                projectChatAddress(
                  params.projectId,
                  params.sourceWorktreeId,
                  sourceTab.id,
                ),
              );
          }

          idMap.set(sourceTab.id, destId);
          tabBindings.push({
            sourceTabId: sourceTab.id,
            destinationTabId: destId,
            ...(built.relativeFilePath !== undefined
              ? { destinationRelativeFilePath: built.relativeFilePath }
              : {}),
          });
          clonedTabs.push(cloned);
        }

        if (clonedTabs.length === 0) {
          return { tabBindings: [] };
        }

        const lastActiveEditableChatId = source.tabsFile
          .lastActiveEditableChatId
          ? idMap.get(source.tabsFile.lastActiveEditableChatId)
          : undefined;
        const activeTabId =
          idMap.get(source.tabsFile.activeTabId) ?? clonedTabs[0]?.id ?? '';
        const destinationTabsFile = {
          version: 1 as const,
          tabs: clonedTabs,
          activeTabId,
          ...(lastActiveEditableChatId ? { lastActiveEditableChatId } : {}),
          ...(source.tabsFile.lastActiveChatProvider
            ? {
                lastActiveChatProvider: source.tabsFile.lastActiveChatProvider,
              }
            : {}),
        };

        if (sourceTabs.some((tab) => tab.transcript)) {
          const sourceChatIds = Object.fromEntries(
            Array.from(idMap.entries()).map(([from, to]) => [to, from]),
          );
          const throughMessageIds =
            params.selectedTab?.throughMessageId === undefined
              ? undefined
              : {
                  [params.selectedTab.destinationTabId]:
                    params.selectedTab.throughMessageId,
                };
          await repository.copyChats(
            sourceScope,
            destScope,
            {
              tabsFile: destinationTabsFile,
              archivesFile: { version: 1, archived: [] },
            },
            sourceChatIds,
            undefined,
            throughMessageIds,
            selectedSourceTabId === undefined
              ? undefined
              : (committedSourceTabs): void => {
                  refuseWithdrawnBranch();
                  const committed = committedSourceTabs.find(
                    (tab) => tab.id === selectedSourceTabId,
                  );
                  if (tightensBranch(committed?.approvalMode)) {
                    throw sourceApprovalChangedError();
                  }
                },
            undefined,
            'fork',
            { requestKey, format4Destination: 'any' },
          );
          if (selectedTabApprovalMode !== undefined) {
            const destination = await repository
              .getState(destScope)
              .catch(() => undefined);
            const held = destination?.tabsFile.tabs.find(
              (tab) => tab.id === params.selectedTab?.destinationTabId,
            )?.approvalMode;
            if (
              isApprovalMode(held) &&
              isApprovalModeDowngrade(selectedTabApprovalMode, held)
            )
              selectedTabApprovalMode = held;
          }
        } else if (
          !(await repository.hasMutation(destScope, fileOnlyMutationId))
        ) {
          const sourceTightening: { mode?: ApprovalMode } = {};
          let guardAcquired = false;
          const releaseSourceGuard =
            selectedSourceTabId === undefined
              ? undefined
              : await repository.acquireMutationGuard(
                  sourceScope,
                  (current, mutations) => {
                    if (!guardAcquired) {
                      guardAcquired = true;
                      const committed = current.tabsFile.tabs.find(
                        (tab) => tab.id === selectedSourceTabId,
                      );
                      if (tightensBranch(committed?.approvalMode)) {
                        throw sourceApprovalChangedError();
                      }
                      return;
                    }
                    for (const mutation of mutations) {
                      const mode =
                        mutation.type === 'tab.metadata_patched' &&
                        mutation.tabId === selectedSourceTabId
                          ? mutation.patch.approvalMode
                          : mutation.type === 'tab.created' &&
                              mutation.tab.id === selectedSourceTabId
                            ? mutation.tab.approvalMode
                            : undefined;
                      const held = sourceTightening.mode;
                      if (
                        tightensBranch(mode) &&
                        (held === undefined ||
                          isApprovalModeDowngrade(held, mode))
                      ) {
                        sourceTightening.mode = mode;
                      }
                    }
                  },
                );
          try {
            await repository.transactWith(
              destScope,
              () => {
                refuseWithdrawnBranch();
                if (sourceTightening.mode !== undefined) {
                  throw sourceApprovalChangedError();
                }
                return [
                  ...clonedTabs.map((tab) => ({
                    type: 'tab.created' as const,
                    tab,
                  })),
                  ...(activeTabId
                    ? [
                        {
                          type: 'tab.active_changed' as const,
                          activeTabId,
                          ...(lastActiveEditableChatId
                            ? { lastActiveEditableChatId }
                            : {}),
                          ...(source.tabsFile.lastActiveChatProvider
                            ? {
                                lastActiveChatProvider:
                                  source.tabsFile.lastActiveChatProvider,
                              }
                            : {}),
                        },
                      ]
                    : []),
                ];
              },
              { source: 'import', mutationId: fileOnlyMutationId },
            );
            const clampTo = sourceTightening.mode;
            const selectedDestinationTabId =
              params.selectedTab?.destinationTabId;
            if (
              clampTo !== undefined &&
              selectedDestinationTabId !== undefined
            ) {
              selectedTabApprovalMode = clampTo;
              await repository.transactWith(
                destScope,
                (current) => {
                  const branch = current.tabsFile.tabs.find(
                    (tab) => tab.id === selectedDestinationTabId,
                  );
                  if (!branch) return [];
                  if (
                    isApprovalMode(branch.approvalMode) &&
                    !isApprovalModeDowngrade(branch.approvalMode, clampTo)
                  ) {
                    selectedTabApprovalMode = branch.approvalMode;
                    return [];
                  }
                  return [
                    {
                      type: 'tab.metadata_patched' as const,
                      tabId: selectedDestinationTabId,
                      patch: { approvalMode: clampTo },
                    },
                  ];
                },
                {
                  source: 'import',
                  mutationId: `${fileOnlyMutationId}:approval-clamp`,
                },
              );
            }
          } finally {
            releaseSourceGuard?.();
          }
        }

        return {
          tabBindings,
          ...(selectedTabApprovalMode !== undefined
            ? { selectedTabApprovalMode }
            : {}),
        };
      });
    } catch (error) {
      if (error instanceof PrimaryChatProtectedError) {
        throw primaryProtectedError(error);
      }
      if (error instanceof CanopyOperationError) {
        throw error;
      }
      if (isRepositoryScopeDeletingError(error)) {
        throw chatScopeDeletingError();
      }
      translateChatReadError(error, 'list');
    }
  };

  return forkWorktree;
}

export function createDaemonChatWorktreeForkModule(
  options: DaemonChatWorktreeForkModuleOptions,
): RuntimeModule {
  const forkWorktree = createDaemonChatWorktreeForkHandler(options);
  return defineRuntimeModule({
    name: DAEMON_CHAT_WORKTREE_FORK_MODULE,
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        'core.chat.tabs.forkWorktree':
          CORE_CHAT_WORKTREE_FORK_INSTRUCTION_DEFINITIONS[
            'core.chat.tabs.forkWorktree'
          ],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.chat.tabs.forkWorktree': forkWorktree,
      },
      streams: {},
    },
  });
}
