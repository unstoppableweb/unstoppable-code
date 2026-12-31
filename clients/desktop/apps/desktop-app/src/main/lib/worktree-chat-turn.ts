import { modelDefaultsScope } from '@canopy/core-runtime/node/preferences/domain';
import { withoutStaleHarness } from '../canopy-runtime/chat-send-route-facts';
import { LEGACY_PERSISTENT_EFFORT_REFUSAL } from '../remote-control/host/persistent-effort-compatibility';
import { agentProcessIdleTimeoutMinutes } from '@canopy/desktop-shared/lib/agent-idle-timeout';
import { turnAccountResolution } from '@canopy/core-runtime/node/agent/session';
import { assertCoworkChatRootPresent } from './cowork-folder-guard';
import { clearPresentationTurn } from '@canopy/desktop-shared/node/lib/presentation-state';
import { chatVisualsPromptEligible } from './chat-visuals-feature-flag';
import { assertOpenCodeSelectionAvailable } from '../opencode/selection';
import { assertCopilotModelAvailable } from '../copilot/connection';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { type getOrCreateRoutedSession } from '@canopy/core-runtime/node/agent/session';
import { resolveManagedDelegationMode } from '../agents/delegation/gate';
import { logMainProcessError } from './main-process-logging';
import { basename } from 'node:path';
import type { BrowserWindow } from 'electron';
import { CHAT_LABEL, type WorkOwner } from '@canopy/protocol';
import {
  IPC_CHANNELS,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SINGLE_REPO_USAGE_REPO_ID,
  STANDALONE_CHAT_PROJECT_ID,
  WORKSPACE_ROOT_REPO_ID,
  WORKSPACE_ROOT_REPO_NAME,
  getExecutionHarnessForModel,
  isAgentModel,
  requireProviderForModel,
  normalizeAgentModelConfig,
  resolveModelAlias,
  resolveProviderModelConfig,
  type AgentModelConfig,
  type AiCreditsRoutingState,
  type AgentAuditLinkTarget,
  type AgentProviderType,
  type ApprovalMode,
  type ApprovalRule,
  type ChatModel,
  type ChatSendMessageRequest,
  type ChatTabPluginSelections,
  type FileReference,
  type PreferencesData,
  type UsageInitiationSource,
  type ThinkingLevel,
  type DeferredResourceSummary,
} from '@canopy/desktop-shared/types';
import { codexServiceTierForModelConfig } from '@canopy/execution-engine/lib/codex-model-config';
import { chatSurfaceUsesGlobalPluginDefaults } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import {
  appendUserOverallPreferencesBlock,
  buildUserOverallPreferencesBlock,
} from '@canopy/execution-engine/lib/global-instructions';
import type { DesktopExecutionObservabilityIngest } from '../observability/ingest';
import type { PipelinePackageCapabilityOverlay } from '@canopy/execution-engine/types/pipeline';
import {
  type ChatPairingCheck,
  type AuthorizedChatDispatch,
} from '../services/chat-dispatch-authorization';
import type { PersistedChatDispatchMetadata } from './chat-tabs-reader';
import {
  buildSessionKey,
  getSessionGlobalInstructionsSnapshot,
  chatHasNativeBackgroundWork,
  getSessionProviderType,
} from '@canopy/core-runtime/node/agent/session';
import {
  getSessionCodeGraphToolsAdvertised,
  getSessionSystemPromptAppend,
} from '@canopy/desktop-shared/node/agent/session/session-manager';
import { isHelperNoBillingSourceRefusalCached } from '../agents/no-billing-source-refusal';
import {
  captureSessionWorkOwner,
  resolveSessionWorkOwner,
} from '../agents/work-owner';
import {
  needsOwnerGatewayModelId,
  resolveOwnerGatewayModelId,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import { isCoworkWorkspace } from './workspace-registry';
import { resolveWorktreeCwd } from './resolve-worktree';
import { quickTurnModelConfig } from './quick-turn-model-config';
import { composeWorktreeRepoRules } from '../repo-rules/host';
import { selectSessionInstructions } from '../repo-rules/session';
import { readPreferencesFile } from '../lib/preferences-store';
import { resolveFreshPinHarness } from '../models/fresh-pin-harness';
import { requireLaneAwareDefaultSelection } from '../lib/default-model-lane-resolver';
import { resolveLaneSubstitutedProviderType } from './lane-substituted-provider';
import { sendToWindow } from './window-send';
import { readPersistedChatDispatchMetadata } from './chat-tabs-reader';
import { composeWorktreeSystemPrompt } from '@canopy/execution-engine/lib/canopy-tool-prompt/worktree-session';
import { buildWorktreeInjectedToolPrompt } from '../canopy-tools/prompting';
import { isCodeGraphAvailableForWorkspace } from './code-graph-availability';
import { buildCodeGraphAvailabilityPrompt } from './code-graph-availability-prompt';
import { chatAddressPrompt } from '@canopy/desktop-shared/lib/chat-address-prompt';
import { agentChatAddress } from './agent-chat-address';
import {
  buildCoworkDispatchSystemPromptAppend,
  buildLocalMemoryPromptNudge,
} from './cowork-chat-system-prompt';
import { buildPlanModeWorkspaceScopePrompt } from './plan-mode-workspace-scope';
import { resolveAgentModelRuntime } from '../agents/agent-model-runtime';
import { readWorkspaceConfig } from './workspace-persistence';
import { generateChatSummaryForProject } from '../ipc/standalone-chat';
import {
  BACKGROUND_HELPER_PRIORITIES,
  enqueueBackgroundHelperTask,
} from './background-helper-queue';
import type { MainHostedTurn } from '../canopy-runtime/daemon-chat-provider-event-route';
import { getChatStateService } from '../services/chat-state-service';
import { type ProviderEventIngestResult } from '../services/provider-event-admission';
import { canopyMemoryEnabled } from './canopy-memory-setting';
import { resolveLocalMemoryPolicy } from '../memory/local/policy';
import { TurnDispatchTiming } from './turn-dispatch-timing';
import { guardBotEntry } from '../bots/bot-entry-guard';

const activeTurnUserMessageIds = new Map<string, string>();
export function namedModelTurnProvider(
  model: ChatModel,
  providerType: AgentProviderType | undefined,
): AgentProviderType {
  return providerType ?? requireProviderForModel(model);
}

export function clearActiveTurnUserMessageId(
  projectId: string,
  worktreeId: string,
  chatId: string,
): void {
  const key = buildSessionKey(projectId, worktreeId, chatId);
  clearPresentationTurn(key, activeTurnUserMessageIds.get(key));
  activeTurnUserMessageIds.delete(key);
}
type ObservabilityIngestType = DesktopExecutionObservabilityIngest;

function resolveCodexPreferenceModelConfig(
  model: ChatModel | undefined,
  thinkingLevel: ThinkingLevel | undefined,
  defaults: PreferencesData['providerModelConfigDefaults'] | undefined,
): AgentModelConfig | undefined {
  if (!model || getExecutionHarnessForModel(model) !== 'codex') {
    return undefined;
  }

  return resolveProviderModelConfig('codex', { thinkingLevel }, defaults);
}

async function loadObservabilityIngest(): Promise<ObservabilityIngestType> {
  const { getExecutionObservabilityIngest } =
    await import('../observability/ingest');
  return getExecutionObservabilityIngest();
}

async function generateWorktreeChatSummary(
  userMessage: string,
  options: {
    model?: string;
    thinkingLevel?: ThinkingLevel;
    modelConfig?: AgentModelConfig;
    cwd: string;
    observabilityTaskKey: string;
    projectId?: string;
  },
): Promise<{
  text: string;
  fallback?: { reason: string; retryable?: boolean; skipped?: true };
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadInputTokens?: number;
    cacheCreationInputTokens?: number;
    totalCostUsd?: number;
    messageCount?: number;
    assistantMessageCount?: number;
  };
}> {
  return generateChatSummaryForProject(userMessage, options);
}

export type InitialChatTitleStore = Pick<
  ReturnType<typeof getChatStateService>,
  'getInitialChatTitlePrompt' | 'commitInitialChatTitle'
>;

export interface ScheduleChatSummaryOptions {
  projectId: string;
  worktreeId: string;
  chatId: string;
  cwd: string;
  getWindow: () => BrowserWindow | null;
  getAdditionalWindows?: () => Array<BrowserWindow | null>;
  linkTarget?: AgentAuditLinkTarget;
  standaloneChatProjectId?: string;
  workOwner?: Promise<WorkOwner | undefined>;
  titleStore?: InitialChatTitleStore;
}

const initialTitleRequests = new Set<string>();
const MAX_RETRYABLE_INITIAL_TITLE_FAILURES = 3;
const retryableInitialTitleFailures = new Map<string, number>();
const MAX_FAILED_INITIAL_TITLE_COMMITS = 3;
const failedInitialTitleCommits = new Map<string, number>();

function settleInitialTitleAttempts(key: string): void {
  retryableInitialTitleFailures.delete(key);
  failedInitialTitleCommits.delete(key);
}

export function scheduleChatSummary(options: ScheduleChatSummaryOptions): void {
  const scope = {
    projectId: options.projectId,
    worktreeId: options.worktreeId,
  };
  const key = JSON.stringify([
    options.projectId,
    options.worktreeId,
    options.chatId,
  ]);
  if (initialTitleRequests.has(key)) return;
  if (
    (failedInitialTitleCommits.get(key) ?? 0) >=
    MAX_FAILED_INITIAL_TITLE_COMMITS
  )
    return;
  initialTitleRequests.add(key);
  void (async (): Promise<void> => {
    const service = options.titleStore ?? getChatStateService();
    if (
      (await service.getInitialChatTitlePrompt(scope, options.chatId)) === null
    ) {
      settleInitialTitleAttempts(key);
      return;
    }
    await enqueueBackgroundHelperTask({
      priority: BACKGROUND_HELPER_PRIORITIES.chatMetadata,
      task: async (): Promise<void> => {
        const firstPrompt = await service.getInitialChatTitlePrompt(
          scope,
          options.chatId,
        );
        if (firstPrompt === null) {
          settleInitialTitleAttempts(key);
          return;
        }
        const prefs = await readPreferencesFile();
        const summaryModel = prefs.summaryModel;
        if (
          isHelperNoBillingSourceRefusalCached(
            {
              projectId: options.standaloneChatProjectId ?? options.projectId,
              model: summaryModel,
            },
            requireProviderForModel(summaryModel),
          )
        )
          return;
        const taskKey = `helper:chat-summary:${options.projectId}/${options.worktreeId}/${options.chatId}:${Date.now()}`;
        const summaryModelConfig = resolveCodexPreferenceModelConfig(
          summaryModel,
          prefs.summaryThinkingLevel,
          prefs.providerModelConfigDefaults,
        );
        const observabilityService = await loadObservabilityIngest();
        const hasBoundWorkOwner = Object.prototype.hasOwnProperty.call(
          options,
          'workOwner',
        );
        const workOwner = hasBoundWorkOwner
          ? ((await options.workOwner) ?? null)
          : undefined;
        observabilityService.startObservedTask(taskKey, {
          id: taskKey,
          eventType: 'chat_summary',
          status: 'running',
          provider: requireProviderForModel(summaryModel),
          label: `${CHAT_LABEL} Summary`,
          startedAt: new Date().toISOString(),
          model: summaryModel,
          serviceTier: summaryModelConfig
            ? codexServiceTierForModelConfig(summaryModelConfig)
            : undefined,
          tokens: {
            input: 0,
            output: 0,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
          },
          messageCount: 0,
          assistantMessageCount: 0,
          toolUseCount: 0,
          subAgentCount: 0,
          hasTranscript: false,
          toolCounts: {
            thinking: 0,
            bash: 0,
            read: 0,
            readLines: 0,
            writeEdit: 0,
            plan: 0,
            fileEdit: 0,
            fileAdd: 0,
            fileDelete: 0,
            search: 0,
            grep: 0,
            web: 0,
            agent: 0,
            workflow: 0,
            tasks: 0,
            taskStop: 0,
            skills: 0,
            monitor: 0,
            claude: 0,
            scheduleWakeup: 0,
            askUser: 0,
            scriptOutput: 0,
            watcher: 0,
            canopy: 0,
            graph: 0,
            appAdvisor: 0,
            pipelineEditor: 0,
            mcp: 0,
            other: 0,
          },
          projectId: options.projectId,
          worktreeId: options.worktreeId,
          chatId: options.chatId,
          linkTarget: options.linkTarget ?? {
            page: 'main',
            kind: 'worktree-chat',
            projectId: options.projectId,
            worktreeId: options.worktreeId,
            chatId: options.chatId,
          },
        });
        await generateWorktreeChatSummary(firstPrompt, {
          model: summaryModel,
          thinkingLevel: prefs.summaryThinkingLevel,
          modelConfig: summaryModelConfig,
          cwd: options.cwd,
          observabilityTaskKey: taskKey,
          projectId: options.standaloneChatProjectId ?? options.projectId,
          ...(hasBoundWorkOwner ? { workOwner } : {}),
        })
          .then(async (result) => {
            if (result.fallback?.skipped === true) {
              observabilityService.finalizeObservedTask(
                taskKey,
                'cancelled',
                result.fallback.reason,
                result.usage,
              );
              return;
            }
            if (result.fallback?.retryable === true) {
              const failures =
                (retryableInitialTitleFailures.get(key) ?? 0) + 1;
              if (failures < MAX_RETRYABLE_INITIAL_TITLE_FAILURES) {
                retryableInitialTitleFailures.set(key, failures);
                observabilityService.finalizeObservedTask(
                  taskKey,
                  'failure',
                  result.fallback.reason,
                  result.usage,
                );
                return;
              }
            }
            let settled = false;
            let committed = false;
            try {
              const applied = await service.commitInitialChatTitle(
                scope,
                options.chatId,
                result.text,
              );
              settled = true;
              settleInitialTitleAttempts(key);
              committed = applied;
              if (!applied) {
                observabilityService.finalizeObservedTask(
                  taskKey,
                  result.fallback ? 'failure' : 'cancelled',
                  result.fallback?.reason ??
                    'Initial chat title no longer eligible.',
                  result.usage,
                );
                return;
              }
              const payload = {
                projectId: options.projectId,
                worktreeId: options.worktreeId,
                chatId: options.chatId,
                description: result.text,
              };
              sendToWindow(
                options.getWindow(),
                IPC_CHANNELS.chatTabDescriptionUpdated,
                payload,
              );
              for (const additionalWindow of options.getAdditionalWindows?.() ??
                []) {
                sendToWindow(
                  additionalWindow,
                  IPC_CHANNELS.chatTabDescriptionUpdated,
                  payload,
                );
              }
              if (options.standaloneChatProjectId) {
                sendToWindow(
                  options.getWindow(),
                  IPC_CHANNELS.standaloneChatMetaUpdated,
                  {
                    projectId: options.standaloneChatProjectId,
                    chatId: options.chatId,
                    description: result.text,
                  },
                );
              }
              observabilityService.finalizeObservedTask(
                taskKey,
                result.fallback ? 'failure' : 'success',
                result.fallback?.reason,
                result.usage,
              );
            } catch (error) {
              if (!settled) {
                failedInitialTitleCommits.set(
                  key,
                  (failedInitialTitleCommits.get(key) ?? 0) + 1,
                );
              }
              observabilityService.finalizeObservedTask(
                taskKey,
                'failure',
                error instanceof Error ? error.message : String(error),
                result.usage,
              );
              // eslint-disable-next-line no-console
              console.warn(
                committed
                  ? '[chat-summary] Initial title committed but projection failed'
                  : '[chat-summary] Initial title failed to commit',
                error,
              );
            }
          })
          .catch((error: unknown) => {
            observabilityService.finalizeObservedTask(
              taskKey,
              'failure',
              error instanceof Error ? error.message : String(error),
            );
          });
      },
    });
  })()
    .catch((error: unknown) => {
      // eslint-disable-next-line no-console
      console.warn('[chat-summary] Initial naming failed', error);
    })
    .finally(() => {
      initialTitleRequests.delete(key);
    });
}

export interface DispatchWorktreeChatTurnOptions<
  TBeforeResult extends boolean | void | ProviderEventIngestResult =
    | boolean
    | void
    | ProviderEventIngestResult,
> {
  authorization?: AuthorizedChatDispatch;
  canCommit?: ChatPairingCheck;
  mainHosted?: MainHostedTurn;
  claimMainHosted?: (instructionsSnapshot: string) => Promise<void>;
  turnDispatchTiming?: TurnDispatchTiming;
  useLiveSessionSettings?: true;
  typedSteerRequest?: ChatSendMessageRequest;
  legacyCodexEffort?: true;
  turnOverride?: ChatSendMessageRequest['turnOverride'];
  requiredAccountProxyConnectionId?: string;
  countsTowardSkillUsage?: boolean;
  managedDelegationDeliveryId?: string;
  watcherFired?: ChatSendMessageRequest['watcherFired'];
  asyncQuestionId?: ChatSendMessageRequest['asyncQuestionId'];
  internalRow?: ChatSendMessageRequest['internalRow'];
  projectId: string;
  worktreeId: string;
  chatId: string;
  userMessageId: string;
  text: string;
  planMode: boolean;
  approvalMode?: ApprovalMode;
  sessionApprovalRules?: ApprovalRule[];
  admittedApproval?: ChatSendMessageRequest['admittedApproval'];
  modelConfig?: AgentModelConfig;
  thinkingLevel?: ThinkingLevel;
  model?: ChatModel;
  modelSelectionMode?: ChatSendMessageRequest['modelSelectionMode'];
  providerType?: AgentProviderType;
  executionHarness?: ChatSendMessageRequest['executionHarness'];
  modelRouting?: ChatSendMessageRequest['modelRouting'];
  pluginSelections?: ChatTabPluginSelections;
  packageOverlay?: PipelinePackageCapabilityOverlay;
  deferredToolsAllowed?: boolean;
  sdkSessionId?: string;
  globalInstructionsSnapshot?: string;
  codexReconstructionSeedId?: string;
  claudeForkSession?: boolean;
  claudeForkResumeAt?: string;
  claudeForkStartsFresh?: boolean;
  startFreshSession?: true;
  claudeForkToolResults?: ChatSendMessageRequest['claudeForkToolResults'];
  codexProposalMode?: 'optional' | 'required';
  codexFastModeEnabled?: boolean;
  quickTurn?: ChatSendMessageRequest['quickTurn'];
  fileReferences?: FileReference[];
  attachmentPaths?: string[];
  attachmentPromptContexts?: ChatSendMessageRequest['attachmentPromptContexts'];
  inputMode?: 'typed' | 'voice';
  agentSent?: ChatSendMessageRequest['agentSent'];
  hiddenContext?: ChatSendMessageRequest['hiddenContext'];
  pendingSystemInstructions?: ChatSendMessageRequest['pendingSystemInstructions'];
  activePlan?: ChatSendMessageRequest['activePlan'];
  selectedRepoId?: string;
  initiationSource?: UsageInitiationSource;
  automationDispatch?: ChatSendMessageRequest['automationDispatch'];
  turnTrigger?: UsageInitiationSource;
  turnSource?: ChatSendMessageRequest['turnSource'];
  watcherDeliveryId?: ChatSendMessageRequest['watcherDeliveryId'];
  autoResume?: ChatSendMessageRequest['autoResume'];
  resumesInterruptedTurn?: ChatSendMessageRequest['resumesInterruptedTurn'];
  delegationNoticeBatchId?: ChatSendMessageRequest['delegationNoticeBatchId'];
  agentSenderProvenance?: ChatSendMessageRequest['agentSenderProvenance'];
  automationName?: ChatSendMessageRequest['automationName'];
  nativeAutomationRunInputId?: ChatSendMessageRequest['nativeAutomationRunInputId'];
  nativeAutomationScheduleId?: ChatSendMessageRequest['nativeAutomationScheduleId'];
  executionContext?: string;
  startsNewTrackedChat?: boolean;
  startsNewSession?: true;
  aiCreditsRouting?: AiCreditsRoutingState;
  subscriptionBillingOverride?: boolean;
  getWindow: () => BrowserWindow | null;
  onChatEvent?: (event: {
    projectId: string;
    worktreeId: string;
    chatId: string;
    data: unknown;
    isTerminalEvent: boolean;
    beforeChatEventResult?: TBeforeResult;
    ingestResult?: ProviderEventIngestResult;
  }) => void;
  onBeforeChatEvent: (event: {
    projectId: string;
    worktreeId: string;
    chatId: string;
    data: unknown;
    sequenceNamespace: string;
    sequence: number;
    turnUserMessageId?: string;
    providerType?: AgentProviderType;
    onCommitQueued?: () => void;
  }) => Promise<TBeforeResult>;
  onTurnAccepted?: (accepted?: { sessionDisposed: boolean }) => void;
  admissionSignal?: AbortSignal;
  skipBranchNaming?: boolean;
  hiddenDeferredContinuation?: boolean;
  deferredToolsReloadEnabledResources?: DeferredResourceSummary[];
  providerEventSequenceNamespace?: string;
}

async function buildWorktreeSystemPromptAppend(options: {
  projectId: string;
  worktreeId: string;
  selectedRepoId?: string;
  providerPromptKind:
    | 'claude'
    | 'codex'
    | 'cursor'
    | 'copilot'
    | 'antigravity'
    | 'opencode';
  planMode: boolean;
  codeGraphToolsAdvertised: boolean;
  localMemoryEnabled: boolean;
  includeChatVisuals: boolean;
}): Promise<string> {
  const codeGraphEnabled =
    options.providerPromptKind !== 'cursor' &&
    options.providerPromptKind !== 'copilot' &&
    options.providerPromptKind !== 'antigravity' &&
    options.providerPromptKind !== 'opencode' &&
    options.codeGraphToolsAdvertised &&
    isCodeGraphAvailableForWorkspace(options.projectId);
  const omitAppToolGuidance =
    options.providerPromptKind === 'cursor' ||
    options.providerPromptKind === 'copilot' ||
    options.providerPromptKind === 'antigravity' ||
    options.providerPromptKind === 'opencode';
  const toolPrompt = omitAppToolGuidance
    ? ''
    : buildWorktreeInjectedToolPrompt(
        options.providerPromptKind,
        codeGraphEnabled,
        true,
        options.includeChatVisuals,
      );
  const codeGraphAvailabilityPrompt = codeGraphEnabled
    ? buildCodeGraphAvailabilityPrompt(options.projectId, options.worktreeId, {
        liveAvailable: codeGraphEnabled,
        toolsAdvertised: options.codeGraphToolsAdvertised,
      })
    : undefined;
  const planScope = options.planMode
    ? await buildPlanModeWorkspaceScopePrompt(
        options.projectId,
        options.selectedRepoId,
      )
    : undefined;
  const memoryPolicy = await resolveLocalMemoryPolicy(options);
  const localMemoryPrompt = buildLocalMemoryPromptNudge(
    !omitAppToolGuidance && options.localMemoryEnabled,
    memoryPolicy.kind === 'scoped' && memoryPolicy.privateMemory,
  );
  return composeWorktreeSystemPrompt({
    toolPrompt,
    codeGraphAvailability: codeGraphAvailabilityPrompt,
    planScope,
    memoryNudge: localMemoryPrompt,
  });
}

export async function resolveUsageChatScope(options: {
  projectId: string;
  isCoworkChat: boolean;
  selectedRepoId?: string;
}): Promise<{ repoId?: string; repoLabel?: string }> {
  if (options.isCoworkChat) {
    return {};
  }
  const config = await readWorkspaceConfig(options.projectId).catch(() => null);
  if (!config) {
    return {};
  }
  if (config.type === 'single-repo') {
    return {
      repoId: SINGLE_REPO_USAGE_REPO_ID,
      repoLabel: config.repoPath ? basename(config.repoPath) : 'Repository',
    };
  }
  const selectedRepoId = options.selectedRepoId ?? WORKSPACE_ROOT_REPO_ID;
  if (selectedRepoId === WORKSPACE_ROOT_REPO_ID) {
    return config.sourceRepoPath
      ? {
          repoId: WORKSPACE_ROOT_REPO_ID,
          repoLabel: WORKSPACE_ROOT_REPO_NAME,
        }
      : {};
  }
  const repo = config.repos.find((entry) => entry.id === selectedRepoId);
  return repo ? { repoId: repo.id, repoLabel: repo.name } : {};
}

export interface PreparedWorktreeTurnSessionConfiguration {
  codeGraphToolsAdvertised: boolean;
  systemPromptAppend: string;
  sessionSystemPromptAppend: string;
  globalInstructionsBlock: string;
  runtime: Awaited<ReturnType<typeof resolveAgentModelRuntime>> | undefined;
  runtimeProviderType: AgentProviderType;
  runtimeModel: ChatModel | undefined;
  effectiveModelConfig: ReturnType<typeof resolveProviderModelConfig>;
  liveModelConfig: ReturnType<typeof resolveProviderModelConfig>;
  managedDelegationMode: PreferencesData['managedDelegationMode'];
  managedDelegationMaxConcurrent: PreferencesData['managedDelegationMaxConcurrent'];
  managedDelegationMaxDepth: PreferencesData['managedDelegationMaxDepth'];
  managedDelegationLifetimeLimit: PreferencesData['managedDelegationLifetimeLimit'];
  codexPreferences: PreferencesData | null;
  rtkEnabled: boolean;
}

export interface PreparedWorktreeTurnSession {
  cwd: string;
  sessionKey: string;
  existingCodeGraphToolsAdvertised: boolean | undefined;
  currentCodeGraphToolsAvailable: boolean;
  persistedDispatchMetadata: PersistedChatDispatchMetadata;
  selectedModel: ChatModel | undefined;
  effectiveProviderType: AgentProviderType;
  effectiveExecutionHarness: NonNullable<
    ChatSendMessageRequest['executionHarness']
  >;
  deferredToolsAllowed: boolean;
  resolveSessionConfiguration(
    this: void,
    advertised: boolean,
  ): Promise<PreparedWorktreeTurnSessionConfiguration>;
  get sessionConfiguration(): PreparedWorktreeTurnSessionConfiguration;
  set sessionConfiguration(
    configuration: PreparedWorktreeTurnSessionConfiguration,
  );
  buildSessionOptions(
    this: void,
  ): Parameters<typeof getOrCreateRoutedSession>[0];
}

export async function prepareWorktreeTurnSession<
  TBeforeResult extends boolean | void | ProviderEventIngestResult =
    | boolean
    | void
    | ProviderEventIngestResult,
>(
  requestedOptions: DispatchWorktreeChatTurnOptions<TBeforeResult>,
  timing?: TurnDispatchTiming,
  preparationOptions: {
    checkModelAvailability?: boolean;
    beforeSessionConfiguration?: () => Promise<void>;
  } = {},
): Promise<PreparedWorktreeTurnSession> {
  const turnOwnerSession = {
    projectId: requestedOptions.projectId,
    worktreeId: requestedOptions.worktreeId,
    chatId: requestedOptions.chatId,
    ...(requestedOptions.executionContext === undefined
      ? {}
      : { executionContext: requestedOptions.executionContext }),
  };
  let turnOwner: WorkOwner | undefined;
  let options = requestedOptions;
  if (
    requestedOptions.model !== undefined &&
    needsOwnerGatewayModelId(requestedOptions.model)
  ) {
    captureSessionWorkOwner(turnOwnerSession);
    turnOwner = await resolveSessionWorkOwner(turnOwnerSession);
    options = {
      ...requestedOptions,
      model: resolveOwnerGatewayModelId(requestedOptions.model, turnOwner),
    };
  }
  const turnDispatchTiming =
    timing ?? options.turnDispatchTiming ?? new TurnDispatchTiming();
  await assertCoworkChatRootPresent(options.projectId, options.worktreeId);
  const isCoworkChat = isCoworkWorkspace(options.projectId);
  const isLegacyStandalone = options.projectId === STANDALONE_CHAT_PROJECT_ID;
  const isPlanExplore = options.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID;
  await guardBotEntry(options.projectId);
  const cwd = resolveWorktreeCwd(
    options.projectId,
    options.worktreeId,
    options.selectedRepoId,
  );
  const sessionKey = buildSessionKey(
    options.projectId,
    options.worktreeId,
    options.chatId,
  );
  const existingCodeGraphToolsAdvertised = getSessionCodeGraphToolsAdvertised(
    options.projectId,
    options.worktreeId,
    options.chatId,
  );
  const currentCodeGraphToolsAvailable =
    !isCoworkChat &&
    !isPlanExplore &&
    isCodeGraphAvailableForWorkspace(options.projectId);
  const persistedDispatchMetadata = withoutStaleHarness(
    await turnDispatchTiming.measure('dispatch_metadata', () =>
      readPersistedChatDispatchMetadata(
        options.projectId,
        options.worktreeId,
        options.chatId,
      ).catch(
        (): PersistedChatDispatchMetadata =>
          ({}) satisfies PersistedChatDispatchMetadata,
      ),
    ),
    options,
  );
  const preferences = await readPreferencesFile().catch(() => null);
  const canopyMemory =
    preferences !== null && (await canopyMemoryEnabled(preferences));
  const laneDefault =
    options.model === undefined && preferences
      ? await requireLaneAwareDefaultSelection(
          preferences,
          modelDefaultsScope({ coworkProject: isCoworkChat }),
          { workspaceId: options.projectId },
          options.providerType,
          false,
        )
      : undefined;
  const selectedModel = options.model ?? laneDefault?.model;
  const laneSubstitutedProviderType = resolveLaneSubstitutedProviderType({
    explicitModel: options.model,
    requestedProviderType: options.providerType,
    selectedModel,
  });
  const effectiveProviderType =
    laneSubstitutedProviderType ??
    (options.model !== undefined
      ? namedModelTurnProvider(options.model, options.providerType)
      : (options.providerType ??
        (selectedModel ? requireProviderForModel(selectedModel) : 'claude')));
  const deferredToolsAllowed =
    options.deferredToolsAllowed ??
    persistedDispatchMetadata.deferredToolsAllowed ??
    persistedDispatchMetadata.unreadFields?.includes('deferredToolsAllowed') !==
      true;
  const effectiveExecutionHarness =
    (laneSubstitutedProviderType && selectedModel
      ? resolveFreshPinHarness(selectedModel, { intent: 'turn-routing' })
      : undefined) ??
    persistedDispatchMetadata.executionHarness ??
    (persistedDispatchMetadata.model
      ? resolveFreshPinHarness(persistedDispatchMetadata.model, {
          intent: 'turn-routing',
        })
      : undefined) ??
    (selectedModel
      ? resolveFreshPinHarness(selectedModel, { intent: 'turn-routing' })
      : undefined) ??
    (effectiveProviderType === 'codex' ? 'codex' : 'claude');
  if (
    options.executionHarness !== undefined &&
    options.executionHarness !== effectiveExecutionHarness &&
    laneSubstitutedProviderType === undefined
  ) {
    throw new Error(
      `Chat execution harness "${options.executionHarness}" does not match host-owned routing "${effectiveExecutionHarness}"`,
    );
  }
  if (
    preparationOptions.checkModelAvailability !== false &&
    effectiveExecutionHarness === 'opencode'
  ) {
    await assertOpenCodeSelectionAvailable({
      model: selectedModel ?? persistedDispatchMetadata.model,
      session: {
        projectId: options.projectId,
        worktreeId: options.worktreeId,
        chatId: options.chatId,
        ...(options.executionContext === undefined
          ? {}
          : { executionContext: options.executionContext }),
      },
    });
  }
  if (
    preparationOptions.checkModelAvailability !== false &&
    effectiveExecutionHarness === 'copilot'
  ) {
    await assertCopilotModelAvailable(
      selectedModel ?? persistedDispatchMetadata.model,
    );
  }
  await preparationOptions.beforeSessionConfiguration?.();
  const normalizedModelConfig = normalizeAgentModelConfig(
    options.modelConfig,
    'chat',
  );
  let repoRulesBlockPromise: Promise<string> | undefined;
  const resolveSessionConfiguration = async (
    advertised: boolean,
  ): Promise<PreparedWorktreeTurnSessionConfiguration> => {
    const providerPromptKind = effectiveExecutionHarness;
    const codeGraphToolsAdvertised =
      effectiveExecutionHarness !== 'cursor' && advertised;
    const coworkMemoryPolicy = isCoworkChat
      ? await resolveLocalMemoryPolicy(options)
      : null;
    const systemPromptBody = isCoworkChat
      ? buildCoworkDispatchSystemPromptAppend(
          providerPromptKind,
          canopyMemory,
          coworkMemoryPolicy?.kind === 'scoped' &&
            coworkMemoryPolicy.privateMemory,
          chatVisualsPromptEligible(effectiveProviderType, 'cowork'),
        )
      : await buildWorktreeSystemPromptAppend({
          projectId: options.projectId,
          worktreeId: options.worktreeId,
          selectedRepoId: options.selectedRepoId,
          providerPromptKind,
          planMode: options.planMode,
          codeGraphToolsAdvertised,
          localMemoryEnabled: canopyMemory,
          includeChatVisuals: chatVisualsPromptEligible(
            effectiveProviderType,
            'worktree',
          ),
        });
    const systemPromptAppend = `${systemPromptBody}\n\n${chatAddressPrompt(
      agentChatAddress(options.projectId, options.worktreeId, options.chatId),
    )}`;
    if (
      turnOwner === undefined &&
      selectedModel &&
      isAgentModel(selectedModel)
    ) {
      captureSessionWorkOwner(turnOwnerSession);
      turnOwner = await resolveSessionWorkOwner(turnOwnerSession);
    }
    const runtime = selectedModel
      ? await resolveAgentModelRuntime({
          projectId: options.projectId,
          model: selectedModel,
          systemPromptAppend,
          pluginSelections: options.pluginSelections,
          providerType: effectiveProviderType,
          executionHarness: effectiveExecutionHarness,
          ...(turnOwner && { owner: turnOwner }),
        })
      : undefined;
    const runtimeProviderType = runtime?.providerType ?? effectiveProviderType;
    const runtimeModel = runtime?.runtimeModel ?? selectedModel;
    const chatGlobalInstructions = preferences?.globalInstructions?.chats;
    const currentGlobalInstructionsBlock = chatGlobalInstructions
      ? buildUserOverallPreferencesBlock(chatGlobalInstructions, {
          harness: runtimeProviderType,
          model: resolveModelAlias(runtimeModel ?? ''),
          workspaceType: isCoworkChat ? 'cowork' : 'code',
        })
      : '';
    const resumingProviderSession =
      options.sdkSessionId !== undefined &&
      laneSubstitutedProviderType === undefined;
    const globalInstructionsBlock = await selectSessionInstructions({
      provider: runtimeProviderType,
      isInteractiveCode:
        !isCoworkChat &&
        !isLegacyStandalone &&
        !isPlanExplore &&
        !isBotProjectId(options.projectId) &&
        !options.hiddenDeferredContinuation &&
        (options.initiationSource === undefined ||
          options.initiationSource === 'user'),
      resumed: resumingProviderSession,
      saved: options.globalInstructionsSnapshot,
      active:
        !(options.mainHosted && options.startFreshSession) &&
        laneSubstitutedProviderType === undefined
          ? getSessionGlobalInstructionsSnapshot(
              options.projectId,
              options.worktreeId,
              options.chatId,
            )
          : undefined,
      activeProvider: getSessionProviderType(
        options.projectId,
        options.worktreeId,
        options.chatId,
      ),
      currentGlobal: currentGlobalInstructionsBlock,
      compose: () => {
        repoRulesBlockPromise ??= composeWorktreeRepoRules(
          options.projectId,
          options.worktreeId,
          options.selectedRepoId,
        );
        return repoRulesBlockPromise;
      },
      onComposeError: (error) =>
        logMainProcessError(
          '[repo-rules] Repository rules were not composed for the session',
          error,
        ),
    });
    const composedSystemPromptAppend =
      appendUserOverallPreferencesBlock(
        runtime?.systemPromptAppend ?? systemPromptAppend,
        globalInstructionsBlock,
      ) ?? systemPromptAppend;
    const chatModelConfig = resolveProviderModelConfig(
      effectiveExecutionHarness,
      {
        thinkingLevel: options.thinkingLevel ?? laneDefault?.thinkingLevel,
        modelConfig: {
          ...(normalizedModelConfig ?? {}),
          ...(normalizedModelConfig?.fastMode === undefined &&
          typeof options.codexFastModeEnabled === 'boolean'
            ? { fastMode: options.codexFastModeEnabled }
            : {}),
        },
      },
      preferences?.providerModelConfigDefaults,
    );
    const effectiveModelConfig = options.quickTurn
      ? quickTurnModelConfig(chatModelConfig, effectiveExecutionHarness)
      : chatModelConfig;
    if (
      options.legacyCodexEffort &&
      chatModelConfig.thinkingLevel === 'persistent'
    )
      throw new Error(LEGACY_PERSISTENT_EFFORT_REFUSAL);
    if (
      chatModelConfig.thinkingLevel === 'persistent' &&
      (options.modelSelectionMode === 'auto' ||
        !options.model ||
        options.model !== selectedModel ||
        effectiveExecutionHarness !== 'codex')
    ) {
      throw new Error('Choose a specific Codex model to use Persistent.');
    }
    const liveModelConfig = chatModelConfig;
    const liveInstructions =
      options.useLiveSessionSettings &&
      chatHasNativeBackgroundWork(
        options.projectId,
        options.worktreeId,
        options.chatId,
      )
        ? getSessionSystemPromptAppend(
            options.projectId,
            options.worktreeId,
            options.chatId,
          )
        : undefined;
    return {
      codeGraphToolsAdvertised,
      systemPromptAppend: composedSystemPromptAppend,
      sessionSystemPromptAppend:
        liveInstructions ?? runtime?.systemPromptAppend ?? systemPromptAppend,
      globalInstructionsBlock,
      runtime,
      runtimeProviderType,
      runtimeModel,
      effectiveModelConfig,
      liveModelConfig,
      managedDelegationMode: preferences?.managedDelegationMode,
      managedDelegationMaxConcurrent:
        preferences?.managedDelegationMaxConcurrent,
      managedDelegationMaxDepth: preferences?.managedDelegationMaxDepth,
      managedDelegationLifetimeLimit:
        preferences?.managedDelegationLifetimeLimit,
      codexPreferences:
        effectiveExecutionHarness === 'codex' ? preferences : null,
      rtkEnabled:
        effectiveExecutionHarness === 'claude' ||
        effectiveExecutionHarness === 'copilot' ||
        effectiveExecutionHarness === 'opencode' ||
        effectiveExecutionHarness === 'cursor'
          ? preferences?.rtkEnabled !== false
          : false,
    };
  };

  let sessionConfiguration = await turnDispatchTiming.measure(
    'session_config',
    () =>
      resolveSessionConfiguration(
        existingCodeGraphToolsAdvertised ?? currentCodeGraphToolsAvailable,
      ),
  );

  const buildSessionOptions = (): Parameters<
    typeof getOrCreateRoutedSession
  >[0] => ({
    cwd,
    projectId: options.projectId,
    worktreeId: options.worktreeId,
    chatId: options.chatId,
    ...(options.executionContext === undefined
      ? {}
      : { executionContext: options.executionContext }),
    planMode: options.planMode,
    codexProposalMode: options.codexProposalMode,
    thinkingLevel: sessionConfiguration.effectiveModelConfig.thinkingLevel,
    modelConfig: sessionConfiguration.effectiveModelConfig,
    requiredAccountProxyConnectionId: options.requiredAccountProxyConnectionId,
    model: sessionConfiguration.runtimeModel,
    selectedModel,
    ...(laneSubstitutedProviderType
      ? {}
      : {
          sdkSessionId: options.sdkSessionId,
          codexReconstructionSeedId: options.codexReconstructionSeedId,
        }),
    ...(options.claudeForkSession ? { claudeForkSession: true } : {}),
    ...(options.claudeForkSession && options.claudeForkResumeAt
      ? { claudeForkResumeAt: options.claudeForkResumeAt }
      : {}),
    ...(options.claudeForkSession &&
    options.claudeForkResumeAt &&
    options.claudeForkToolResults?.length
      ? { claudeForkToolResults: options.claudeForkToolResults }
      : {}),
    ...(options.claudeForkStartsFresh ? { claudeForkStartsFresh: true } : {}),
    pluginSelections:
      sessionConfiguration.runtime?.pluginSelections ??
      options.pluginSelections,
    ...(options.packageOverlay
      ? { packageOverlay: options.packageOverlay }
      : {}),
    ...turnAccountResolution(options),
    applyGlobalPluginDefaults: chatSurfaceUsesGlobalPluginDefaults(
      options.projectId,
    ),
    deferredToolsAllowed,
    systemPromptAppend: sessionConfiguration.sessionSystemPromptAppend,
    globalInstructionsBlock: sessionConfiguration.globalInstructionsBlock,
    globalInstructionsSnapshot:
      options.sdkSessionId !== undefined &&
      laneSubstitutedProviderType === undefined
        ? sessionConfiguration.globalInstructionsBlock
        : undefined,
    managedDelegationSurface:
      !isCoworkChat && !isPlanExplore ? 'worktree-chat' : undefined,
    managedDelegationMaxConcurrent:
      sessionConfiguration.managedDelegationMaxConcurrent,
    managedDelegationMaxDepth: sessionConfiguration.managedDelegationMaxDepth,
    managedDelegationLifetimeLimit:
      sessionConfiguration.managedDelegationLifetimeLimit,
    managedDelegationMode:
      !isCoworkChat && !isPlanExplore
        ? resolveManagedDelegationMode(
            sessionConfiguration.managedDelegationMode,
          )
        : undefined,
    providerType: sessionConfiguration.runtimeProviderType,
    executionHarness: effectiveExecutionHarness,
    codeGraphToolsAdvertised: sessionConfiguration.codeGraphToolsAdvertised,
    codexAppServerIdleTimeoutMinutes: sessionConfiguration.codexPreferences
      ? agentProcessIdleTimeoutMinutes(sessionConfiguration.codexPreferences)
      : undefined,
    codexMaxConcurrentSubagents:
      sessionConfiguration.codexPreferences?.codexMaxConcurrentSubagents,
    codexMultiAgentEnabled: isCoworkChat
      ? sessionConfiguration.codexPreferences
          ?.codexMultiAgentStandaloneChatsEnabled
      : sessionConfiguration.codexPreferences
          ?.codexMultiAgentWorktreeChatsEnabled,
    rtkEnabled: sessionConfiguration.rtkEnabled,
    ...(options.aiCreditsRouting
      ? { aiCreditsRouting: options.aiCreditsRouting }
      : {}),
    ...(options.subscriptionBillingOverride
      ? { subscriptionBillingOverride: true }
      : {}),
  });

  return {
    cwd,
    sessionKey,
    existingCodeGraphToolsAdvertised,
    currentCodeGraphToolsAvailable,
    persistedDispatchMetadata,
    selectedModel,
    effectiveProviderType,
    effectiveExecutionHarness,
    deferredToolsAllowed,
    resolveSessionConfiguration,
    get sessionConfiguration(): PreparedWorktreeTurnSessionConfiguration {
      return sessionConfiguration;
    },
    set sessionConfiguration(
      configuration: PreparedWorktreeTurnSessionConfiguration,
    ) {
      sessionConfiguration = configuration;
    },
    buildSessionOptions,
  };
}
