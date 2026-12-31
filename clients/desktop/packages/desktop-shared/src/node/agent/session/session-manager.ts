import { randomUUID } from 'node:crypto';
import type { ChildToolLiveness } from '@canopy/agent-transcript';
import {
  wakeLockHolder,
  wakeLockHolderKey,
} from '@canopy/core-runtime/power/wake-lock-policy';
import { agentHostHooks } from '@canopy/core-runtime/node/agent/host-hooks';
import {
  getChatTurnOwnership,
  shouldHoldChatWake,
  type ChatTurnOwnershipSnapshot,
} from '@canopy/core-runtime/node/chat/queue/chat-turn-ownership';
import { isCoworkWorkspace } from '@canopy/core-runtime/node/workspace/workspace-registry';
import {
  assertWorkspaceTargetRuntimeStartAllowed,
  withWorkspaceTargetRuntimeStartReservation,
} from '@canopy/core-runtime/node/workspace/workspace-target-exclusion';
import {
  SessionUnavailableForTaskStopError,
  accountResolutionSignature,
  activeDelegationCount,
  agentSessionHostPort,
  anyChatTurnLivenessProbe,
  buildChatSessionKey,
  closeDelegationScope,
  hasDelegationLifecycle,
  hasLiveDelegations,
  isSessionUnavailableForTaskStopError,
  needsDelegationScopeClose,
  notifySteeringEligibilityChanged,
  onAgentSessionHostPortConfigured,
  parseChatSessionKey as parseSessionKey,
  revokeDelegationLifecycle,
  withArtifactRepublishRunNote,
  type AgentProvider,
  type AgentSession,
  type AgentSessionHostInterfacePort,
  type AgentSessionOptions,
  type SessionInterruptedChatRecord,
  type SessionProviderRunDescriptor,
} from '@canopy/core-runtime/node/agent/session';
import {
  isGatewayOnlyModel,
  needsOwnerGatewayModelId,
  resolveGatewayModelEntry,
  resolveOwnerGatewayModelId,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import { appendUserOverallPreferencesBlock } from '@canopy/execution-engine/lib/global-instructions';
import { mcpHttpAuthTargetKey } from '@canopy/execution-engine/lib/mcp-http-auth';
import { getRawOpenCodeModelId } from '@canopy/execution-engine/lib/opencode-models';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import type { InterfaceToolName } from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type {
  GatewayModelEntry,
  WorkOwner,
} from '@canopy/protocol/llm-gateway';
import type { ChatSteeringCapabilities } from '@canopy/protocol/remote-control/shell';
import {
  isStricterApprovalMode,
  limitAllowRules,
  sendDenyRulesBeyond,
  sessionApprovalRulesWithin,
} from '../../../lib/send-approval-narrowing';
import {
  WORKFLOW_RUN_ID_RE,
  isWorkflowLaunchReceipt,
  parseWorkflowReceipt,
} from '../../../lib/workflow-receipt';
import { billedProviderFor } from '../../../ai-credits-routing-state';
import { describeChatEventData } from '../../lib/chat-event-description';
import { isRealWorkspaceTarget } from '../../lib/chat-targets';
import { isAgentContinuationEvent } from '../../lib/chat-turn-audit';
import { shouldReloadForClaudeModChange } from '../../lib/claude-mod-admission-session';
import { clearPresentationTurn } from '../../lib/presentation-state';
import { classifyProviderRunEvent } from '../../lib/provider-run-reconciliation';
import { stopRunningSecretCommands } from '../../lib/running-secret-commands';
import { assertAgentWorkerContext } from '../../lib/agent-worker-context';
import {
  DEFAULT_CLAUDE_SESSION_IDLE_TIMEOUT_MINUTES,
  getExecutionHarnessForModel,
  getModelSource,
  resolveKnownModel,
  type ActivityLiveBgTasksChatState,
  type AgentProviderType,
  type ApprovalMode,
  type ApprovalRule,
  type AssistantMode,
  type ChatActiveSessionInfo,
  type ChatContextUsageBreakdown,
  type ChatModel,
  type ChatSendMessageRequest,
  type ChatTabPluginSelections,
  type UsageLimitedChatEntry,
} from '../../../types';
import type { ActivityLiveBgTask } from '../../../types/activity-panel';
import { recordStaleWork } from '../../work-counters';
import {
  interfaceToolsSignature,
  resolveSessionInterfaceTools,
} from '../interface-tool-binding';
import { TaskOutputRecords } from '../task-output-record';

export {
  SessionUnavailableForTaskStopError,
  isSessionUnavailableForTaskStopError,
};

type AgentInterfacePort = AgentSessionHostInterfacePort;
type InterruptedChatRecord = SessionInterruptedChatRecord;
type ProviderRunDescriptor = SessionProviderRunDescriptor;

const hf =
  <A extends readonly unknown[], R>(
    select: (
      port: ReturnType<typeof agentSessionHostPort>,
    ) => (...args: A) => R,
  ): ((...args: A) => R) =>
  (...args: A): R =>
    select(agentSessionHostPort())(...args);

const rejectAllForSession = hf((p) => p.rejectAllForSession);
const flushAndStopOutputPollingForSession = hf(
  (p) => p.backgroundAndQueue.flushAndStopOutputPollingForSession,
);
const getExecutionObservabilityIngest = hf(
  (p) => p.getExecutionObservabilityIngest,
);
const logMainProcessWarn = hf((p) => p.logging.warn);
const isE2eBuild = (): boolean =>
  typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__;

function sessionKey(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string {
  return buildChatSessionKey(projectId, worktreeId, chatId);
}

function pluginSelectionsSignature(
  opts: Pick<
    AgentSessionOptions,
    | 'pluginSelections'
    | 'applyGlobalPluginDefaults'
    | 'projectId'
    | 'worktreeId'
    | 'accountResolution'
    | 'sharedConnectionWrites'
    | 'artifactRepublishAutomationId'
  >,
): string {
  const revisionSuffix = `${
    opts.applyGlobalPluginDefaults
      ? `@defaults:${String(agentSessionHostPort().getInheritedPluginDefaultsRevision(opts))}`
      : ''
  }${accountResolutionSignature(opts)}`;
  const selections = opts.pluginSelections;
  if (!selections) {
    return `null${revisionSuffix}`;
  }
  const normalized = normalizePluginSelections(selections);
  return JSON.stringify({
    collectionIds: [...normalized.collectionIds].sort(),
    skillRefs: [...normalized.skillRefs]
      .map((ref) => ({ sourceId: ref.sourceId, skillName: ref.skillName }))
      .sort(
        (a, b) =>
          a.sourceId.localeCompare(b.sourceId) ||
          a.skillName.localeCompare(b.skillName),
      ),
    pluginRefs: [...normalized.pluginRefs]
      .map((ref) => ({
        marketplaceId: ref.marketplaceId,
        pluginName: ref.pluginName,
      }))
      .sort(
        (a, b) =>
          a.marketplaceId.localeCompare(b.marketplaceId) ||
          a.pluginName.localeCompare(b.pluginName),
      ),
    mcpServerRefs: [...(normalized.mcpServerRefs ?? [])]
      .map((ref) => ({ serverId: ref.serverId, configId: ref.configId }))
      .sort(
        (a, b) =>
          a.serverId.localeCompare(b.serverId) ||
          a.configId.localeCompare(b.configId),
      ),
    mcpHttpAuthPreferences: [...(normalized.mcpHttpAuthPreferences ?? [])]
      .map((entry) => ({
        key: mcpHttpAuthTargetKey(entry.target),
        entry,
      }))
      .sort((a, b) => a.key.localeCompare(b.key))
      .map(({ entry }) => entry),
  }).concat(revisionSuffix);
}

interface LiveBackgroundTaskUsage {
  totalTokens?: number;
  toolUses?: number;
  durationMs?: number;
}

interface LiveBackgroundTask {
  toolUseId?: string;
  description?: string;
  taskType?: string;
  workflowName?: string;
  spawnDepth?: number;
  isBackgrounded?: boolean;
  status?: 'pending' | 'running' | 'paused';
  phase?: string;
  summary?: string;
  usage?: LiveBackgroundTaskUsage;
  stoppable?: false;
  runId?: string;
}

export interface CodexLiveBackgroundTaskInput {
  taskId: string;
  taskType: 'local_agent' | 'local_bash';
  description?: string;
  toolUseId?: string;
}

export interface CodexBackgroundOwnerToken {
  readonly scope: { projectId: string; worktreeId: string; chatId: string };
}

export interface ClaudeNativeSubagentTask {
  taskId: string;
  backgrounded: boolean;
}

interface ClaudeSessionCrons {
  unconfirmedToolUseIds: Set<string>;
  confirmedToolUseIds: Set<string>;
  scheduledCount: number;
  listUnreadable: boolean;
}

interface LiveBackgroundTaskStateOwner {
  liveBackgroundTasks: Map<string, LiveBackgroundTask>;
  foregroundTaskMetadata: Map<string, LiveBackgroundTask>;
  activeBackgroundTaskIds?: Set<string>;
  unknownTaskTypesLogged: Set<string>;
  pendingWorkflowRunIds?: Map<string, string>;
}

export interface LiveBackgroundTaskOwner {
  sessionKey: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  liveTasks: ActivityLiveBgTask[];
}

export type SessionStopCause =
  | 'stop'
  | 'recycle'
  | 'archive'
  | 'crash'
  | 'external_signal'
  | 'session_ended';

export type SessionRecreateReason =
  | 'stop'
  | 'approval'
  | 'plan'
  | 'plugins'
  | 'managed_delegation'
  | 'codex_preferences'
  | 'claude_mods'
  | 'account'
  | 'organization'
  | 'bot_instructions'
  | 'unspecified';

export interface SessionSteerSettingsCheck {
  readonly current: boolean;
  readonly recreateOnNextTurn: boolean;
  readonly recreateReasons?: ReadonlySet<SessionRecreateReason>;
  readonly authMatches: boolean;
  readonly pluginsMatch: boolean;
  readonly routingMatches: boolean;
}

export function steerCapabilitiesForSessionSettings(
  capabilities: ChatSteeringCapabilities,
  check: SessionSteerSettingsCheck,
): ChatSteeringCapabilities {
  const recreateForSettings =
    check.recreateOnNextTurn &&
    (!check.recreateReasons?.size ||
      [...check.recreateReasons].some((reason) => reason !== 'stop'));
  const settingsChanged =
    recreateForSettings ||
    !check.authMatches ||
    !check.pluginsMatch ||
    !check.routingMatches;
  if (check.current && !check.recreateOnNextTurn && !settingsChanged) {
    return capabilities;
  }
  if (capabilities.steer && check.current && settingsChanged) {
    return {
      ...capabilities,
      steer: false,
      steerBlockedReason: 'settings_change',
    };
  }
  return { ...capabilities, steer: false };
}

export type SessionTurnSettings = Pick<
  ChatSendMessageRequest,
  | 'model'
  | 'modelSelectionMode'
  | 'providerType'
  | 'executionHarness'
  | 'pluginSelections'
  | 'planMode'
  | 'modelConfig'
  | 'thinkingLevel'
  | 'approvalMode'
  | 'sessionApprovalRules'
  | 'codexProposalMode'
  | 'codexFastModeEnabled'
  | 'deferredToolsAllowed'
  | 'selectedRepoId'
>;

function cloneSessionTurnSettings(
  settings: SessionTurnSettings,
): SessionTurnSettings {
  return {
    model: settings.model,
    modelSelectionMode: settings.modelSelectionMode,
    providerType: settings.providerType,
    executionHarness: settings.executionHarness,
    pluginSelections: settings.pluginSelections
      ? structuredClone(settings.pluginSelections)
      : undefined,
    planMode: settings.planMode,
    modelConfig: settings.modelConfig ? { ...settings.modelConfig } : undefined,
    thinkingLevel: settings.thinkingLevel,
    approvalMode: settings.approvalMode,
    sessionApprovalRules: settings.sessionApprovalRules?.map((rule) => ({
      ...rule,
      target: { ...rule.target },
    })),
    codexProposalMode: settings.codexProposalMode,
    codexFastModeEnabled: settings.codexFastModeEnabled,
    deferredToolsAllowed: settings.deferredToolsAllowed,
    selectedRepoId: settings.selectedRepoId,
  };
}

interface ActiveSession {
  session: AgentSession;
  abortController: AbortController;
  onRemoved?: () => void;
  drainEventsBeforeRemoval?: () => Promise<void>;
  providerType: AgentProviderType;
  executionHarness?: AgentSessionOptions['executionHarness'];
  executionContext?: string;
  workOwnerKey: string;
  authGeneration: number;
  model?: ChatModel;
  selectedModel?: ChatModel;
  reportedModel?: ChatModel;
  systemPromptAppend?: string;
  globalInstructionsSnapshot?: string;
  pluginSelectionsSignature: string;
  deferredToolsAllowed: boolean;
  pluginSelections?: ChatTabPluginSelections;
  inheritedPluginDefaultsRevision?: number;
  aiCreditsRoutingSignature: string;
  accountProxyRouted?: boolean;
  nativeLogin?: boolean;
  recreateOnNextTurn: boolean;
  recreateReasons?: ReadonlySet<SessionRecreateReason>;
  policyRevision: number;
  managedDelegationSurface?: AgentSessionOptions['managedDelegationSurface'];
  managedDelegationMode?: AgentSessionOptions['managedDelegationMode'];
  turnSettings?: SessionTurnSettings;
  turnActive: boolean;
  activeUserMessageId: string | undefined;
  cancelRequestedUserMessageId: string | undefined;
  codexContinuationRevivalTurn?: CodexTurnIdentity;
  codexRootThreadId?: string;
  codexRootTurnId?: string;
  claudeNativeSubagentTasks: Map<string, ClaudeNativeSubagentTask>;
  claudeSessionCrons: ClaudeSessionCrons;
  codexNativeSubagentThreadIds: Set<string>;
  codexNativeSubagentTurns: Map<string, string>;
  codexLiveNativeSubagentTurns: Map<string, string>;
  createdAt: number;
  lastActivityAt: number;
  turnStartedAt?: number;
  turnElapsedBeforeCurrentSegmentMs: number;
  turnCount: number;
  pendingMessageCount: number;
  activeBackgroundTaskIds: Set<string>;
  continuationToolUseIds: Set<string>;
  nonBusyBackgroundToolUseIds: Set<string>;
  liveBackgroundTasks: Map<string, LiveBackgroundTask>;
  taskOutputs: TaskOutputRecords;
  codexBackgroundOwnerToken?: CodexBackgroundOwnerToken;
  codexBackgroundOwnerRevision?: number;
  codexBackgroundTaskIds: Set<string>;
  foregroundTaskMetadata: Map<string, LiveBackgroundTask>;
  unknownTaskTypesLogged: Set<string>;
  teardownCause?: SessionStopCause;
  lastEventType?: string;
  assistantMode: AssistantMode;
  toolProfileHash: string;
  codeGraphToolsAdvertised: boolean;
  interfaceTools?: readonly InterfaceToolName[];
  sessionApprovalRules?: ApprovalRule[];
}

interface CodexTurnIdentity {
  threadId: string;
  turnId: string;
}

export type ChatSessionActivityListener = () => void;
export type LiveBackgroundTasksListener = (sessionKey: string) => void;

export interface ChatTurnConcurrencySnapshot {
  activeTurns: number;
  pendingMessages: number;
}

const sessions = new Map<string, ActiveSession>();
const codexBackgroundOwnerEntries = new WeakMap<
  CodexBackgroundOwnerToken,
  string
>();
let hostSubscriptionsCleanup: Array<() => void> = [];
let hostSubscriptionsAttached = false;
let hostSubscriptionsGeneration = 0;

function detachHostSubscriptions(): void {
  hostSubscriptionsGeneration += 1;
  hostSubscriptionsAttached = false;
  for (const unsubscribe of hostSubscriptionsCleanup) {
    try {
      unsubscribe();
    } catch {}
  }
  hostSubscriptionsCleanup = [];
}

function attachHostSubscriptions(
  host: ReturnType<typeof agentSessionHostPort>,
): void {
  if (hostSubscriptionsAttached) return;
  hostSubscriptionsAttached = true;
  host.setAppliedApprovalReader((projectId, worktreeId, chatId) => {
    const session = sessions.get(
      sessionKey(projectId, worktreeId, chatId),
    )?.session;
    return session
      ? {
          mode: session.getAppliedApprovalMode?.(),
          rules: session.getAppliedApprovalRules?.(),
        }
      : undefined;
  });
  hostSubscriptionsCleanup.push(
    host.subscribePluginDefaultsRevision(notifyAllSteeringEligibilityChanged),
    host.subscribeAiCreditsRoutingModeChanges(
      notifyAllSteeringEligibilityChanged,
    ),
    getChatTurnOwnership().subscribe((snapshot) => {
      syncWakeLockForChat(snapshot.scope, snapshot);
      syncSessionTurnForChat(snapshot.scope, snapshot);
    }),
  );
}

onAgentSessionHostPortConfigured((host) => {
  detachHostSubscriptions();
  const generation = hostSubscriptionsGeneration;
  queueMicrotask(() => {
    if (generation !== hostSubscriptionsGeneration) return;
    attachHostSubscriptions(host);
  });
}, detachHostSubscriptions);
const providerAuthGenerations = new Map<AgentProviderType, number>();
const providerSessionAuthGenerations = new Map<AgentProviderType, number>();
const chatSessionActivityListeners = new Set<ChatSessionActivityListener>();
const liveBackgroundTasksListeners = new Set<LiveBackgroundTasksListener>();
const SLOW_SESSION_PHASE_MS = 10_000;

function notifyAllSteeringEligibilityChanged(): void {
  for (const key of Array.from(sessions.keys())) {
    notifySteeringEligibilityChanged(key);
  }
}

const CHAT_ACTIVITY_KEYS = {
  'turn-sync': 'chat-activity.turn-sync',
  'session-removed': 'chat-activity.session-removed',
  stop: 'chat-activity.stop',
  register: 'chat-activity.register',
  'turn-start': 'chat-activity.turn-start',
  'turn-idle': 'chat-activity.turn-idle',
  'message-queued': 'chat-activity.message-queued',
  'provider-transition': 'chat-activity.provider-transition',
  'background-reset': 'chat-activity.background-reset',
  'codex-background-tasks': 'chat-activity.codex-background-tasks',
  'codex-background-retired': 'chat-activity.codex-background-retired',
} as const;

type ChatSessionActivityReason = keyof typeof CHAT_ACTIVITY_KEYS;

function notifyChatSessionActivityListeners(
  reason: ChatSessionActivityReason,
): void {
  recordStaleWork(CHAT_ACTIVITY_KEYS[reason]);
  evaluateIdleSessionReleases();
  for (const listener of Array.from(chatSessionActivityListeners)) {
    try {
      listener();
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error(
        '[session-manager] Chat session activity listener failed:',
        error,
      );
    }
  }
}

function notifyLiveBackgroundTasksListeners(key: string): void {
  evaluateIdleSessionRelease(key);
  for (const listener of Array.from(liveBackgroundTasksListeners)) {
    try {
      listener(key);
    } catch {}
  }
}

function resolveProviderType(
  opts: AgentSessionOptions,
  existing?: ActiveSession,
): AgentProviderType {
  if (opts.providerType === 'opencode' || opts.executionHarness === 'opencode')
    return 'opencode';
  if (opts.model) {
    const source = getModelSource(opts.model);
    if (source === 'ollama') return 'ollama';
    if (source === 'claude-managed') return 'claude';
    if (source === 'codex-managed') return 'codex';
    if (source === 'cursor-managed') return 'cursor';
    if (source === 'antigravity-managed') return 'antigravity';
    if (source === 'copilot-managed') return 'copilot';
    if (source === 'opencode-managed') return 'opencode';
    if (source === 'ai-gateway') {
      return (
        opts.executionHarness ??
        getExecutionHarnessForModel(opts.model) ??
        'claude'
      );
    }
  }
  if (existing) return existing.providerType;
  if (opts.providerType) return opts.providerType;
  return 'claude';
}

function resolveExecutionHarness(
  opts: AgentSessionOptions,
  existing?: ActiveSession,
): NonNullable<AgentSessionOptions['executionHarness']> {
  const googleModel =
    opts.model && getModelSource(opts.model) === 'antigravity-managed';
  if (
    googleModel ||
    opts.providerType === 'antigravity' ||
    opts.executionHarness === 'antigravity'
  ) {
    if (
      !googleModel ||
      (opts.executionHarness && opts.executionHarness !== 'antigravity')
    )
      throw new Error(
        'Google requires a Google subscription model and its native runtime.',
      );
    return 'antigravity';
  }
  const wantsOpenCode =
    opts.providerType === 'opencode' || opts.executionHarness === 'opencode';
  if (wantsOpenCode) {
    if (
      !opts.model ||
      (getModelSource(opts.model) !== 'opencode-managed' &&
        !resolveGatewayModelEntry(opts.model))
    )
      throw new Error(
        'OpenCode requires a model from its connected providers.',
      );
    return 'opencode';
  }
  if (opts.model && getModelSource(opts.model) === 'opencode-managed')
    return 'opencode';
  const wantsCopilot =
    opts.providerType === 'copilot' || opts.executionHarness === 'copilot';
  if (
    wantsCopilot &&
    (!opts.model || getModelSource(opts.model) !== 'copilot-managed')
  )
    throw new Error(
      'Copilot requires a model from the connected Copilot account.',
    );
  if (opts.model && getModelSource(opts.model) === 'copilot-managed')
    return 'copilot';
  const wantsCursor =
    opts.providerType === 'cursor' || opts.executionHarness === 'cursor';
  if (opts.model) {
    const source = getModelSource(opts.model);
    if (wantsCursor && source !== 'cursor-managed') {
      throw new Error(
        'Cursor requires its managed model. Select Cursor default and try again.',
      );
    }
    if (source === 'claude-managed') return 'claude';
    if (source === 'codex-managed') return 'codex';
    if (source === 'cursor-managed') return 'cursor';
  }
  if (!opts.model && wantsCursor) {
    throw new Error(
      'Cursor requires its managed model. Select Cursor default and try again.',
    );
  }
  return (
    opts.executionHarness ??
    (opts.model ? getExecutionHarnessForModel(opts.model) : undefined) ??
    existing?.executionHarness ??
    (opts.providerType === 'codex' ? 'codex' : 'claude')
  );
}

export function getProviderAuthGeneration(
  providerType: AgentProviderType,
): number {
  return providerAuthGenerations.get(providerType) ?? 0;
}

function getProviderSessionAuthGeneration(
  providerType: AgentProviderType,
): number {
  return providerSessionAuthGenerations.get(providerType) ?? 0;
}

export function resetProviderAuthGenerationsForTests(): void {
  providerAuthGenerations.clear();
  providerSessionAuthGenerations.clear();
  for (const key of Array.from(sessions.keys())) {
    notifySteeringEligibilityChanged(key);
  }
}

async function createProvider(
  harness: NonNullable<AgentSessionOptions['executionHarness']>,
  providerType: AgentProviderType,
  interfacePort: AgentInterfacePort,
): Promise<AgentProvider> {
  const workerRuntime =
    await agentSessionHostPort().workerProviderRuntimeFor(harness);
  if (workerRuntime)
    return workerRuntime.providerFor(providerType, interfacePort);
  throw new Error(`No provider runtime serves the ${harness} harness.`);
}

async function ensureProviderAuthBaselineForSession(
  providerType: AgentProviderType,
): Promise<void> {
  if (providerType !== 'claude' && providerType !== 'codex') {
    return;
  }

  await agentSessionHostPort().ensureProviderAuthBaselineForSession(
    providerType,
    'session-create',
  );
}

const sessionInstanceIds = new WeakMap<AgentSession, string>();

export function getSessionInstanceId(session: AgentSession): string {
  let id = sessionInstanceIds.get(session);
  if (id === undefined) {
    id = randomUUID();
    sessionInstanceIds.set(session, id);
  }
  return id;
}

function recordSessionDiagnostic(
  key: string,
  entry: ActiveSession,
  diagnostic: {
    kind:
      | 'session_registered'
      | 'session_unregistered'
      | 'session_replaced'
      | 'message_queued'
      | 'turn_active'
      | 'turn_idle'
      | 'phase_slow';
    phase?: string;
    elapsedMs?: number;
    changedOptions?: string[];
  },
): void {
  const identifiers = parseSessionKey(key);
  getExecutionObservabilityIngest().recordSessionDiagnostic({
    version: 1,
    timestamp: new Date().toISOString(),
    kind: diagnostic.kind,
    sessionKey: key,
    projectId: identifiers.projectId,
    worktreeId: identifiers.worktreeId,
    chatId: identifiers.chatId,
    providerType: entry.providerType,
    sessionInstanceId: getSessionInstanceId(entry.session),
    ...(diagnostic.kind !== 'session_replaced' && entry.executionHarness
      ? { executionHarness: entry.executionHarness }
      : {}),
    ...(diagnostic.kind !== 'session_replaced' && entry.model
      ? { model: entry.model }
      : {}),
    turnActive: entry.turnActive,
    turnCount: entry.turnCount,
    pendingMessageCount: entry.pendingMessageCount,
    ...(entry.activeBackgroundTaskIds.size > 0
      ? { activeBackgroundTaskCount: entry.activeBackgroundTaskIds.size }
      : {}),
    ...(entry.lastEventType ? { lastEventType: entry.lastEventType } : {}),
    lastActivityAt: entry.lastActivityAt,
    ...(diagnostic.phase ? { phase: diagnostic.phase } : {}),
    ...(diagnostic.changedOptions
      ? { changedOptions: diagnostic.changedOptions }
      : {}),
    ...(typeof diagnostic.elapsedMs === 'number'
      ? { elapsedMs: diagnostic.elapsedMs }
      : {}),
  });
}

function hasBusyBackgroundWork(entry: ActiveSession): boolean {
  if (entry.activeBackgroundTaskIds.size > 0) return true;
  for (const task of Array.from(entry.liveBackgroundTasks.values())) {
    if (task.toolUseId && entry.nonBusyBackgroundToolUseIds.has(task.toolUseId))
      continue;
    if (
      !task.toolUseId &&
      isPersistentBackgroundService('', task.description ?? '')
    )
      continue;
    return true;
  }
  return false;
}

function hasActiveSessionWork(entry: ActiveSession): boolean {
  return (
    entry.turnActive ||
    entry.pendingMessageCount > 0 ||
    hasBusyBackgroundWork(entry)
  );
}

function hasActiveTurnOrNativeBackgroundWork(entry: ActiveSession): boolean {
  return hasActiveSessionWork(entry) || entry.liveBackgroundTasks.size > 0;
}

const canonicalWakeKeys = new Set<string>();
const sessionWakeKeys = new Set<string>();
const heldChatWakeKeys = new Set<string>();
const canonicalForegroundKeys = new Set<string>();
const canonicalDispatchKeys = new Set<string>();

export function syncWakeLockForChat(
  scope: { projectId: string; worktreeId: string; chatId: string },
  snapshot: ChatTurnOwnershipSnapshot,
): void {
  const key = sessionKey(scope.projectId, scope.worktreeId, scope.chatId);
  if (shouldHoldChatWake(snapshot)) canonicalWakeKeys.add(key);
  else canonicalWakeKeys.delete(key);
  applyChatWake(key);
}

function syncChatWake(key: string): void {
  const entry = sessions.get(key);
  if (entry !== undefined && hasActiveSessionWork(entry))
    sessionWakeKeys.add(key);
  else sessionWakeKeys.delete(key);
  applyChatWake(key);
}

function applyChatWake(key: string): void {
  const hold = canonicalWakeKeys.has(key) || sessionWakeKeys.has(key);
  if (hold === heldChatWakeKeys.has(key)) return;
  if (hold) {
    agentHostHooks().wakeLock.acquire(...wakeLockHolder('chat', key));
    heldChatWakeKeys.add(key);
  } else {
    agentHostHooks().wakeLock.release(wakeLockHolderKey('chat', key));
    heldChatWakeKeys.delete(key);
  }
}

function sessionTurnActive(key: string, entry: ActiveSession): boolean {
  return getChatTurnOwnership().isBound()
    ? canonicalForegroundKeys.has(key)
    : entry.turnActive;
}

export function syncSessionTurnForChat(
  scope: { projectId: string; worktreeId: string; chatId: string },
  snapshot: ChatTurnOwnershipSnapshot,
): void {
  const key = sessionKey(scope.projectId, scope.worktreeId, scope.chatId);
  const dispatching = snapshot.dispatchOwners.length > 0;
  const dispatchChanged = dispatching !== canonicalDispatchKeys.has(key);
  if (dispatching) canonicalDispatchKeys.add(key);
  else canonicalDispatchKeys.delete(key);
  const current = snapshot.receipt?.state.current;
  if (current?.userMessageId !== undefined)
    applyPendingTurnCancel(key, current.userMessageId);
  const foreground = current !== undefined;
  const foregroundChanged = foreground !== canonicalForegroundKeys.has(key);
  if (foreground) canonicalForegroundKeys.add(key);
  else canonicalForegroundKeys.delete(key);
  if (
    getChatTurnOwnership().isBound() &&
    (dispatchChanged || (foregroundChanged && sessions.has(key)))
  )
    notifyChatSessionActivityListeners('turn-sync');
}

function removeSessionEntry(
  key: string,
  expected?: ActiveSession,
): ActiveSession | undefined {
  const entry = sessions.get(key);
  if (!entry || (expected !== undefined && entry !== expected)) {
    return undefined;
  }

  sessions.delete(key);
  clearClaudeSessionIdleTimer(key);
  syncChatWake(key);
  notifyLiveBackgroundTasksListeners(key);
  notifySteeringEligibilityChanged(key);
  releaseHandedOffTurnPreparations(key, 'all');
  try {
    entry.onRemoved?.();
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error(
      `[session-manager] Session removal callback failed for ${key}:`,
      error,
    );
  }
  recordSessionDiagnostic(key, entry, {
    kind: 'session_unregistered',
  });
  notifyChatSessionActivityListeners('session-removed');

  try {
    const { projectId, worktreeId } = parseSessionKey(key);
    void agentSessionHostPort()
      .backgroundAndQueue.flushTelemetryWorktreeNow(projectId, worktreeId)
      .catch(() => undefined);
  } catch {}

  return entry;
}

export function subscribeChatSessionActivity(
  listener: ChatSessionActivityListener,
): () => void {
  chatSessionActivityListeners.add(listener);
  return (): void => {
    chatSessionActivityListeners.delete(listener);
  };
}

export function subscribeLiveBackgroundTasks(
  listener: LiveBackgroundTasksListener,
): () => void {
  liveBackgroundTasksListeners.add(listener);
  return (): void => {
    liveBackgroundTasksListeners.delete(listener);
  };
}

export function hasActiveChatTurns(): boolean {
  for (const [key, entry] of Array.from(sessions.entries())) {
    if (sessionTurnActive(key, entry) || entry.pendingMessageCount > 0) {
      return true;
    }
  }

  return false;
}

export function hasActiveChatWork(): boolean {
  if (hasLiveDelegations()) return true;
  for (const entry of Array.from(sessions.values())) {
    if (hasActiveSessionWork(entry)) {
      return true;
    }
  }

  return false;
}

export function hasActiveChatWorkForWorktree(
  projectId: string,
  worktreeId: string,
): boolean {
  const prefix = `${projectId}/${worktreeId}/`;
  for (const [key, entry] of Array.from(sessions.entries())) {
    if (key.startsWith(prefix) && hasActiveSessionWork(entry)) return true;
  }
  return false;
}

export function getChatSessionLiveness(
  projectId: string,
  worktreeId: string,
  chatId: string,
): { foreground: boolean; background: boolean } {
  const key = sessionKey(projectId, worktreeId, chatId);
  const entry = sessions.get(key);
  if (!entry || entry.session.isDisposed?.() === true) {
    return { foreground: false, background: false };
  }

  return {
    foreground:
      sessionTurnActive(key, entry) ||
      entry.pendingMessageCount > 0 ||
      entry.session.hasPendingSteeringInput?.() === true,
    background: hasBusyBackgroundWork(entry),
  };
}

export function hasLiveChatProviderSession(
  projectId: string,
  worktreeId: string,
  chatId: string,
): boolean {
  const key = sessionKey(projectId, worktreeId, chatId);
  const entry = sessions.get(key);
  return (
    (entry !== undefined && entry.session.isDisposed?.() !== true) ||
    preparingTurnCounts.has(key) ||
    hasPendingSessionCreation(key) ||
    sessionTeardowns.has(key) ||
    anyChatTurnLivenessProbe(projectId, worktreeId, chatId)
  );
}

export function getUnsettledChatSessions(
  projectId: string,
): { worktreeId: string; chatId: string; starting: boolean }[] {
  const starting = new Map<string, boolean>();
  for (const key of Array.from(sessionTeardowns.keys()))
    starting.set(key, false);
  for (const key of Array.from(preparingTurnCounts.keys()))
    starting.set(key, true);
  for (const opts of Array.from(pendingSessionCreations.values()))
    starting.set(
      sessionKey(opts.projectId, opts.worktreeId, opts.chatId),
      true,
    );
  return Array.from(starting.entries()).flatMap(([key, isStarting]) => {
    const parsed = parseSessionKey(key);
    return parsed.projectId === projectId
      ? [
          {
            worktreeId: parsed.worktreeId,
            chatId: parsed.chatId,
            starting: isStarting,
          },
        ]
      : [];
  });
}

export function getChatTurnConcurrencySnapshot(): ChatTurnConcurrencySnapshot {
  let activeTurns = activeDelegationCount();
  let pendingMessages = 0;
  for (const [key, entry] of Array.from(sessions.entries())) {
    if (sessionTurnActive(key, entry)) {
      activeTurns += 1;
    }
    pendingMessages += entry.pendingMessageCount;
  }
  return { activeTurns, pendingMessages };
}

export function hasActiveChatTurnsForProject(projectId: string): boolean {
  const prefix = `${projectId}/`;
  for (const [key, entry] of Array.from(sessions.entries())) {
    if (!key.startsWith(prefix)) {
      continue;
    }
    if (entry.turnActive || entry.pendingMessageCount > 0) {
      return true;
    }
  }

  return false;
}

export function hasActiveChatTurnsForWorktree(
  projectId: string,
  worktreeId: string,
): boolean {
  const prefix = `${projectId}/${worktreeId}/`;
  for (const [key, entry] of Array.from(sessions.entries())) {
    if (!key.startsWith(prefix)) {
      continue;
    }
    if (sessionTurnActive(key, entry) || entry.pendingMessageCount > 0) {
      return true;
    }
  }
  return (
    getChatTurnOwnership().isBound() &&
    Array.from(canonicalDispatchKeys).some((key) => key.startsWith(prefix))
  );
}

let sessionShutdownStarted = false;
let codexAuthenticationGate: Promise<void> | null = null;
let codexAuthenticationEpoch = 0;
let authenticationRecovery: {
  attemptId: string;
  targets: Set<string>;
  suppressed: Set<string>;
} | null = null;
let pendingShutdownEntries: InterruptedChatRecord[] = [];

const pendingSessionCreations = new Map<symbol, AgentSessionOptions>();

interface SessionAcquisitionLifecycle {
  reloadSignal?: AbortSignal;
  onRemoved?: () => void;
  drainEventsBeforeRemoval?: () => Promise<void>;
  keepsRetiredSessionAtRevision?: number;
}

function hasPendingSessionCreation(key: string): boolean {
  for (const opts of Array.from(pendingSessionCreations.values())) {
    if (sessionKey(opts.projectId, opts.worktreeId, opts.chatId) === key)
      return true;
  }
  return false;
}

async function getOrCreateSessionWithoutStartReservation(
  opts: AgentSessionOptions,
  onEvent: (data: unknown) => void | Promise<void>,
  interfacePort: AgentInterfacePort,
  lifecycle?: SessionAcquisitionLifecycle,
): Promise<AgentSession> {
  if (sessionShutdownStarted)
    throw new Error('Application is stopping. Resume this chat after restart.');
  if (resolveExecutionHarness(opts) === 'codex' && codexAuthenticationGate)
    await codexAuthenticationGate;
  const epoch = codexAuthenticationEpoch;
  const pending = Symbol();
  pendingSessionCreations.set(pending, opts);
  try {
    const session = await getOrCreateSessionImpl(
      opts,
      onEvent,
      interfacePort,
      lifecycle,
      epoch,
    );
    if (sessionShutdownStarted)
      throw new Error(
        'Application is stopping. Resume this chat after restart.',
      );
    return session;
  } finally {
    pendingSessionCreations.delete(pending);
  }
}

function withOwnerGatewayModel(
  opts: AgentSessionOptions,
  owner: WorkOwner | undefined,
): AgentSessionOptions {
  const model =
    opts.model === undefined
      ? undefined
      : resolveOwnerGatewayModelId(opts.model, owner);
  const selectedModel =
    opts.selectedModel === undefined
      ? undefined
      : resolveOwnerGatewayModelId(opts.selectedModel, owner);
  return model === opts.model && selectedModel === opts.selectedModel
    ? opts
    : {
        ...opts,
        ...(model !== undefined && { model }),
        ...(selectedModel !== undefined && { selectedModel }),
      };
}

async function getOrCreateSessionImpl(
  requestedOpts: AgentSessionOptions,
  onEvent: (data: unknown) => void | Promise<void>,
  interfacePort: AgentInterfacePort,
  lifecycle?: SessionAcquisitionLifecycle,
  authenticationEpoch = codexAuthenticationEpoch,
): Promise<AgentSession> {
  if (sessionShutdownStarted)
    throw new Error('Application is stopping. Resume this chat after restart.');
  const policyRevision = sessionPolicyRevision;
  let opts = requestedOpts;
  if (
    needsOwnerGatewayModelId(requestedOpts.model) ||
    needsOwnerGatewayModelId(requestedOpts.selectedModel)
  ) {
    const host = agentSessionHostPort();
    host.captureSessionWorkOwner(requestedOpts);
    opts = withOwnerGatewayModel(
      requestedOpts,
      await host.resolveSessionWorkOwner(requestedOpts),
    );
  }
  const key = sessionKey(opts.projectId, opts.worktreeId, opts.chatId);
  const requestedSelectedModel = opts.selectedModel ?? opts.model;
  const requestedPluginSelectionsSignature = pluginSelectionsSignature(opts);
  await waitForIdleReleaseTeardown(key);
  const existing = sessions.get(key);
  const executionHarness = resolveExecutionHarness(opts, existing);
  const providerType = resolveProviderType(
    {
      ...opts,
      executionHarness,
    },
    existing,
  );
  const sessionIdentityOpts: AgentSessionOptions = {
    ...opts,
    executionHarness,
    providerType,
  };
  const globalInstructionsSnapshot = opts.sdkSessionId
    ? (opts.globalInstructionsSnapshot ??
      existing?.globalInstructionsSnapshot ??
      '')
    : (opts.globalInstructionsBlock ?? '');
  const effectiveOpts: AgentSessionOptions = {
    ...sessionIdentityOpts,
    systemPromptAppend: withArtifactRepublishRunNote(
      appendUserOverallPreferencesBlock(
        opts.systemPromptAppend,
        globalInstructionsSnapshot,
      ) ?? opts.systemPromptAppend,
      opts,
    ),
  };
  const host = agentSessionHostPort();
  if (
    !host.effectiveTabAiCreditsRouting(
      effectiveOpts.aiCreditsRouting,
      billedProviderFor(providerType, executionHarness),
    )
  ) {
    delete effectiveOpts.aiCreditsRouting;
  }
  await ensureProviderAuthBaselineForSession(providerType);
  if (providerType === 'claude' || providerType === 'codex') {
    await host.prepareAccountProxyChatRoutes(providerType);
    if (host.accountProxyChatUsesNativeSignIn(providerType, key))
      effectiveOpts.subscriptionBillingOverride = true;
  }
  const selectedModel = requestedSelectedModel;
  host.captureSessionWorkOwner(opts);
  const workOwner = await host.resolveSessionWorkOwner(opts);
  const matchContext = createSessionMatchContext(
    opts,
    effectiveOpts,
    providerType,
    workOwner,
  );
  effectiveOpts.interfaceTools = matchContext.requestedInterfaceTools;
  if (
    effectiveOpts.requiredAccountProxyConnectionId &&
    ((providerType !== 'claude' && providerType !== 'codex') ||
      host.isAiCreditsChosenOverAccountProxy(
        effectiveOpts.aiCreditsRouting,
        effectiveOpts.subscriptionBillingOverride,
      ) ||
      !(await host.previewAccountProxySessionRoute({
        harness: providerType,
        model: effectiveOpts.model,
        requiredConnectionId: effectiveOpts.requiredAccountProxyConnectionId,
        resolveWorkOwner: () => Promise.resolve(workOwner),
      })))
  )
    throw new Error(
      'The account proxy connection for this continuation is unavailable.',
    );
  if (await host.isModelBlockedByStoredPolicy(selectedModel, workOwner)) {
    lifecycle?.reloadSignal?.throwIfAborted();
    const blocked = sessions.get(key);
    if (existing && blocked?.session === existing.session) {
      await destroySessionEntry(key, blocked, 'getOrCreateSession');
    }
    await onEvent({
      type: 'error',
      error: 'This model is blocked by your organization policy.',
      error_code: 'model_policy_blocked',
    });
    getExecutionObservabilityIngest().recordSessionDiagnostic({
      version: 1,
      timestamp: new Date().toISOString(),
      kind: 'model_policy_refused',
      sessionKey: key,
      projectId: opts.projectId,
      worktreeId: opts.worktreeId,
      chatId: opts.chatId,
      providerType,
      ...(selectedModel ? { model: selectedModel } : {}),
    });
    throw new Error('This model is blocked by your organization policy.');
  }
  await host.assertTurnModelGatewayRoute(
    selectedModel,
    providerType,
    workOwner,
    'session',
  );

  lifecycle?.reloadSignal?.throwIfAborted();
  const current = sessions.get(key);
  if (current) {
    const retired =
      retiredByPolicyChange(current) &&
      (sessionPolicyChangesInProgress > 0 ||
        lifecycle?.keepsRetiredSessionAtRevision !== sessionPolicyRevision);
    if (
      !retired &&
      sessionMatchesOptions(current, sessionIdentityOpts, matchContext)
    ) {
      current.policyRevision = policyRevision;
      current.onRemoved = lifecycle?.onRemoved;
      current.drainEventsBeforeRemoval ??= lifecycle?.drainEventsBeforeRemoval;
      current.session.setManagedDelegationMode?.(
        effectiveOpts.managedDelegationMode,
      );
      current.managedDelegationSurface = effectiveOpts.managedDelegationSurface;
      current.managedDelegationMode = effectiveOpts.managedDelegationMode;
      return current.session;
    }
    recordSessionDiagnostic(key, current, {
      kind: 'session_replaced',
      changedOptions: [
        ...(retired ? ['organizationPolicy'] : []),
        ...getSessionChangedOptionNames(
          current,
          sessionIdentityOpts,
          matchContext,
        ),
      ],
    });
    markSessionTeardownCause(key, 'recycle');
    await destroySessionEntry(key, current, 'getOrCreateSession', {
      keepsOpenTurn: retired,
    });
  }

  const accountProxyRouting: 'proxy' | 'off' =
    (providerType === 'claude' || providerType === 'codex') &&
    !host.isAiCreditsChosenOverAccountProxy(
      effectiveOpts.aiCreditsRouting,
      effectiveOpts.subscriptionBillingOverride,
    ) &&
    (await host.previewAccountProxySessionRoute({
      harness: providerType,
      model: effectiveOpts.model,
      requiredConnectionId: effectiveOpts.requiredAccountProxyConnectionId,
      resolveWorkOwner: () => Promise.resolve(workOwner),
      sessionId: key,
    }))
      ? 'proxy'
      : 'off';
  if (
    effectiveOpts.requiredAccountProxyConnectionId &&
    accountProxyRouting !== 'proxy'
  )
    throw new Error(
      'The account proxy connection for this continuation is unavailable.',
    );
  const provider = await createProvider(
    executionHarness,
    providerType,
    interfacePort,
  );
  if (sessionShutdownStarted)
    throw new Error('Application is stopping. Resume this chat after restart.');
  if (
    executionHarness === 'codex' &&
    authenticationEpoch !== codexAuthenticationEpoch
  )
    throw new Error('Chat paused for Codex sign-in.');
  lifecycle?.reloadSignal?.throwIfAborted();
  const session = provider.createSession(
    { ...effectiveOpts, accountProxyRouting },
    onEvent,
    interfacePort,
  );
  const created = sessions.get(key);
  if (created) {
    created.onRemoved = lifecycle?.onRemoved;
    created.drainEventsBeforeRemoval = lifecycle?.drainEventsBeforeRemoval;
    created.policyRevision = policyRevision;
    if (
      sessionPolicyChangesInProgress > 0 ||
      policyRevision !== sessionPolicyRevision
    )
      markSessionEntryForNextTurnRecreation(key, created, 'organization');
    created.aiCreditsRoutingSignature = matchContext.routingSignature;
    created.interfaceTools = matchContext.requestedInterfaceTools;
    created.accountProxyRouted = accountProxyRouting === 'proxy';
    created.model = effectiveOpts.model;
    created.selectedModel = requestedSelectedModel;
    created.systemPromptAppend = sessionIdentityOpts.systemPromptAppend;
    created.globalInstructionsSnapshot = globalInstructionsSnapshot;
    created.pluginSelectionsSignature = requestedPluginSelectionsSignature;
    created.deferredToolsAllowed = effectiveOpts.deferredToolsAllowed !== false;
    created.pluginSelections = normalizePluginSelections(
      effectiveOpts.pluginSelections,
    );
    created.inheritedPluginDefaultsRevision =
      effectiveOpts.applyGlobalPluginDefaults
        ? agentSessionHostPort().getInheritedPluginDefaultsRevision(
            effectiveOpts,
          )
        : undefined;
    created.executionHarness = executionHarness;
    syncClaudeIdleStateToStampedHarness(key);
    created.executionContext = effectiveOpts.executionContext;
    created.workOwnerKey = matchContext.requestedWorkOwnerKey;
    created.managedDelegationSurface = effectiveOpts.managedDelegationSurface;
    created.managedDelegationMode = effectiveOpts.managedDelegationMode;
    created.sessionApprovalRules = effectiveOpts.sessionApprovalRules;
    trackAppliedApproval(
      session,
      effectiveOpts.approvalMode,
      effectiveOpts.sessionApprovalRules,
    );
    const readSteeringCapabilities =
      session.getSteeringCapabilities?.bind(session);
    if (readSteeringCapabilities) {
      session.getSteeringCapabilities = (): ReturnType<
        typeof readSteeringCapabilities
      > => {
        const capabilities = readSteeringCapabilities();
        const current = sessions.get(key);
        if (current?.session !== session) {
          return steerCapabilitiesForSessionSettings(capabilities, {
            current: false,
            recreateOnNextTurn: false,
            authMatches: true,
            pluginsMatch: true,
            routingMatches: true,
          });
        }
        return steerCapabilitiesForSessionSettings(capabilities, {
          current: true,
          recreateOnNextTurn: current.recreateOnNextTurn,
          recreateReasons: current.recreateReasons,
          authMatches:
            current.authGeneration ===
            getProviderSessionAuthGeneration(current.providerType),
          pluginsMatch:
            current.pluginSelectionsSignature ===
            pluginSelectionsSignature(effectiveOpts),
          routingMatches:
            current.aiCreditsRoutingSignature ===
            resolveSessionRoutingSignature(
              { ...effectiveOpts, model: current.model },
              current.providerType,
            ),
        });
      };
    }
    notifySteeringEligibilityChanged(key);
  }
  return session;
}

const sessionCreationLanes = new Map<string, Promise<void>>();

async function withSessionCreationLane<T>(
  key: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = sessionCreationLanes.get(key) ?? Promise.resolve();
  let release = (): void => undefined;
  const slot = new Promise<void>((resolve) => {
    release = resolve;
  });
  sessionCreationLanes.set(key, slot);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (sessionCreationLanes.get(key) === slot)
      sessionCreationLanes.delete(key);
  }
}

export function getOrCreateSession(
  opts: AgentSessionOptions,
  onEvent: (data: unknown) => void | Promise<void>,
  interfacePort: AgentInterfacePort,
  lifecycle?: SessionAcquisitionLifecycle,
): Promise<AgentSession> {
  assertAgentWorkerContext('getOrCreateSession');
  return withWorkspaceTargetRuntimeStartReservation(
    opts.projectId,
    opts.worktreeId,
    () =>
      withSessionCreationLane(
        sessionKey(opts.projectId, opts.worktreeId, opts.chatId),
        () =>
          getOrCreateSessionWithoutStartReservation(
            opts,
            onEvent,
            interfacePort,
            lifecycle,
          ),
      ),
  );
}

interface SessionMatchContext {
  providerType: AgentProviderType;
  requestedMode: AssistantMode;
  requestedToolProfileHash: string;
  requestedSelectedModel: ChatModel | undefined;
  requestedPluginSelectionsSignature: string;
  currentAuthGeneration: number;
  routingSignature: string;
  requestedWorkOwnerKey: string;
  requestedInterfaceTools: readonly InterfaceToolName[];
  requestedInterfaceToolsSignature: string;
}

interface ReadOnlySessionComparison {
  existing: ActiveSession;
  options: AgentSessionOptions;
  context: SessionMatchContext;
}

function workOwnerIdentityKey(owner: WorkOwner | undefined): string {
  return owner?.kind === 'organization'
    ? `organization:${owner.organizationId.toLowerCase()}`
    : (owner?.kind ?? 'unknown');
}

function createSessionMatchContext(
  opts: AgentSessionOptions,
  effectiveOpts: AgentSessionOptions,
  providerType: AgentProviderType,
  workOwner: WorkOwner | undefined,
): SessionMatchContext {
  const requestedInterfaceTools = resolveSessionInterfaceTools(opts);
  return {
    providerType,
    requestedMode: opts.assistantMode ?? 'default',
    requestedToolProfileHash: opts.toolProfileHash ?? 'default',
    requestedSelectedModel: opts.selectedModel ?? opts.model,
    requestedPluginSelectionsSignature: pluginSelectionsSignature(opts),
    currentAuthGeneration: getProviderSessionAuthGeneration(providerType),
    routingSignature: resolveSessionRoutingSignature(
      effectiveOpts,
      providerType,
    ),
    requestedWorkOwnerKey: workOwnerIdentityKey(workOwner),
    requestedInterfaceTools,
    requestedInterfaceToolsSignature: interfaceToolsSignature(
      requestedInterfaceTools,
    ),
  };
}

async function resolveReadOnlySessionWorkOwner(
  opts: AgentSessionOptions,
  existing: ActiveSession,
): Promise<WorkOwner | undefined> {
  if (
    opts.executionContext !== undefined &&
    opts.executionContext !== existing.executionContext
  ) {
    return agentSessionHostPort().resolveBackgroundWorkOwner(
      { projectId: opts.projectId, worktreeId: opts.worktreeId },
      opts.executionContext,
    );
  }
  return agentSessionHostPort().peekSessionWorkOwner(opts);
}

async function getReadOnlySessionComparison(
  opts: AgentSessionOptions,
): Promise<ReadOnlySessionComparison | undefined> {
  const existing = sessions.get(
    sessionKey(opts.projectId, opts.worktreeId, opts.chatId),
  );
  if (!existing) return undefined;

  const executionHarness = resolveExecutionHarness(opts, existing);
  const providerType = resolveProviderType(
    { ...opts, executionHarness },
    existing,
  );
  const effectiveOpts: AgentSessionOptions = {
    ...opts,
    executionHarness,
    providerType,
  };
  const workOwner = await resolveReadOnlySessionWorkOwner(opts, existing);
  return {
    existing,
    options: effectiveOpts,
    context: createSessionMatchContext(
      opts,
      effectiveOpts,
      providerType,
      workOwner,
    ),
  };
}

function getSessionChangedOptionNames(
  existing: ActiveSession,
  opts: AgentSessionOptions,
  context: SessionMatchContext,
  includeCapabilitySnapshot = true,
): string[] {
  const comparisons: [string, unknown, unknown][] = [
    [
      'managedDelegationSurface',
      existing.managedDelegationSurface,
      opts.managedDelegationSurface,
    ],
    ['providerType', existing.providerType, context.providerType],
    ['executionHarness', existing.executionHarness, opts.executionHarness],
    ['executionContext', existing.executionContext, opts.executionContext],
    ['workOwner', existing.workOwnerKey, context.requestedWorkOwnerKey],
    ['model', existing.model, opts.model],
    ['selectedModel', existing.selectedModel, context.requestedSelectedModel],
    [
      'pluginSelections',
      existing.pluginSelectionsSignature,
      context.requestedPluginSelectionsSignature,
    ],
    [
      'deferredToolsAllowed',
      existing.deferredToolsAllowed,
      opts.deferredToolsAllowed !== false,
    ],
  ];
  if (
    !managedDelegationModesShareProviderSession(
      existing.managedDelegationMode,
      opts.managedDelegationMode,
    )
  ) {
    comparisons.push([
      'managedDelegationMode',
      existing.managedDelegationMode,
      opts.managedDelegationMode,
    ]);
  }
  comparisons.push(
    ['assistantMode', existing.assistantMode, context.requestedMode],
    ['toolProfile', existing.toolProfileHash, context.requestedToolProfileHash],
    [
      'interfaceTools',
      interfaceToolsSignature(existing.interfaceTools),
      context.requestedInterfaceToolsSignature,
    ],
    ['authGeneration', existing.authGeneration, context.currentAuthGeneration],
    ['routing', existing.aiCreditsRoutingSignature, context.routingSignature],
  );
  if (includeCapabilitySnapshot) {
    comparisons.push(
      [
        'systemPromptAppend',
        existing.systemPromptAppend,
        opts.systemPromptAppend,
      ],
      [
        'codeGraphToolsAdvertised',
        existing.codeGraphToolsAdvertised,
        opts.codeGraphToolsAdvertised ?? false,
      ],
      [
        'sessionApprovalRules',
        true,
        sessionApprovalRulesReusable(existing, opts),
      ],
    );
  }
  return comparisons
    .filter(([, before, after]) => before !== after)
    .map(([name]) => name);
}

function sessionMatchesOptions(
  existing: ActiveSession,
  opts: AgentSessionOptions,
  context: SessionMatchContext,
): boolean {
  return getSessionChangedOptionNames(existing, opts, context).length === 0;
}

function sessionApprovalRulesReusable(
  existing: ActiveSession,
  opts: AgentSessionOptions,
): boolean {
  const requested = opts.sessionApprovalRules;
  const live = existing.sessionApprovalRules;
  if (requested === undefined) return true;
  return (
    live !== undefined &&
    sessionApprovalRulesWithin(live, requested) &&
    sessionApprovalRulesWithin(requested, live)
  );
}

export function restrictSessionApprovalRules(
  projectId: string,
  worktreeId: string,
  chatId: string,
  rules: readonly ApprovalRule[],
): void {
  const live = sessions.get(
    sessionKey(projectId, worktreeId, chatId),
  )?.sessionApprovalRules;
  if (!live) return;
  const kept = limitAllowRules(live, rules);
  if (kept.length !== live.length) live.splice(0, live.length, ...kept);
  live.push(...sendDenyRulesBeyond(live, rules));
}

function looserApprovalMode(
  a: ApprovalMode | undefined,
  b: ApprovalMode | undefined,
): ApprovalMode | undefined {
  if (a === undefined || b === undefined) return undefined;
  return isStricterApprovalMode(a, b) ? b : a;
}

function trackAppliedApproval(
  session: AgentSession,
  createdWith: ApprovalMode | undefined,
  rules: readonly ApprovalRule[] | undefined,
): void {
  session.getAppliedApprovalRules = (): readonly ApprovalRule[] | undefined =>
    rules;
  const apply = session.setApprovalMode.bind(session);
  let settled = createdWith;
  type CallWindow = { modes: ApprovalMode[]; failed: boolean; pending: number };
  const openWindow = (): CallWindow => ({
    modes: [],
    failed: false,
    pending: 0,
  });
  let calls = openWindow();
  const loosestOf = (
    modes: readonly ApprovalMode[],
    from: ApprovalMode | undefined,
  ): ApprovalMode | undefined =>
    modes.reduce<ApprovalMode | undefined>(looserApprovalMode, from);
  session.getAppliedApprovalMode = (): ApprovalMode | undefined =>
    calls.pending > 0 ? loosestOf(calls.modes, settled) : settled;
  session.setApprovalMode = async (mode: ApprovalMode): Promise<void> => {
    const current = calls;
    current.modes.push(mode);
    current.pending += 1;
    try {
      await apply(mode);
    } catch (error) {
      current.failed = true;
      throw error;
    } finally {
      current.pending -= 1;
      if (current.pending === 0) {
        const [first, ...rest] = current.modes;
        settled = current.failed
          ? loosestOf(current.modes, settled)
          : loosestOf(rest, first);
        calls = openWindow();
      }
    }
  };
}

function sessionIdentityMatchesOptions(
  existing: ActiveSession,
  opts: AgentSessionOptions,
  context: SessionMatchContext,
): boolean {
  return (
    getSessionChangedOptionNames(existing, opts, context, false).length === 0
  );
}

function isRecognizedManagedDelegationSurface(
  surface: AgentSessionOptions['managedDelegationSurface'],
): boolean {
  return (
    surface === 'worktree-chat' ||
    surface === 'cowork-chat' ||
    surface === 'app-advisor-chat'
  );
}

function managedDelegationModesShareProviderSession(
  current: AgentSessionOptions['managedDelegationMode'],
  requested: AgentSessionOptions['managedDelegationMode'],
): boolean {
  if (current === requested) return true;
  return (
    (current === 'explicit-only' || current === 'proactive') &&
    (requested === 'explicit-only' || requested === 'proactive')
  );
}

export async function canReuseSession(
  opts: AgentSessionOptions,
): Promise<boolean> {
  const comparison = await getReadOnlySessionComparison(opts);
  return (
    comparison !== undefined &&
    sessionMatchesOptions(
      comparison.existing,
      comparison.options,
      comparison.context,
    )
  );
}

export async function getSessionChangedOptions(
  opts: AgentSessionOptions,
): Promise<string[]> {
  const comparison = await getReadOnlySessionComparison(opts);
  return comparison
    ? getSessionChangedOptionNames(
        comparison.existing,
        comparison.options,
        comparison.context,
      )
    : [];
}

export async function canPreserveSessionCapabilitySnapshot(
  opts: AgentSessionOptions,
): Promise<boolean> {
  const comparison = await getReadOnlySessionComparison(opts);
  return (
    comparison !== undefined &&
    sessionIdentityMatchesOptions(
      comparison.existing,
      comparison.options,
      comparison.context,
    )
  );
}

export function resolveSessionRoutingSignature(
  opts: AgentSessionOptions,
  providerType: AgentProviderType,
): string {
  if (providerType !== 'claude' && providerType !== 'codex')
    return resolveAiCreditsRoutingSignature(opts, providerType);
  const host = agentSessionHostPort();
  const nativeSignIn = host.accountProxyChatUsesNativeSignIn(
    providerType,
    sessionKey(opts.projectId, opts.worktreeId, opts.chatId),
  );
  const base = resolveAiCreditsRoutingSignature(
    nativeSignIn ? { ...opts, subscriptionBillingOverride: true } : opts,
    providerType,
  );
  const proxy = host.accountProxySettingsSignature(providerType);
  const signature = `${proxy ? `${base}|${proxy}` : base}${
    nativeSignIn ? '|claude-sign-in' : ''
  }`;
  return opts.requiredAccountProxyConnectionId
    ? `${signature}|required-account-proxy:${opts.requiredAccountProxyConnectionId}`
    : signature;
}

function orgGatewayRoutingSignature(
  route: Pick<GatewayModelEntry, 'organizationId' | 'aiGatewayId' | 'baseUrl'>,
  model: string | undefined,
): string {
  return `routed:org:${route.organizationId ?? ''}:${route.aiGatewayId ? `gateway=${route.aiGatewayId}:` : ''}${route.baseUrl ?? ''}:${model ?? ''}`;
}

function resolveAiCreditsRoutingSignature(
  opts: AgentSessionOptions,
  providerType: AgentProviderType,
): string {
  if (providerType === 'opencode') {
    if (!opts.model || getRawOpenCodeModelId(opts.model)) return 'native';
    const route = resolveGatewayModelEntry(opts.model);
    if (!route) return 'native';
    return route.origin === 'org-gateway'
      ? orgGatewayRoutingSignature(route, opts.model)
      : `routed:${opts.model ?? ''}`;
  }
  if (providerType !== 'claude' && providerType !== 'codex') {
    return 'native';
  }
  const host = agentSessionHostPort();
  const aiCreditsRouting = host.effectiveTabAiCreditsRouting(
    opts.aiCreditsRouting,
    billedProviderFor(providerType),
  );
  if (isGatewayOnlyModel(opts.model)) {
    const route = resolveGatewayModelEntry(opts.model);
    return route?.origin === 'org-gateway'
      ? orgGatewayRoutingSignature(route, opts.model)
      : `routed:${opts.model ?? ''}`;
  }
  if (opts.subscriptionBillingOverride) return 'native-forced';
  if (aiCreditsRouting?.active) {
    const model = aiCreditsRouting.modelId ?? opts.model;
    const route = resolveGatewayModelEntry(model);
    return route?.origin === 'org-gateway'
      ? orgGatewayRoutingSignature(route, model)
      : `routed:${model ?? ''}`;
  }
  const activation = host.resolveAiCreditsRoutingActivation(
    aiCreditsRouting,
    providerType,
  );
  if (!activation) {
    const signedOut = host.peekSignedOutBillingRoute(providerType);
    if (signedOut === 'routes') return `routed:${opts.model ?? ''}`;
    return signedOut;
  }
  return `routed:${activation.modelId ?? opts.model ?? ''}`;
}

export function getSession(
  projectId: string,
  worktreeId: string,
  chatId: string,
): AgentSession | undefined {
  return sessions.get(sessionKey(projectId, worktreeId, chatId))?.session;
}

export function getSessionDeferredToolsAllowed(
  projectId: string,
  worktreeId: string,
  chatId: string,
): boolean | undefined {
  return sessions.get(sessionKey(projectId, worktreeId, chatId))
    ?.deferredToolsAllowed;
}

export function getSessionPluginSelections(
  projectId: string,
  worktreeId: string,
  chatId: string,
): ChatTabPluginSelections | undefined {
  return sessions.get(sessionKey(projectId, worktreeId, chatId))
    ?.pluginSelections;
}

export function getSessionGlobalPluginDefaultsRevision(
  projectId: string,
  worktreeId: string,
  chatId: string,
): number | undefined {
  return sessions.get(sessionKey(projectId, worktreeId, chatId))
    ?.inheritedPluginDefaultsRevision;
}

export async function drainChatSessionEvents(
  projectId: string,
  worktreeId: string,
  chatId: string,
): Promise<void> {
  await sessions
    .get(sessionKey(projectId, worktreeId, chatId))
    ?.drainEventsBeforeRemoval?.();
}

export function getSessionProviderType(
  projectId: string,
  worktreeId: string,
  chatId: string,
): AgentProviderType | undefined {
  return sessions.get(sessionKey(projectId, worktreeId, chatId))?.providerType;
}

export function getSessionExecutionHarness(
  projectId: string,
  worktreeId: string,
  chatId: string,
): AgentSessionOptions['executionHarness'] {
  return sessions.get(sessionKey(projectId, worktreeId, chatId))
    ?.executionHarness;
}

export function isSessionAiCreditsRouted(
  projectId: string,
  worktreeId: string,
  chatId: string,
): boolean {
  return getSessionAiCreditsRoutedState(projectId, worktreeId, chatId) === true;
}

export function getSessionAiCreditsRoutedState(
  projectId: string,
  worktreeId: string,
  chatId: string,
): boolean | undefined {
  const active = sessions.get(sessionKey(projectId, worktreeId, chatId));
  if (!active) return undefined;
  if (active.accountProxyRouted) return false;
  return active.aiCreditsRoutingSignature.startsWith('routed:');
}

export function recordSessionAccountProxyRoute(
  key: string,
  routed: boolean,
): void {
  const entry = sessions.get(key);
  if (entry) {
    entry.accountProxyRouted = routed;
    entry.nativeLogin = undefined;
  }
  getExecutionObservabilityIngest().setChatTurnAccountProxyRouted(key, routed);
}

export function recordSessionNativeLogin(key: string, native: boolean): void {
  const entry = sessions.get(key);
  if (entry) entry.nativeLogin = native;
}

export function isSessionNativeLogin(
  projectId: string,
  worktreeId: string,
  chatId: string,
): boolean {
  return (
    sessions.get(sessionKey(projectId, worktreeId, chatId))?.nativeLogin ===
    true
  );
}

export function isSessionAccountProxyRouted(
  projectId: string,
  worktreeId: string,
  chatId: string,
): boolean {
  return (
    sessions.get(sessionKey(projectId, worktreeId, chatId))
      ?.accountProxyRouted === true
  );
}

export function getActiveChatIds(
  projectId: string,
  worktreeId: string,
): string[] {
  const prefix = `${projectId}/${worktreeId}/`;
  const chatIds: string[] = [];
  for (const [key, entry] of Array.from(sessions.entries())) {
    if (
      key.startsWith(prefix) &&
      (sessionTurnActive(key, entry) || entry.pendingMessageCount > 0)
    ) {
      chatIds.push(key.slice(prefix.length));
    }
  }
  return chatIds;
}

export function hasPendingCodexContinuation(
  projectId: string,
  worktreeId: string,
  chatId: string,
): boolean {
  return (
    sessions.get(sessionKey(projectId, worktreeId, chatId))
      ?.codexContinuationRevivalTurn !== undefined
  );
}

function toChatActiveSessionInfo(
  key: string,
  entry: ActiveSession,
): ChatActiveSessionInfo {
  const parsed = parseSessionKey(key);

  return {
    chatId: parsed.chatId,
    projectId: parsed.projectId,
    worktreeId: parsed.worktreeId,
    providerType: entry.providerType,
    ...(entry.executionHarness
      ? { executionHarness: entry.executionHarness }
      : {}),
    turnActive: sessionTurnActive(key, entry),
    createdAt: entry.createdAt,
    lastActivityAt: entry.lastActivityAt,
    turnCount: entry.turnCount,
    pendingMessageCount: entry.pendingMessageCount,
    ...(entry.activeBackgroundTaskIds.size > 0
      ? { activeBackgroundTaskCount: entry.activeBackgroundTaskIds.size }
      : {}),
    ...(entry.model ? { model: entry.model } : {}),
    ...(entry.turnStartedAt !== undefined
      ? {
          turnStartedAt: entry.turnStartedAt,
          turnElapsedMs:
            entry.turnElapsedBeforeCurrentSegmentMs +
            Math.max(0, Date.now() - entry.turnStartedAt),
        }
      : {}),
    ...(entry.lastEventType ? { lastEventType: entry.lastEventType } : {}),
    ...(entry.session.settingApplication
      ? { settingApplication: { ...entry.session.settingApplication } }
      : {}),
    ...turnSettingsInfo(key, entry),
  };
}

function turnSettingsInfo(
  key: string,
  entry: ActiveSession,
): Pick<ChatActiveSessionInfo, 'turnSettings'> {
  if (!sessionTurnActive(key, entry)) return {};
  const applied = entry.session.getAppliedTurnSettings?.();
  return applied ? { turnSettings: { ...applied } } : {};
}

export function getActiveSessionInfos(
  projectId: string,
  worktreeId: string,
): ChatActiveSessionInfo[] {
  const prefix = `${projectId}/${worktreeId}/`;
  const infos: ChatActiveSessionInfo[] = [];

  for (const [key, entry] of Array.from(sessions.entries())) {
    if (!key.startsWith(prefix)) {
      continue;
    }

    infos.push(toChatActiveSessionInfo(key, entry));
  }

  return infos;
}

export function getActiveSessionCapabilityProfile(
  projectId: string,
  worktreeId: string,
  chatId: string,
):
  | Pick<
      ActiveSession,
      'assistantMode' | 'codeGraphToolsAdvertised' | 'interfaceTools'
    >
  | undefined {
  const session = sessions.get(buildSessionKey(projectId, worktreeId, chatId));
  if (!session) return undefined;
  return {
    assistantMode: session.assistantMode,
    codeGraphToolsAdvertised: session.codeGraphToolsAdvertised,
    interfaceTools: session.interfaceTools ?? [],
  };
}

export function getAllActiveSessionInfos(): ChatActiveSessionInfo[] {
  const infos: ChatActiveSessionInfo[] = [];

  for (const [key, entry] of Array.from(sessions.entries())) {
    infos.push(toChatActiveSessionInfo(key, entry));
  }

  return infos;
}

export async function refreshCodexSessionsAfterMcpOAuth(input: {
  serverId: string;
  configId: string;
}): Promise<void> {
  const matching: ActiveSession[] = [];
  for (const entry of Array.from(sessions.values())) {
    if (entry.executionHarness !== 'codex' || !entry.session.reloadMcpServers) {
      continue;
    }
    const route = entry.session.usesMcpServerConfig?.(
      input.serverId,
      input.configId,
    );
    if (route) matching.push(entry);
  }

  await Promise.all(
    matching.map(async (entry) => {
      try {
        await entry.session.reloadMcpServers?.();
        if (!entry.turnActive || !entry.session.steerActiveTurn) return;
        await entry.session.steerActiveTurn(
          '<system_instruction>An MCP server is now connected and its refresh is queued for the next Codex turn. If the current request actually needs the newly connected MCP, end this turn by calling ImmediateTurnRestart. Otherwise continue normally and do not call the restart tool.</system_instruction>',
        );
      } catch (error) {
        logMainProcessWarn(
          `[session-manager] Failed to refresh MCP ${input.serverId}/${input.configId} for a Codex session`,
          error,
        );
      }
    }),
  );
}

export async function destroySession(
  projectId: string,
  worktreeId: string,
  chatId: string,
  options?: {
    suppressObservabilityInterrupt?: boolean;
    ifCurrentRoute?: { session: AgentSession; onRemoved: () => void };
    retainDelegations?: boolean;
    closesChat?: boolean;
    isStillMeant?: () => boolean;
  },
): Promise<void> {
  const isMeant = (): boolean =>
    options?.closesChat === true || options?.isStillMeant?.() !== false;
  if (!isMeant()) return;
  const key = sessionKey(projectId, worktreeId, chatId);
  const named = sessions.get(key);
  if (
    options?.retainDelegations !== true &&
    needsDelegationScopeClose({ projectId, worktreeId })
  )
    await closeDelegationScope({ projectId, worktreeId, chatId });
  const entry = sessions.get(key);
  if (entry && entry !== named && options?.closesChat !== true) return;
  if (!isMeant()) return;
  const expected = options?.ifCurrentRoute;
  if (
    expected &&
    (entry?.session !== expected.session ||
      entry.onRemoved !== expected.onRemoved)
  )
    return;
  void suppressCodexAuthenticationRecovery({ projectId, worktreeId, chatId });
  if (!entry) return Promise.resolve();
  const finishRemoval = detachSessionForTeardown(key, entry);
  rejectAllForSession(key);
  return entry.session
    .destroy()
    .finally(() =>
      isSessionKeyReplaced(key, entry)
        ? undefined
        : flushAndStopOutputPollingForSession(key),
    )
    .finally(() => notifySessionEndedBackgroundTasks(key, entry))
    .finally(() => {
      if (
        options?.suppressObservabilityInterrupt !== true &&
        !isSessionKeyReplaced(key, entry)
      ) {
        getExecutionObservabilityIngest().interruptMatchingEntries(
          `chat:${key}`,
        );
      }
    })
    .finally(finishRemoval)
    .finally(() => {
      if (!isSessionKeyReplaced(key, entry))
        agentSessionHostPort().cleanupChatSkillPluginDir(
          projectId,
          worktreeId,
          chatId,
        );
    });
}

export async function destroyWorktreeSessions(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  if (needsDelegationScopeClose({ projectId, worktreeId }))
    await closeDelegationScope({ projectId, worktreeId });
  const prefix = `${projectId}/${worktreeId}/`;
  const toDestroy: { key: string; entry: ActiveSession }[] = [];

  for (const [key, entry] of Array.from(sessions.entries())) {
    if (key.startsWith(prefix)) {
      toDestroy.push({ key, entry });
    }
  }

  for (const { key, entry } of toDestroy) {
    const onRemoved = entry.onRemoved;
    const drainEventsBeforeRemoval = entry.drainEventsBeforeRemoval;
    entry.onRemoved = undefined;
    removeSessionEntry(key);
    rejectAllForSession(key);
    try {
      await entry.session.destroy();
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(
        `[destroyWorktreeSessions] Failed to destroy session ${key}:`,
        err,
      );
    }
    await flushAndStopOutputPollingForSession(key);
    notifySessionEndedBackgroundTasks(key, entry);
    getExecutionObservabilityIngest().interruptMatchingEntries(`chat:${key}`);
    try {
      await drainEventsBeforeRemoval?.();
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(
        `[destroyWorktreeSessions] Failed to drain session events for ${key}:`,
        err,
      );
    } finally {
      try {
        onRemoved?.();
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error(
          `[session-manager] Session removal callback failed for ${key}:`,
          err,
        );
      }
    }
  }

  agentSessionHostPort().cleanupWorktreeChatPluginDirs(projectId, worktreeId);
}

export async function destroyAllSessions(
  options: { recordInterrupted?: boolean } = {},
): Promise<void> {
  if (options.recordInterrupted) sessionShutdownStarted = true;
  const entries = Array.from(sessions.entries());
  if (options.recordInterrupted) {
    await Promise.all(
      entries.map(async ([key, entry]) => {
        try {
          await entry.drainEventsBeforeRemoval?.();
        } catch (error) {
          // eslint-disable-next-line no-console
          console.error(
            `[SessionManager] Failed to drain provider events before shutdown for ${key}:`,
            error,
          );
        }
      }),
    );
  }
  const interrupted = entries
    .filter(
      ([, entry]) =>
        entry.turnActive ||
        entry.pendingMessageCount > 0 ||
        entry.activeBackgroundTaskIds.size > 0 ||
        Boolean(entry.codexContinuationRevivalTurn),
    )
    .map(([key, entry]) => {
      const interruptedUserMessageId = providerTurnUserMessageId(key, entry);
      return {
        entry,
        turnActive: entry.turnActive,
        interruptedChat: {
          ...parseSessionKey(key),
          provider: entry.providerType,
          ...(interruptedUserMessageId ? { interruptedUserMessageId } : {}),
          ...(entry.turnStartedAt !== undefined
            ? { turnStartedAt: entry.turnStartedAt }
            : {}),
          detectedAt: Date.now(),
          resumeReason: 'app_shutdown' as const,
          workspaceName: '',
          chatTitle: '',
        },
      };
    });
  const pendingCreations = Array.from(pendingSessionCreations.values()).map(
    (opts) => ({
      projectId: opts.projectId,
      worktreeId: opts.worktreeId,
      chatId: opts.chatId,
      provider: resolveProviderType(opts),
      detectedAt: Date.now(),
      resumeReason: 'app_shutdown' as const,
      workspaceName: '',
      chatTitle: '',
    }),
  );
  const stopped = await Promise.allSettled(
    entries.map(async ([key, entry]) => {
      const finishRemoval = detachSessionForTeardown(key, entry, {
        deferRemoval: options.recordInterrupted,
      });
      rejectAllForSession(key);
      try {
        await entry.session.destroy();
      } finally {
        entry.abortController.abort();
        await flushAndStopOutputPollingForSession(key);
        notifySessionEndedBackgroundTasks(key, entry);
        getExecutionObservabilityIngest().interruptMatchingEntries(
          `chat:${key}`,
        );
        await finishRemoval();
      }
    }),
  );
  agentSessionHostPort().backgroundAndQueue.stopAllOutputPolling();
  claudeDurableCronIds.clear();
  if (options.recordInterrupted)
    agentSessionHostPort().backgroundAndQueue.noteInterruptedBotChats?.(
      interrupted
        .filter(
          ({ turnActive, interruptedChat }) =>
            turnActive &&
            (isBotProjectId(interruptedChat.projectId) ||
              isRealWorkspaceTarget(interruptedChat)),
        )
        .map(({ interruptedChat }) => interruptedChat),
    );
  if (options.recordInterrupted)
    pendingShutdownEntries.push(
      ...interrupted.map(({ interruptedChat }) => interruptedChat),
      ...pendingCreations,
    );
  if (options.recordInterrupted && pendingShutdownEntries.length > 0) {
    await agentSessionHostPort().backgroundAndQueue.recordInterruptedChats(
      pendingShutdownEntries.filter((entry) => isRealWorkspaceTarget(entry)),
    );
    pendingShutdownEntries = [];
  }
  const failures = stopped.filter((result) => result.status === 'rejected');
  if (failures.length) {
    // eslint-disable-next-line no-console
    console.error(
      'Failed to stop one or more chat sessions:',
      failures.map((result) => String(result.reason)),
    );
  }
}

export function suppressCodexAuthenticationRecovery(target: {
  projectId: string;
  worktreeId: string;
  chatId: string;
}): Promise<boolean> {
  const recovery = authenticationRecovery;
  const key = sessionKey(target.projectId, target.worktreeId, target.chatId);
  let activeAttemptId: string | undefined;
  if (recovery?.targets.has(key)) {
    recovery.suppressed.add(key);
    activeAttemptId = recovery.attemptId;
  }
  let ended = false;
  return Promise.resolve()
    .then(async () => {
      const backgroundAndQueue = agentSessionHostPort().backgroundAndQueue;
      const attemptId =
        (await backgroundAndQueue.releaseAuthenticationPauseForStop(
          target,
          activeAttemptId,
        )) ?? activeAttemptId;
      if (!attemptId) return;
      ended = true;
      await backgroundAndQueue.clearAuthenticationInterruptedChat(
        target,
        attemptId,
      );
    })
    .catch((error: unknown) =>
      logMainProcessWarn('Could not clear login recovery after Stop.', error),
    )
    .then(() => ended);
}

export function getCodexAuthenticationActiveWorkCount(): number {
  return (
    Array.from(sessions.values()).filter(
      (entry) =>
        entry.executionHarness === 'codex' &&
        (entry.turnActive ||
          entry.pendingMessageCount > 0 ||
          entry.activeBackgroundTaskIds.size > 0 ||
          entry.codexContinuationRevivalTurn),
    ).length +
    Array.from(pendingSessionCreations.values()).filter(
      (opts) => resolveExecutionHarness(opts) === 'codex',
    ).length
  );
}

export function pauseCodexSessionsForAuthentication(attemptId: string): {
  paused: Promise<number>;
  release: () => void;
} {
  if (codexAuthenticationGate)
    throw new Error('Codex sign-in is already active.');
  let release = (): void => {};
  codexAuthenticationGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  codexAuthenticationEpoch += 1;
  const entries = Array.from(sessions.entries()).filter(
    ([, entry]) => entry.executionHarness === 'codex',
  );
  const pending = Array.from(pendingSessionCreations.values()).filter(
    (opts) => resolveExecutionHarness(opts) === 'codex',
  );
  const recovery = {
    attemptId,
    targets: new Set([
      ...entries
        .filter(
          ([, entry]) =>
            entry.turnActive ||
            entry.pendingMessageCount > 0 ||
            entry.activeBackgroundTaskIds.size > 0 ||
            entry.codexContinuationRevivalTurn,
        )
        .map(([key]) => key),
      ...pending.map((opts) =>
        sessionKey(opts.projectId, opts.worktreeId, opts.chatId),
      ),
    ]),
    suppressed: new Set<string>(),
  };
  authenticationRecovery = recovery;
  const paused = (async (): Promise<number> => {
    const backgroundAndQueue = agentSessionHostPort().backgroundAndQueue;
    const interrupted: UsageLimitedChatEntry[] = pending.map((opts) => ({
      projectId: opts.projectId,
      worktreeId: opts.worktreeId,
      chatId: opts.chatId,
      provider: resolveProviderType(opts),
      detectedAt: Date.now(),
      resumeReason: 'provider_sign_in',
      authenticationAttemptId: attemptId,
      workspaceName: '',
      chatTitle: '',
    }));
    for (const [key, entry] of entries) {
      await entry.drainEventsBeforeRemoval?.();
      if (sessions.get(key) !== entry) continue;
      if (
        entry.turnActive ||
        entry.pendingMessageCount > 0 ||
        entry.activeBackgroundTaskIds.size > 0 ||
        entry.codexContinuationRevivalTurn
      ) {
        const target = parseSessionKey(key);
        const interruptedUserMessageId = providerTurnUserMessageId(key, entry);
        interrupted.push({
          ...target,
          provider: entry.providerType,
          ...(interruptedUserMessageId ? { interruptedUserMessageId } : {}),
          detectedAt: Date.now(),
          resumeReason: 'provider_sign_in',
          authenticationAttemptId: attemptId,
          workspaceName: '',
          chatTitle: '',
        });
      }
    }
    const pauses = await Promise.allSettled(
      interrupted.map((target) =>
        backgroundAndQueue.pauseForAuthentication(target, attemptId),
      ),
    );
    const refused = pauses.find((result) => result.status === 'rejected');
    if (refused?.status === 'rejected') {
      for (const target of interrupted)
        backgroundAndQueue.releaseAuthenticationPause(target, attemptId);
      throw refused.reason instanceof Error
        ? refused.reason
        : new Error(String(refused.reason));
    }
    const recorded = interrupted.filter(
      (target) =>
        isRealWorkspaceTarget(target) &&
        !recovery.suppressed.has(
          sessionKey(target.projectId, target.worktreeId, target.chatId),
        ),
    );
    const recordedKeys = new Set(
      recorded.map((target) =>
        sessionKey(target.projectId, target.worktreeId, target.chatId),
      ),
    );
    try {
      await backgroundAndQueue.recordInterruptedChats(recorded);
    } catch (error) {
      for (const target of interrupted)
        backgroundAndQueue.releaseAuthenticationPause(target, attemptId);
      throw error;
    }
    for (const target of interrupted) {
      const key = sessionKey(
        target.projectId,
        target.worktreeId,
        target.chatId,
      );
      if (!recordedKeys.has(key))
        backgroundAndQueue.releaseAuthenticationPause(target, attemptId);
    }
    const results = await Promise.allSettled(
      entries.map(async ([key, entry]) => {
        if (sessions.get(key) !== entry) return;
        if (
          !entry.turnActive &&
          entry.pendingMessageCount === 0 &&
          entry.activeBackgroundTaskIds.size === 0 &&
          !entry.codexContinuationRevivalTurn
        ) {
          const target = parseSessionKey(key);
          await backgroundAndQueue.clearAuthenticationInterruptedChat(
            target,
            attemptId,
          );
          backgroundAndQueue.releaseAuthenticationPause(target, attemptId);
        }
        rejectAllForSession(key);
        await entry.session.destroy();
        entry.abortController.abort();
        await flushAndStopOutputPollingForSession(key);
        notifySessionEndedBackgroundTasks(key, entry);
        getExecutionObservabilityIngest().interruptMatchingEntries(
          `chat:${key}`,
        );
        await entry.drainEventsBeforeRemoval?.();
        await detachSessionForTeardown(key, entry)();
      }),
    );
    const failure = results.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected')
      throw failure.reason instanceof Error
        ? failure.reason
        : new Error(String(failure.reason));
    return recorded.length;
  })();
  return {
    paused,
    release: (): void => {
      codexAuthenticationGate = null;
      if (authenticationRecovery === recovery) authenticationRecovery = null;
      release();
    },
  };
}

export async function destroySessionsByProvider(
  providerType: AgentProviderType,
): Promise<void> {
  return destroyMatchingSessions(
    (entry) => entry.providerType === providerType,
  );
}

export async function destroySessionsByModel(model: ChatModel): Promise<void> {
  return destroyMatchingSessions((entry) => entry.model === model);
}

async function destroyMatchingSessions(
  predicate: (entry: ActiveSession) => boolean,
): Promise<void> {
  const toDestroy: { key: string; entry: ActiveSession }[] = [];

  for (const [key, entry] of Array.from(sessions.entries())) {
    if (predicate(entry)) {
      toDestroy.push({ key, entry });
    }
  }

  for (const { key } of toDestroy) {
    markSessionTeardownCause(key, 'recycle');
  }

  for (const { key, entry } of toDestroy) {
    await destroySessionEntry(key, entry, 'destroySessionsByProvider');
  }
}

function isSessionKeyReplaced(key: string, entry: ActiveSession): boolean {
  const current = sessions.get(key);
  return current !== undefined && current !== entry;
}

const QUIT_LATE_EVENT_DRAIN_MS = 5_000;

async function waitForQuitDrain(
  key: string,
  drained: Promise<void> | undefined,
): Promise<void> {
  if (!drained) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<'expired'>((resolve) => {
    timer = setTimeout(() => resolve('expired'), QUIT_LATE_EVENT_DRAIN_MS);
  });
  try {
    if ((await Promise.race([drained, expired])) === 'expired')
      logMainProcessWarn(
        `[session-manager] Quit stopped waiting for session events of ${key}`,
      );
  } finally {
    clearTimeout(timer);
  }
}

function detachSessionForTeardown(
  key: string,
  entry: ActiveSession,
  options: { deferRemoval?: boolean } = {},
): () => Promise<void> {
  if (sessions.get(key) === entry) clearPresentationTurn(key);
  const { onRemoved, drainEventsBeforeRemoval } = entry;
  let markEnded = (): void => undefined;
  const ended = new Promise<void>((resolve) => {
    markEnded = resolve;
  });
  const teardowns = sessionTeardowns.get(key) ?? new Set<SessionTeardown>();
  const teardown: SessionTeardown = {
    entry,
    ended,
    end: () => {
      if (!teardowns.delete(teardown)) return;
      try {
        if (options.deferRemoval) removeSessionEntry(key, entry);
        onRemoved?.();
      } catch (error) {
        logMainProcessWarn(
          `[session-manager] Session removal callback failed for ${key}`,
          error,
        );
      } finally {
        if (teardowns.size === 0 && sessionTeardowns.get(key) === teardowns)
          sessionTeardowns.delete(key);
        markEnded();
      }
    },
  };
  teardowns.add(teardown);
  sessionTeardowns.set(key, teardowns);
  entry.onRemoved = undefined;
  if (!options.deferRemoval) removeSessionEntry(key, entry);
  return async (): Promise<void> => {
    try {
      const drained = drainEventsBeforeRemoval?.();
      await (options.deferRemoval ? waitForQuitDrain(key, drained) : drained);
    } catch (error) {
      logMainProcessWarn(
        `[session-manager] Failed to drain session events for ${key}`,
        error,
      );
    } finally {
      teardown.end();
    }
  };
}

export async function forceEndSessionTeardowns(
  projectId: string,
  worktreeId: string,
  chatId: string,
  endProcesses: (sessionInstanceId: string) => Promise<void>,
  settleMs: number,
): Promise<boolean> {
  const closing = Array.from(
    sessionTeardowns.get(sessionKey(projectId, worktreeId, chatId)) ?? [],
  );
  const closed = await Promise.all(
    closing.map(async ({ entry, ended, end }) => {
      entry.abortController.abort();
      const onClaudeCli = sessionRunsClaudeCli(entry);
      if (onClaudeCli) await endProcesses(getSessionInstanceId(entry.session));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settled = await Promise.race([
        ended.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), settleMs);
        }),
      ]);
      clearTimeout(timer);
      if (onClaudeCli) end();
      return settled || onClaudeCli;
    }),
  );
  return closed.length > 0 && closed.every(Boolean);
}

async function destroySessionEntry(
  key: string,
  entry: ActiveSession,
  logPrefix: string,
  options: { keepsOpenTurn?: boolean } = {},
): Promise<void> {
  const registered = sessions.get(key);
  const ownsKeyRequests = registered === undefined || registered === entry;
  const finishRemoval = detachSessionForTeardown(key, entry);
  if (ownsKeyRequests) rejectAllForSession(key);
  try {
    await entry.session.destroy();
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[${logPrefix}] Failed to destroy session ${key}:`, err);
  } finally {
    const replaced = isSessionKeyReplaced(key, entry);
    if (!replaced) await flushAndStopOutputPollingForSession(key);
    notifySessionEndedBackgroundTasks(key, entry);
    if (!replaced && options.keepsOpenTurn !== true)
      getExecutionObservabilityIngest().interruptMatchingEntries(`chat:${key}`);
    await finishRemoval();
  }
}

const preparingTurnCounts = new Map<string, number>();
interface SessionTeardown {
  readonly entry: ActiveSession;
  readonly ended: Promise<void>;
  readonly end: () => void;
}
const sessionTeardowns = new Map<string, Set<SessionTeardown>>();

let sessionPolicyRevision = 0;
let sessionPolicyChangesInProgress = 0;
const sessionPolicyChangeWaiters = new Set<() => void>();

export function currentSessionPolicyRevision(): number {
  return sessionPolicyRevision;
}

export function beginSessionPolicyChange(): () => void {
  sessionPolicyRevision += 1;
  sessionPolicyChangesInProgress += 1;
  let ended = false;
  return (): void => {
    if (ended) return;
    ended = true;
    sessionPolicyRevision += 1;
    sessionPolicyChangesInProgress -= 1;
    if (sessionPolicyChangesInProgress > 0) return;
    for (const resolve of Array.from(sessionPolicyChangeWaiters)) resolve();
    sessionPolicyChangeWaiters.clear();
  };
}

export function sessionPolicyChangesSettled(
  timeoutMs: number,
): Promise<boolean> {
  if (sessionPolicyChangesInProgress === 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const settled = (): void => {
      clearTimeout(timeout);
      resolve(true);
    };
    const timeout = setTimeout(() => {
      sessionPolicyChangeWaiters.delete(settled);
      resolve(false);
    }, timeoutMs);
    sessionPolicyChangeWaiters.add(settled);
  });
}

function retiredByPolicyChange(entry: ActiveSession): boolean {
  return entry.recreateReasons?.has('organization') === true;
}

export function chatSessionAwaitsNewRoute(key: string): boolean {
  const entry = sessions.get(key);
  return (
    entry !== undefined &&
    (sessionPolicyChangesInProgress > 0 ||
      entry.policyRevision !== sessionPolicyRevision)
  );
}

export function beginSessionTurnPreparation(key: string): () => void {
  preparingTurnCounts.set(key, (preparingTurnCounts.get(key) ?? 0) + 1);
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    const remaining = (preparingTurnCounts.get(key) ?? 1) - 1;
    if (remaining > 0) preparingTurnCounts.set(key, remaining);
    else preparingTurnCounts.delete(key);
  };
}

const handedOffTurnPreparations = new Map<string, Array<() => void>>();

export function releaseSessionTurnPreparationOnActivation(
  key: string,
  release: () => void,
): void {
  if (!sessions.has(key)) {
    release();
    return;
  }
  const pending = handedOffTurnPreparations.get(key) ?? [];
  pending.push(release);
  handedOffTurnPreparations.set(key, pending);
}

function releaseHandedOffTurnPreparations(
  key: string,
  scope: 'next' | 'all',
): void {
  const pending = handedOffTurnPreparations.get(key);
  if (!pending) return;
  const released = scope === 'all' ? pending.splice(0) : pending.splice(0, 1);
  if (pending.length === 0) handedOffTurnPreparations.delete(key);
  for (const release of released) release();
}

function sessionCanStartTurnOnItsOwn(
  key: string,
  entry: ActiveSession,
): boolean {
  return (
    entry.turnActive ||
    sessionTurnActive(key, entry) ||
    claudeSessionHasScheduledPrompts(key, entry) ||
    entry.pendingMessageCount > 0 ||
    entry.session.hasPendingSteeringInput?.() === true ||
    preparingTurnCounts.has(key) ||
    hasPendingSessionCreation(key) ||
    entry.codexContinuationRevivalTurn !== undefined ||
    entry.activeBackgroundTaskIds.size > 0 ||
    entry.liveBackgroundTasks.size > 0 ||
    entry.claudeNativeSubagentTasks.size > 0 ||
    entry.codexLiveNativeSubagentTurns.size > 0 ||
    hasLiveDelegations(key) ||
    agentSessionHostPort().hasPendingApprovalsForSession(key) ||
    agentSessionHostPort().hasPendingRequestsForSession(key)
  );
}

const claudeDurableCronIds = new Map<string, Set<string>>();

function claudeSessionHasScheduledPrompts(
  key: string,
  entry: ActiveSession,
): boolean {
  if (entry.executionHarness !== 'claude') return false;
  const crons = entry.claudeSessionCrons;
  return (
    crons.scheduledCount > 0 ||
    crons.listUnreadable ||
    crons.unconfirmedToolUseIds.size > 0 ||
    (claudeDurableCronIds.get(key)?.size ?? 0) > 0
  );
}

const CLAUDE_CRON_SCHEDULING_TOOLS = new Set(['CronCreate', 'ScheduleWakeup']);
const MAX_CONFIRMED_CLAUDE_CRON_TOOL_USES = 256;

function noteClaudeCronToolUse(
  crons: ClaudeSessionCrons,
  toolUseId: string,
): void {
  if (crons.confirmedToolUseIds.has(toolUseId)) return;
  crons.unconfirmedToolUseIds.add(toolUseId);
}

function updateClaudeSessionCronToolUses(
  entry: ActiveSession,
  data: unknown,
): void {
  if (
    entry.executionHarness !== 'claude' ||
    !isPlainRecord(data) ||
    data.type !== 'assistant' ||
    !isPlainRecord(data.message) ||
    !Array.isArray(data.message.content)
  ) {
    return;
  }
  for (const block of data.message.content) {
    if (!isPlainRecord(block) || block.type !== 'tool_use') continue;
    const name = readRecordString(block, 'name');
    const toolUseId = readRecordString(block, 'id');
    if (name && toolUseId && CLAUDE_CRON_SCHEDULING_TOOLS.has(name)) {
      noteClaudeCronToolUse(entry.claudeSessionCrons, toolUseId);
    }
  }
}

export function recordClaudeSessionCronHookInput(
  key: string,
  input: unknown,
): void {
  const entry = sessions.get(key);
  if (!entry || entry.executionHarness !== 'claude' || !isPlainRecord(input))
    return;
  const crons = entry.claudeSessionCrons;
  const event = readRecordString(input, 'hook_event_name');
  const toolName = readRecordString(input, 'tool_name');
  const toolUseId = readRecordString(input, 'tool_use_id');
  if (event === 'PreToolUse') {
    if (toolName && toolUseId && CLAUDE_CRON_SCHEDULING_TOOLS.has(toolName)) {
      noteClaudeCronToolUse(crons, toolUseId);
    }
    return;
  }
  if (event === 'PostToolUse') {
    recordClaudeDurableCronChange(key, toolName, toolUseId, input);
    evaluateIdleSessionRelease(key);
    return;
  }
  if (event !== 'Stop' || typeof input.agent_id === 'string') return;
  const listed = input.session_crons;
  if (!Array.isArray(listed)) {
    crons.listUnreadable = true;
    return;
  }
  crons.listUnreadable = false;
  crons.scheduledCount = listed.length;
  for (const id of Array.from(crons.unconfirmedToolUseIds)) {
    crons.confirmedToolUseIds.add(id);
  }
  crons.unconfirmedToolUseIds.clear();
  while (crons.confirmedToolUseIds.size > MAX_CONFIRMED_CLAUDE_CRON_TOOL_USES) {
    const oldest = crons.confirmedToolUseIds.values().next().value;
    if (typeof oldest !== 'string') break;
    crons.confirmedToolUseIds.delete(oldest);
  }
  evaluateIdleSessionRelease(key);
}

function recordClaudeDurableCronChange(
  key: string,
  toolName: string | undefined,
  toolUseId: string | undefined,
  input: Record<string, unknown>,
): void {
  const toolInput = isPlainRecord(input.tool_input)
    ? input.tool_input
    : undefined;
  const response = isPlainRecord(input.tool_response)
    ? input.tool_response
    : undefined;
  const responseId = response ? readRecordString(response, 'id') : undefined;
  if (toolName === 'CronCreate') {
    const durable =
      response?.durable === true ||
      (toolInput?.durable === true && response?.durable !== false);
    const id = responseId ?? toolUseId;
    if (!durable || !id) return;
    const ids = claudeDurableCronIds.get(key) ?? new Set<string>();
    ids.add(id);
    claudeDurableCronIds.set(key, ids);
    return;
  }
  if (toolName !== 'CronDelete') return;
  const id =
    responseId ?? (toolInput ? readRecordString(toolInput, 'id') : undefined);
  const ids = claudeDurableCronIds.get(key);
  if (!id || !ids) return;
  ids.delete(id);
  if (ids.size === 0) claudeDurableCronIds.delete(key);
}

export function chatSessionCanStartTurnOnItsOwn(
  projectId: string,
  worktreeId: string,
  chatId: string,
): boolean {
  const key = sessionKey(projectId, worktreeId, chatId);
  const entry = sessions.get(key);
  return entry !== undefined && sessionCanStartTurnOnItsOwn(key, entry);
}

export type IdleChatSessionReleaseDecision = 'release' | 'wait' | 'retain';

interface IdleSessionRelease {
  target: { projectId: string; worktreeId: string; chatId: string };
  session: AgentSession;
  confirm: () => Promise<IdleChatSessionReleaseDecision>;
  timer?: ReturnType<typeof setTimeout>;
  phase: 'settling' | 'blocked' | 'confirming';
  settleMs: number;
  providerOutputs: number;
}

const IDLE_SESSION_RELEASE_SETTLE_MS = 5_000;
const IDLE_SESSION_RELEASE_ACTIVE_SETTLE_MS = 30_000;
const IDLE_SESSION_RELEASE_RECHECK_MS = 30_000;

const idleSessionReleases = new Map<string, IdleSessionRelease>();

export function releaseChatSessionWhenIdle(
  target: { projectId: string; worktreeId: string; chatId: string },
  confirm: () => Promise<IdleChatSessionReleaseDecision>,
): void {
  const key = sessionKey(target.projectId, target.worktreeId, target.chatId);
  cancelIdleSessionRelease(key);
  const entry = sessions.get(key);
  if (!entry) return;
  idleSessionReleases.set(key, {
    target: { ...target },
    session: entry.session,
    confirm,
    phase: 'blocked',
    settleMs: IDLE_SESSION_RELEASE_SETTLE_MS,
    providerOutputs: 0,
  });
  evaluateIdleSessionRelease(key);
}

function cancelIdleSessionRelease(key: string): void {
  const release = idleSessionReleases.get(key);
  if (!release) return;
  if (release.timer !== undefined) clearTimeout(release.timer);
  idleSessionReleases.delete(key);
}

function armIdleSessionReleaseTimer(
  key: string,
  release: IdleSessionRelease,
  phase: 'settling' | 'blocked',
): void {
  if (release.timer !== undefined) clearTimeout(release.timer);
  release.phase = phase;
  release.timer = setTimeout(
    () => {
      release.timer = undefined;
      if (idleSessionReleases.get(key) !== release) return;
      if (phase === 'settling') void attemptIdleSessionRelease(key, release);
      else evaluateIdleSessionRelease(key);
    },
    phase === 'settling' ? release.settleMs : IDLE_SESSION_RELEASE_RECHECK_MS,
  );
  release.timer.unref?.();
}

function releaseSessionEntry(
  key: string,
  release: IdleSessionRelease,
): ActiveSession | undefined {
  const entry = sessions.get(key);
  return entry?.session === release.session ? entry : undefined;
}

function evaluateIdleSessionReleases(): void {
  if (idleSessionReleases.size === 0) return;
  for (const key of Array.from(idleSessionReleases.keys())) {
    evaluateIdleSessionRelease(key);
  }
}

function evaluateIdleSessionRelease(
  key: string,
  options: { providerActivity?: boolean } = {},
): void {
  const release = idleSessionReleases.get(key);
  if (!release) return;
  if (options.providerActivity === true) release.providerOutputs += 1;
  if (release.phase === 'confirming') return;
  const entry = releaseSessionEntry(key, release);
  if (!entry) {
    cancelIdleSessionRelease(key);
    return;
  }
  if (sessionCanStartTurnOnItsOwn(key, entry)) {
    release.settleMs = IDLE_SESSION_RELEASE_ACTIVE_SETTLE_MS;
    if (release.phase !== 'blocked' || release.timer === undefined) {
      armIdleSessionReleaseTimer(key, release, 'blocked');
    }
    return;
  }
  if (options.providerActivity === true) {
    release.settleMs = IDLE_SESSION_RELEASE_ACTIVE_SETTLE_MS;
  }
  if (release.phase !== 'settling' || options.providerActivity === true) {
    armIdleSessionReleaseTimer(key, release, 'settling');
  }
}

async function attemptIdleSessionRelease(
  key: string,
  release: IdleSessionRelease,
): Promise<void> {
  const entry = releaseSessionEntry(key, release);
  if (!entry) {
    cancelIdleSessionRelease(key);
    return;
  }
  if (sessionCanStartTurnOnItsOwn(key, entry)) {
    release.settleMs = IDLE_SESSION_RELEASE_ACTIVE_SETTLE_MS;
    armIdleSessionReleaseTimer(key, release, 'blocked');
    return;
  }
  release.phase = 'confirming';
  const outputsBeforeConfirm = release.providerOutputs;
  let decision: IdleChatSessionReleaseDecision;
  try {
    decision = await release.confirm();
  } catch (error) {
    logMainProcessWarn(
      `[session-manager] Idle session release check failed for ${key}`,
      error,
    );
    decision = 'retain';
  }
  if (idleSessionReleases.get(key) !== release) return;
  const confirmedEntry = releaseSessionEntry(key, release);
  if (decision === 'retain' || !confirmedEntry) {
    cancelIdleSessionRelease(key);
    return;
  }
  if (sessionCanStartTurnOnItsOwn(key, confirmedEntry)) {
    release.settleMs = IDLE_SESSION_RELEASE_ACTIVE_SETTLE_MS;
    armIdleSessionReleaseTimer(key, release, 'blocked');
    return;
  }
  if (decision === 'wait') {
    armIdleSessionReleaseTimer(key, release, 'blocked');
    return;
  }
  if (release.providerOutputs !== outputsBeforeConfirm) {
    release.settleMs = IDLE_SESSION_RELEASE_ACTIVE_SETTLE_MS;
    armIdleSessionReleaseTimer(key, release, 'settling');
    return;
  }
  cancelIdleSessionRelease(key);
  const { projectId, worktreeId, chatId } = release.target;
  const teardown: Promise<void> = destroySession(
    projectId,
    worktreeId,
    chatId,
    { retainDelegations: true, suppressObservabilityInterrupt: true },
  )
    .catch((error: unknown) => {
      logMainProcessWarn(
        `[session-manager] Failed to release idle provider session for ${key}`,
        error,
      );
    })
    .finally(() => {
      if (idleReleaseTeardowns.get(key) === teardown)
        idleReleaseTeardowns.delete(key);
    });
  idleReleaseTeardowns.set(key, teardown);
  await teardown;
}

const idleReleaseTeardowns = new Map<string, Promise<void>>();

async function waitForIdleReleaseTeardown(key: string): Promise<void> {
  for (
    let teardown = idleReleaseTeardowns.get(key);
    teardown !== undefined;
    teardown = idleReleaseTeardowns.get(key)
  ) {
    await teardown;
  }
}

let claudeSessionIdleTimeoutMs =
  DEFAULT_CLAUDE_SESSION_IDLE_TIMEOUT_MINUTES * 60_000;
const claudeSessionIdleTimers = new Map<
  string,
  ReturnType<typeof setTimeout>
>();
const claudeSessionBusySeenAt = new Map<string, number>();

function sessionRunsClaudeCli(
  entry: ActiveSession | undefined,
): entry is ActiveSession {
  return entry?.executionHarness === 'claude';
}

function startClaudeSessionIdleWatch(key: string): void {
  claudeSessionBusySeenAt.delete(key);
  armClaudeSessionIdleTimer(key, claudeSessionIdleTimeoutMs);
}

function clearClaudeSessionIdleTimer(key: string): void {
  clearTimeout(claudeSessionIdleTimers.get(key));
  claudeSessionIdleTimers.delete(key);
  claudeSessionBusySeenAt.delete(key);
}

function clearClaudeSessionIdleState(key: string): void {
  clearClaudeSessionIdleTimer(key);
  claudeDurableCronIds.delete(key);
}

function syncClaudeIdleStateToStampedHarness(key: string): void {
  if (!sessionRunsClaudeCli(sessions.get(key))) {
    clearClaudeSessionIdleState(key);
  } else if (!claudeSessionIdleTimers.has(key)) {
    startClaudeSessionIdleWatch(key);
  }
}

function armClaudeSessionIdleTimer(key: string, delayMs: number): void {
  const previous = claudeSessionIdleTimers.get(key);
  if (previous !== undefined) clearTimeout(previous);
  const claudeIdleTimer = setTimeout(
    () => {
      if (claudeSessionIdleTimers.get(key) !== claudeIdleTimer) return;
      claudeSessionIdleTimers.delete(key);
      checkClaudeSessionIdleTimeoutSafely(key);
    },
    Math.max(0, delayMs),
  );
  claudeIdleTimer.unref?.();
  claudeSessionIdleTimers.set(key, claudeIdleTimer);
}

function claudeSessionBusyRecheckMs(): number {
  return Math.min(60_000, claudeSessionIdleTimeoutMs / 10);
}

const CLAUDE_SESSION_FAILED_IDLE_CHECK_RETRY_MS = 60_000;

function checkClaudeSessionIdleTimeoutSafely(key: string): void {
  try {
    checkClaudeSessionIdleTimeout(key);
  } catch (error) {
    logMainProcessWarn(
      `[session-manager] Idle check failed for Claude session ${key}`,
      error,
    );
    if (!sessionRunsClaudeCli(sessions.get(key))) return;
    claudeSessionBusySeenAt.set(key, Date.now());
    armClaudeSessionIdleTimer(key, CLAUDE_SESSION_FAILED_IDLE_CHECK_RETRY_MS);
  }
}

function checkClaudeSessionIdleTimeout(key: string): void {
  const entry = sessions.get(key);
  if (!sessionRunsClaudeCli(entry)) {
    claudeSessionBusySeenAt.delete(key);
    return;
  }
  const now = Date.now();
  if (claudeSessionIdleReleaseBlocked(key, entry)) {
    claudeSessionBusySeenAt.set(key, now);
    armClaudeSessionIdleTimer(key, claudeSessionBusyRecheckMs());
    return;
  }
  const remainingMs =
    claudeSessionIdleSince(key, entry) + claudeSessionIdleTimeoutMs - now;
  if (remainingMs > 0) {
    armClaudeSessionIdleTimer(key, remainingMs);
    return;
  }
  requestIdleClaudeSessionRelease(key, entry, 'timeout');
  armClaudeSessionIdleTimer(key, claudeSessionIdleTimeoutMs);
}

function claudeSessionIdleSince(key: string, entry: ActiveSession): number {
  return Math.max(entry.lastActivityAt, claudeSessionBusySeenAt.get(key) ?? 0);
}

function claudeSessionIdleReleaseBlocked(
  key: string,
  entry: ActiveSession,
): boolean {
  return (
    idleSessionReleases.has(key) || sessionCanStartTurnOnItsOwn(key, entry)
  );
}

const claudeIdleTimeoutReleaseConfirms = new WeakSet<
  () => Promise<IdleChatSessionReleaseDecision>
>();

function requestIdleClaudeSessionRelease(
  key: string,
  entry: ActiveSession,
  trigger: 'timeout' | 'memory_pressure',
): boolean {
  const pending = idleSessionReleases.get(key);
  if (
    trigger === 'memory_pressure' &&
    pending !== undefined &&
    claudeIdleTimeoutReleaseConfirms.has(pending.confirm) &&
    !sessionCanStartTurnOnItsOwn(key, entry)
  ) {
    claudeIdleTimeoutReleaseConfirms.delete(pending.confirm);
    return true;
  }
  if (claudeSessionIdleReleaseBlocked(key, entry)) return false;
  let target: ReturnType<typeof parseSessionKey>;
  try {
    target = parseSessionKey(key);
  } catch {
    return false;
  }
  const activityAt = entry.lastActivityAt;
  const confirm = (): Promise<IdleChatSessionReleaseDecision> =>
    confirmIdleClaudeSessionRelease(target, activityAt);
  if (trigger === 'timeout') claudeIdleTimeoutReleaseConfirms.add(confirm);
  releaseChatSessionWhenIdle(target, confirm);
  return idleSessionReleases.has(key);
}

function cancelPendingClaudeIdleTimeoutRelease(key: string): void {
  const pending = idleSessionReleases.get(key);
  if (pending && claudeIdleTimeoutReleaseConfirms.has(pending.confirm)) {
    cancelIdleSessionRelease(key);
  }
}

function confirmIdleClaudeSessionRelease(
  target: ReturnType<typeof parseSessionKey>,
  activityAt: number,
): Promise<IdleChatSessionReleaseDecision> {
  const entry = sessions.get(
    sessionKey(target.projectId, target.worktreeId, target.chatId),
  );
  return Promise.resolve(
    entry?.lastActivityAt !== activityAt ||
      entry.session.hasPendingSteeringInput?.() === true ||
      agentSessionHostPort()
        .deferredToolsReloadCoordinator()
        .hasActiveReload(target)
      ? 'retain'
      : 'release',
  );
}

export function updateClaudeSessionIdleTimeoutMinutes(minutes: number): void {
  if (!Number.isFinite(minutes) || minutes <= 0) return;
  const timeoutMs = Math.round(minutes * 60_000);
  if (timeoutMs === claudeSessionIdleTimeoutMs) return;
  claudeSessionIdleTimeoutMs = timeoutMs;
  for (const key of Array.from(sessions.keys())) {
    cancelPendingClaudeIdleTimeoutRelease(key);
    checkClaudeSessionIdleTimeoutSafely(key);
  }
}

export function releaseIdleClaudeSessionsForMemoryPressure(): number {
  const quietSince = Date.now() - IDLE_SESSION_RELEASE_ACTIVE_SETTLE_MS;
  let requested = 0;
  for (const [key, entry] of Array.from(sessions.entries())) {
    if (
      !sessionRunsClaudeCli(entry) ||
      claudeSessionIdleSince(key, entry) > quietSince
    ) {
      continue;
    }
    try {
      if (requestIdleClaudeSessionRelease(key, entry, 'memory_pressure')) {
        requested += 1;
      }
    } catch (error) {
      logMainProcessWarn(
        `[session-manager] Memory pressure release check failed for ${key}`,
        error,
      );
    }
  }
  return requested;
}

export async function invalidateProviderAuthSessions(
  providerType: Extract<AgentProviderType, 'claude' | 'codex'>,
  reason: string,
  options: {
    activeTurnPolicy?: 'interrupt' | 'preserve';
    preservePreparingTurns?: boolean;
  } = {},
): Promise<void> {
  providerSessionAuthGenerations.set(
    providerType,
    getProviderSessionAuthGeneration(providerType) + 1,
  );
  for (const [key, entry] of Array.from(sessions.entries())) {
    if (entry.providerType === providerType) {
      notifySteeringEligibilityChanged(key);
    }
  }
  if (options.activeTurnPolicy !== 'preserve')
    providerAuthGenerations.set(
      providerType,
      getProviderAuthGeneration(providerType) + 1,
    );
  if (options.activeTurnPolicy !== 'preserve' && hasDelegationLifecycle()) {
    try {
      await revokeDelegationLifecycle(providerType);
    } catch (error) {
      logMainProcessWarn(
        `[invalidateProviderAuthSessions:${providerType}:${reason}] Delegation revocation failed; continuing provider session invalidation`,
        error,
      );
    }
  }

  const toDestroy: { key: string; entry: ActiveSession }[] = [];
  for (const [key, entry] of Array.from(sessions.entries())) {
    if (entry.providerType !== providerType) {
      continue;
    }
    const hasActiveWork =
      hasActiveTurnOrNativeBackgroundWork(entry) ||
      (options.preservePreparingTurns === true && preparingTurnCounts.has(key));
    if (options.activeTurnPolicy === 'preserve' && hasActiveWork) {
      markSessionEntryForNextTurnRecreation(key, entry, 'account');
      continue;
    }
    toDestroy.push({ key, entry });
  }

  for (const { key, entry } of toDestroy) {
    await destroySessionEntry(
      key,
      entry,
      `invalidateProviderAuthSessions:${providerType}:${reason}`,
    );
  }
}

function routesThroughModelGateway(
  routingSignature: string,
  organizationId: string,
  gatewayId?: string,
): boolean {
  const prefix = `routed:org:${organizationId.toLowerCase()}:`;
  const signature = routingSignature.toLowerCase();
  if (!signature.startsWith(prefix)) return false;
  if (gatewayId === undefined) return true;
  const rest = signature.slice(prefix.length);
  return (
    rest.startsWith(`gateway=${gatewayId.toLowerCase()}:`) ||
    !rest.startsWith('gateway=')
  );
}

export async function invalidateModelGatewaySessions(
  organizationId: string,
  reason: string,
  options: {
    activeTurnPolicy?: 'interrupt' | 'preserve';
    gatewayId?: string;
  } = {},
): Promise<void> {
  const endChange = beginSessionPolicyChange();
  const retired: { key: string; entry: ActiveSession }[] = [];
  try {
    for (const [key, entry] of Array.from(sessions.entries())) {
      if (
        !routesThroughModelGateway(
          entry.aiCreditsRoutingSignature,
          organizationId,
          options.gatewayId,
        )
      )
        continue;
      markSessionEntryForNextTurnRecreation(key, entry, 'organization');
      retired.push({ key, entry });
    }
  } finally {
    endChange();
  }
  await closeRetiredSessions(
    retired,
    `invalidateModelGatewaySessions:${reason}`,
    options.activeTurnPolicy,
  );
}

async function closeRetiredSessions(
  retired: readonly { key: string; entry: ActiveSession }[],
  logPrefix: string,
  activeTurnPolicy: 'interrupt' | 'preserve' | undefined,
): Promise<void> {
  for (const { key, entry } of retired) {
    if (sessions.get(key) !== entry) continue;
    if (
      activeTurnPolicy === 'preserve' &&
      (hasActiveTurnOrNativeBackgroundWork(entry) ||
        preparingTurnCounts.has(key))
    )
      continue;
    await destroySessionEntry(key, entry, logPrefix);
  }
}

export async function invalidateSessionsForOrganizations(
  organizationIds: readonly string[] | 'all-org-owned',
  reason: string,
  options: {
    activeTurnPolicy?: 'interrupt' | 'preserve';
    personalOrganizationIds?: readonly string[];
  } = {},
): Promise<void> {
  const normalizedOrganizationIds =
    organizationIds === 'all-org-owned'
      ? organizationIds
      : new Set(organizationIds.map((id) => id.toLowerCase()));
  const retired: { key: string; entry: ActiveSession }[] = [];
  const endChange = beginSessionPolicyChange();
  try {
    for (const [key, entry] of Array.from(sessions.entries())) {
      const [projectId, worktreeId, chatId] = key.split('/');
      const host = agentSessionHostPort();
      const owner = host.resolveEnforcementOwner(
        projectId && worktreeId && chatId
          ? await host
              .peekSessionWorkOwner({ projectId, worktreeId, chatId })
              .catch(() => undefined)
          : undefined,
      );
      const personalAffected =
        owner?.kind === 'personal' &&
        (options.personalOrganizationIds?.some(
          (id) =>
            normalizedOrganizationIds === 'all-org-owned' ||
            normalizedOrganizationIds.has(id.toLowerCase()),
        ) ??
          false);
      const affected =
        personalAffected ||
        owner === undefined ||
        (owner.kind === 'organization' &&
          (normalizedOrganizationIds === 'all-org-owned' ||
            normalizedOrganizationIds.has(owner.organizationId.toLowerCase())));
      if (!affected) continue;
      markSessionEntryForNextTurnRecreation(key, entry, 'organization');
      retired.push({ key, entry });
    }
  } finally {
    endChange();
  }
  await closeRetiredSessions(
    retired,
    `invalidateSessionsForOrganizations:${reason}`,
    options.activeTurnPolicy,
  );
}

export type StopBackgroundTaskOutcome = 'stopped' | 'already-finished';

interface E2eStopTaskRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  taskId: string;
}

function isE2eStopTaskRequestList(
  value: unknown,
): value is E2eStopTaskRequest[] {
  return (
    Array.isArray(value) &&
    value.every(
      (request: unknown) =>
        isPlainRecord(request) &&
        typeof request.projectId === 'string' &&
        typeof request.worktreeId === 'string' &&
        typeof request.chatId === 'string' &&
        typeof request.taskId === 'string',
    )
  );
}

function recordE2eStopTaskRequest(request: E2eStopTaskRequest): void {
  const globalKey = '__CANOPY_E2E_STOP_TASK_REQUESTS__';
  const existing: unknown = Reflect.get(globalThis, globalKey);
  if (isE2eStopTaskRequestList(existing)) {
    existing.push(request);
    return;
  }
  Reflect.set(globalThis, globalKey, [request]);
}

export async function getContextUsageForSession(
  projectId: string,
  worktreeId: string,
  chatId: string,
): Promise<ChatContextUsageBreakdown | null> {
  const entry = sessions.get(sessionKey(projectId, worktreeId, chatId));
  if (
    !entry ||
    entry.executionHarness === 'codex' ||
    entry.executionHarness === 'cursor'
  ) {
    return null;
  }
  return agentSessionHostPort().helperExecution.getContextUsageForClaudeSession(
    projectId,
    worktreeId,
    chatId,
  );
}

export async function stopTaskForSession(
  projectId: string,
  worktreeId: string,
  chatId: string,
  taskId: string,
): Promise<StopBackgroundTaskOutcome> {
  const key = sessionKey(projectId, worktreeId, chatId);
  const entry = sessions.get(key);
  if (!entry) {
    if (isE2eBuild()) {
      const e2eOwner = e2eIngestedLiveBackgroundTasks.get(key);
      if (e2eOwner?.liveBackgroundTasks.has(taskId)) {
        recordE2eStopTaskRequest({ projectId, worktreeId, chatId, taskId });
        return 'stopped';
      }
    }
    throw new SessionUnavailableForTaskStopError();
  }

  if (entry.executionHarness === 'codex') {
    throw new Error(
      'Stopping individual tasks is not supported for Codex sessions',
    );
  }

  const outcome =
    await agentSessionHostPort().helperExecution.stopTaskForClaudeSession(
      projectId,
      worktreeId,
      chatId,
      taskId,
    );
  if (outcome === 'already-finished') {
    const wasBackgroundBusy = hasBusyBackgroundWork(entry);
    const liveTaskRemoved = entry.liveBackgroundTasks.delete(taskId);
    entry.activeBackgroundTaskIds.delete(taskId);
    if (liveTaskRemoved) {
      notifyLiveBackgroundTasksListeners(
        sessionKey(projectId, worktreeId, chatId),
      );
    }
    syncChatWake(sessionKey(projectId, worktreeId, chatId));
    if (wasBackgroundBusy !== hasBusyBackgroundWork(entry)) {
      notifyChatSessionActivityListeners('stop');
    }
  }
  return outcome;
}

function tearDownDisplacedSession(key: string, displaced: ActiveSession): void {
  logMainProcessWarn(
    `[session-manager] Registration displaced a live session for ${key}; destroying it`,
  );
  const finishRemoval = detachSessionForTeardown(key, displaced);
  notifySessionEndedBackgroundTasks(key, displaced);
  rejectAllForSession(key);
  let destroyed: Promise<void>;
  try {
    destroyed = displaced.session.destroy();
  } catch (error: unknown) {
    destroyed = Promise.reject(
      error instanceof Error ? error : new Error(String(error)),
    );
  }
  void destroyed
    .catch((error: unknown) => {
      logMainProcessWarn(
        `[session-manager] Failed to destroy displaced session ${key}`,
        error,
      );
    })
    .finally(finishRemoval);
}

export function registerSession(
  key: string,
  session: AgentSession,
  abortController: AbortController,
  providerType: AgentProviderType,
  model?: ChatModel,
  assistantMode: AssistantMode = 'default',
  toolProfileHash = 'default',
  codeGraphToolsAdvertised = false,
  executionHarness?: AgentSessionOptions['executionHarness'],
): void {
  const previous = sessions.get(key);
  if (previous) markSessionTeardownCause(key, 'recycle');
  if (previous && previous.session !== session) {
    tearDownDisplacedSession(key, previous);
  } else if (previous) {
    notifySessionEndedBackgroundTasks(key, previous);
  }
  const now = Date.now();
  sessions.set(key, {
    session,
    abortController,
    providerType,
    executionHarness:
      executionHarness ??
      (model ? getExecutionHarnessForModel(model) : undefined) ??
      (providerType === 'codex' ? 'codex' : 'claude'),
    workOwnerKey: 'unknown',
    authGeneration: getProviderSessionAuthGeneration(providerType),
    ...(model ? { model } : {}),
    selectedModel: model,
    pluginSelectionsSignature: 'null',
    deferredToolsAllowed: true,
    aiCreditsRoutingSignature: 'native',
    policyRevision: sessionPolicyRevision,
    recreateOnNextTurn: false,
    turnActive: false,
    activeUserMessageId: undefined,
    cancelRequestedUserMessageId: undefined,
    createdAt: now,
    lastActivityAt: now,
    turnElapsedBeforeCurrentSegmentMs: 0,
    turnCount: 0,
    pendingMessageCount: 0,
    activeBackgroundTaskIds: new Set<string>(),
    continuationToolUseIds: new Set<string>(),
    nonBusyBackgroundToolUseIds: new Set<string>(),
    liveBackgroundTasks: new Map<string, LiveBackgroundTask>(),
    taskOutputs: new TaskOutputRecords(),
    codexBackgroundTaskIds: new Set<string>(),
    foregroundTaskMetadata: new Map<string, LiveBackgroundTask>(),
    unknownTaskTypesLogged: new Set<string>(),
    claudeNativeSubagentTasks: new Map<string, ClaudeNativeSubagentTask>(),
    claudeSessionCrons: {
      unconfirmedToolUseIds: new Set<string>(),
      confirmedToolUseIds: new Set<string>(),
      scheduledCount: 0,
      listUnreadable: false,
    },
    codexNativeSubagentThreadIds: new Set<string>(),
    codexNativeSubagentTurns: new Map<string, string>(),
    codexLiveNativeSubagentTurns: new Map<string, string>(),
    assistantMode,
    toolProfileHash,
    codeGraphToolsAdvertised,
  });
  syncChatWake(key);
  if (previous || e2eIngestedLiveBackgroundTasks.has(key)) {
    notifyLiveBackgroundTasksListeners(key);
  }
  notifySteeringEligibilityChanged(key);
  const entry = sessions.get(key);
  if (entry) {
    recordSessionDiagnostic(key, entry, {
      kind: 'session_registered',
    });
  }
  if (sessionRunsClaudeCli(entry)) startClaudeSessionIdleWatch(key);
  else clearClaudeSessionIdleState(key);
  notifyChatSessionActivityListeners('register');
}

export function getSessionCodeGraphToolsAdvertised(
  projectId: string,
  worktreeId: string,
  chatId: string,
): boolean | undefined {
  return sessions.get(sessionKey(projectId, worktreeId, chatId))
    ?.codeGraphToolsAdvertised;
}

export function getSessionSystemPromptAppend(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string | undefined {
  return sessions.get(sessionKey(projectId, worktreeId, chatId))
    ?.systemPromptAppend;
}

export function getSessionGlobalInstructionsSnapshot(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string | undefined {
  return sessions.get(sessionKey(projectId, worktreeId, chatId))
    ?.globalInstructionsSnapshot;
}

export function setSessionTurnSettings(
  projectId: string,
  worktreeId: string,
  chatId: string,
  settings: SessionTurnSettings,
): void {
  const key = sessionKey(projectId, worktreeId, chatId);
  const entry = sessions.get(key);
  if (!entry) return;
  entry.turnSettings = cloneSessionTurnSettings(settings);
}

export function getSessionTurnSettings(
  projectId: string,
  worktreeId: string,
  chatId: string,
): SessionTurnSettings | undefined {
  const settings = sessions.get(
    sessionKey(projectId, worktreeId, chatId),
  )?.turnSettings;
  return settings ? cloneSessionTurnSettings(settings) : undefined;
}

function updateSessionTurnSettingsModelByKey(
  key: string,
  model: ChatModel,
): void {
  const entry = sessions.get(key);
  if (!entry?.turnSettings) return;
  entry.turnSettings = cloneSessionTurnSettings({
    ...entry.turnSettings,
    model,
  });
}

export function updateSessionTurnSettingsModel(
  projectId: string,
  worktreeId: string,
  chatId: string,
  model: ChatModel,
): void {
  updateSessionTurnSettingsModelByKey(
    sessionKey(projectId, worktreeId, chatId),
    model,
  );
}

export function updateSessionModel(key: string, model: ChatModel): void {
  if (!sessions.has(key)) return;

  updateSessionTurnSettingsModelByKey(key, model);
  const entry = sessions.get(key);
  if (!entry) return;

  entry.model = model;
  entry.selectedModel = model;
  notifySteeringEligibilityChanged(key);
}

export function getSessionSelectedModel(
  projectId: string,
  worktreeId: string,
  chatId: string,
): ChatModel | undefined {
  const entry = sessions.get(sessionKey(projectId, worktreeId, chatId));
  return entry?.selectedModel ?? entry?.reportedModel;
}

export function markSessionForNextTurnRecreation(
  projectId: string,
  worktreeId: string,
  chatId: string,
  reason: SessionRecreateReason = 'unspecified',
): void {
  const key = sessionKey(projectId, worktreeId, chatId);
  const entry = sessions.get(key);
  if (!entry) {
    return;
  }

  markSessionEntryForNextTurnRecreation(key, entry, reason);
}

function markSessionEntryForNextTurnRecreation(
  key: string,
  entry: ActiveSession,
  reason: SessionRecreateReason,
): void {
  const recreateReasons = new Set(entry.recreateReasons ?? []);
  recreateReasons.add(reason);
  entry.recreateOnNextTurn = true;
  entry.recreateReasons = recreateReasons;
  notifySteeringEligibilityChanged(key);
}

export function markManagedDelegationSessionsForNextTurnRecreation(
  nextMode: AgentSessionOptions['managedDelegationMode'],
): void {
  for (const [key, entry] of Array.from(sessions.entries())) {
    if (
      isRecognizedManagedDelegationSurface(entry.managedDelegationSurface) &&
      !managedDelegationModesShareProviderSession(
        entry.managedDelegationMode,
        nextMode,
      )
    ) {
      markSessionEntryForNextTurnRecreation(key, entry, 'managed_delegation');
    }
  }
}

export type CodexChatScope = 'worktree' | 'standalone' | 'app-advisor' | 'all';

export function markCodexSessionsForNextTurnRecreation(
  scope: CodexChatScope,
): void {
  for (const [key, entry] of Array.from(sessions.entries())) {
    if (entry.executionHarness !== 'codex') {
      continue;
    }

    const { projectId } = parseSessionKey(key);
    const sessionScope = isBotProjectId(projectId)
      ? 'app-advisor'
      : isCoworkWorkspace(projectId)
        ? 'standalone'
        : 'worktree';
    if (scope !== 'all' && scope !== sessionScope) continue;

    markSessionEntryForNextTurnRecreation(key, entry, 'codex_preferences');
  }
}

export function markClaudeSessionsForModAdmissionChange(
  scope: 'skipped' | 'all',
): void {
  for (const [key, entry] of Array.from(sessions.entries())) {
    if (entry.executionHarness !== 'claude') continue;
    if (!shouldReloadForClaudeModChange(key, scope)) continue;
    markSessionEntryForNextTurnRecreation(key, entry, 'claude_mods');
  }
}

export function markBotSessionsForInstructionsChange(projectId: string): void {
  for (const [key, entry] of Array.from(sessions.entries())) {
    if (parseSessionKey(key).projectId !== projectId) continue;
    markSessionEntryForNextTurnRecreation(key, entry, 'bot_instructions');
  }
}

export function shouldRecreateSessionOnNextTurn(
  projectId: string,
  worktreeId: string,
  chatId: string,
): boolean {
  return Boolean(
    sessions.get(sessionKey(projectId, worktreeId, chatId))?.recreateOnNextTurn,
  );
}

export function getSessionRecreateReasons(
  projectId: string,
  worktreeId: string,
  chatId: string,
): readonly SessionRecreateReason[] {
  const entry = sessions.get(sessionKey(projectId, worktreeId, chatId));
  if (!entry?.recreateOnNextTurn) return [];
  const reasons = Array.from(entry.recreateReasons ?? []);
  return reasons.length > 0 ? reasons : ['unspecified'];
}

export function chatHasNativeBackgroundWork(
  projectId: string,
  worktreeId: string,
  chatId: string,
): boolean {
  const entry = sessions.get(sessionKey(projectId, worktreeId, chatId));
  return (
    entry !== undefined &&
    (entry.liveBackgroundTasks.size > 0 || hasBusyBackgroundWork(entry))
  );
}

export function sessionHasActiveTurnOrNativeWork(
  projectId: string,
  worktreeId: string,
  chatId: string,
): boolean {
  const entry = sessions.get(sessionKey(projectId, worktreeId, chatId));
  return entry !== undefined && hasActiveTurnOrNativeBackgroundWork(entry);
}

function warnCodexIdleTimeoutPropagationFailure(
  detail: string,
  error: unknown,
): void {
  const warning = error instanceof Error ? error : String(error);
  process.emitWarning(warning, {
    type: 'CanopyWarning',
    code: 'CANOPY_CODEX_IDLE_TIMEOUT_PROPAGATION_FAILED',
    detail,
  });
}

export function updateCodexSessionIdleTimeoutMinutes(minutes: number): void {
  for (const entry of Array.from(sessions.values())) {
    if (entry.executionHarness !== 'codex') {
      continue;
    }

    try {
      const updatePromise =
        entry.session.setCodexAppServerIdleTimeoutMinutes?.(minutes);
      if (updatePromise) {
        void updatePromise.catch((error: unknown) => {
          warnCodexIdleTimeoutPropagationFailure(
            'Codex idle-timeout propagation rejected asynchronously.',
            error,
          );
        });
      }
    } catch (error: unknown) {
      warnCodexIdleTimeoutPropagationFailure(
        'Codex idle-timeout propagation threw synchronously.',
        error,
      );
    }
  }
}

export function markTurnActive(key: string, userMessageId?: string): void {
  const entry = sessions.get(key);
  if (!entry) {
    return;
  }
  const [projectId, worktreeId] = key.split('/', 2);
  if (projectId && worktreeId) {
    assertWorkspaceTargetRuntimeStartAllowed(projectId, worktreeId);
  }

  const now = Date.now();
  const wasTurnActive = entry.turnActive;
  if (!entry.turnActive) {
    entry.turnElapsedBeforeCurrentSegmentMs = 0;
    entry.turnStartedAt = now;
    entry.turnCount += 1;
  }
  entry.turnActive = true;
  entry.activeUserMessageId = userMessageId;
  if (userMessageId !== undefined) applyPendingTurnCancel(key, userMessageId);
  entry.codexContinuationRevivalTurn = undefined;
  entry.lastActivityAt = now;
  entry.pendingMessageCount = Math.max(0, entry.pendingMessageCount - 1);
  releaseHandedOffTurnPreparations(key, 'next');
  if (!wasTurnActive) {
    recordSessionDiagnostic(key, entry, {
      kind: 'turn_active',
    });
    notifyChatSessionActivityListeners('turn-start');
  }
  syncChatWake(key);
}

function markTurnIdleState(
  key: string,
  continuationRevivalAllowed: boolean,
): void {
  const entry = sessions.get(key);
  if (!entry) {
    return;
  }

  const wasTurnActive = entry.turnActive;
  const hadPendingMessages = entry.pendingMessageCount > 0;
  entry.turnActive = false;
  if (!continuationRevivalAllowed) {
    entry.activeUserMessageId = undefined;
    entry.cancelRequestedUserMessageId = undefined;
  }
  entry.codexContinuationRevivalTurn =
    continuationRevivalAllowed &&
    entry.executionHarness === 'codex' &&
    entry.codexRootThreadId &&
    entry.codexRootTurnId
      ? {
          threadId: entry.codexRootThreadId,
          turnId: entry.codexRootTurnId,
        }
      : undefined;
  const now = Date.now();
  if (wasTurnActive && entry.turnStartedAt !== undefined) {
    entry.turnElapsedBeforeCurrentSegmentMs += Math.max(
      0,
      now - entry.turnStartedAt,
    );
  }
  entry.lastActivityAt = now;
  entry.turnStartedAt = undefined;
  entry.pendingMessageCount = 0;
  if (wasTurnActive) {
    recordSessionDiagnostic(key, entry, {
      kind: 'turn_idle',
    });
  }
  if (wasTurnActive || hadPendingMessages) {
    notifyChatSessionActivityListeners('turn-idle');
  }
  syncChatWake(key);
}

function markProviderOwnedRunActive(
  key: string,
  entry: ActiveSession,
): boolean {
  if (entry.turnActive) return false;
  const now = Date.now();
  entry.turnActive = true;
  entry.codexContinuationRevivalTurn = undefined;
  entry.turnStartedAt = now;
  entry.turnCount += 1;
  entry.lastActivityAt = now;
  recordSessionDiagnostic(key, entry, { kind: 'turn_active' });
  syncChatWake(key);
  return true;
}

function markProviderOwnedRunIdle(key: string, entry: ActiveSession): boolean {
  const wasTurnActive = entry.turnActive;
  if (!wasTurnActive) return false;
  const now = Date.now();
  entry.turnActive = false;
  entry.codexContinuationRevivalTurn = undefined;
  if (entry.turnStartedAt !== undefined) {
    entry.turnElapsedBeforeCurrentSegmentMs += Math.max(
      0,
      now - entry.turnStartedAt,
    );
  }
  entry.lastActivityAt = now;
  entry.turnStartedAt = undefined;
  recordSessionDiagnostic(key, entry, { kind: 'turn_idle' });
  syncChatWake(key);
  return true;
}

function isProviderOwnedStartEvent(
  data: unknown,
  descriptor: ProviderRunDescriptor,
): boolean {
  if (!isPlainRecord(data) || data.type !== 'codex') return false;
  const event = isPlainRecord(data.event) ? data.event : undefined;
  return (
    event?.type === 'turn.started' &&
    readRecordString(event, 'thread_id') === descriptor.threadId &&
    readRecordString(event, 'turn_id') === descriptor.turnId
  );
}

function isProviderOwnedTerminalEvent(
  data: unknown,
  descriptor: ProviderRunDescriptor,
): boolean {
  if (!isPlainRecord(data) || data.type !== 'codex') return false;
  const event = isPlainRecord(data.event) ? data.event : undefined;
  return (
    (event?.type === 'turn.completed' ||
      event?.type === 'turn.failed' ||
      event?.type === 'error') &&
    readRecordString(event, 'thread_id') === descriptor.threadId &&
    readRecordString(event, 'turn_id') === descriptor.turnId
  );
}

function providerTurnUserMessageId(
  key: string,
  entry: ActiveSession,
): string | undefined {
  const ownership = getChatTurnOwnership();
  const [projectId, worktreeId, ...chatIdParts] = key.split('/');
  const canonical =
    ownership.isBound() && projectId && worktreeId
      ? ownership.getSnapshot({
          projectId,
          worktreeId,
          chatId: chatIdParts.join('/'),
        }).receipt?.state
      : undefined;
  if (canonical?.current?.userMessageId !== undefined)
    return canonical.current.userMessageId;
  return canonical?.lastEnded?.userMessageId === entry.activeUserMessageId
    ? undefined
    : entry.activeUserMessageId;
}

export function cancelActiveChatTurn(
  key: string,
  userMessageId: string,
): boolean {
  const entry = sessions.get(key);
  if (!entry || providerTurnUserMessageId(key, entry) !== userMessageId) {
    return false;
  }
  pendingTurnCancels.get(key)?.delete(userMessageId);
  if (entry.cancelRequestedUserMessageId === userMessageId) {
    return true;
  }

  entry.cancelRequestedUserMessageId = userMessageId;
  const [projectId = '', worktreeId = '', ...chatIdParts] = key.split('/');
  stopRunningSecretCommands({
    projectId,
    worktreeId,
    chatId: chatIdParts.join('/'),
  });
  if (entry.providerType === 'claude' || entry.providerType === 'ollama') {
    entry.recreateOnNextTurn = true;
  }
  try {
    const cancellation = entry.session.cancel();
    void cancellation.catch(() => {
      if (
        sessions.get(key) === entry &&
        entry.cancelRequestedUserMessageId === userMessageId
      ) {
        entry.cancelRequestedUserMessageId = undefined;
      }
    });
  } catch (error: unknown) {
    entry.cancelRequestedUserMessageId = undefined;
    throw error;
  }
  return true;
}

export function getProviderTurnUserMessageId(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string | undefined {
  const key = sessionKey(projectId, worktreeId, chatId);
  const entry = sessions.get(key);
  return entry ? providerTurnUserMessageId(key, entry) : undefined;
}

export function cancelCurrentChatTurn(
  projectId: string,
  worktreeId: string,
  chatId: string,
): boolean {
  const key = sessionKey(projectId, worktreeId, chatId);
  const entry = sessions.get(key);
  const userMessageId = entry
    ? providerTurnUserMessageId(key, entry)
    : undefined;
  return userMessageId !== undefined
    ? cancelActiveChatTurn(key, userMessageId)
    : false;
}

const pendingTurnCancels = new Map<string, Set<string>>();

export function requestChatTurnCancel(
  key: string,
  userMessageId: string,
): void {
  if (cancelActiveChatTurn(key, userMessageId)) return;
  const pending = pendingTurnCancels.get(key) ?? new Set<string>();
  pending.add(userMessageId);
  pendingTurnCancels.set(key, pending);
}

function applyPendingTurnCancel(key: string, userMessageId: string): void {
  if (!pendingTurnCancels.get(key)?.has(userMessageId)) return;
  void Promise.resolve()
    .then(() => cancelActiveChatTurn(key, userMessageId))
    .catch(() => undefined);
}

export function markTurnIdle(key: string): void {
  markTurnIdleState(key, false);
}

export function markTurnAwaitingUser(key: string): void {
  markTurnIdleState(key, true);
}

export function markChatSessionIdle(
  projectId: string,
  worktreeId: string,
  chatId: string,
): void {
  markTurnIdle(sessionKey(projectId, worktreeId, chatId));
}

export function noteSessionMessageQueued(
  key: string,
  pendingMessageCount: number,
): void {
  const entry = sessions.get(key);
  if (!entry) {
    return;
  }

  const previousPendingMessageCount = entry.pendingMessageCount;
  if (pendingMessageCount > previousPendingMessageCount) {
    const [projectId, worktreeId] = key.split('/', 2);
    if (projectId && worktreeId) {
      assertWorkspaceTargetRuntimeStartAllowed(projectId, worktreeId);
    }
  }
  entry.pendingMessageCount = pendingMessageCount;
  entry.lastActivityAt = Date.now();
  if (pendingMessageCount > previousPendingMessageCount) {
    recordSessionDiagnostic(key, entry, {
      kind: 'message_queued',
    });
    notifyChatSessionActivityListeners('message-queued');
  }
  syncChatWake(key);
}

export function recordSessionEvent(key: string, data: unknown): void {
  const entry = sessions.get(key);
  if (!entry) {
    return;
  }

  const [projectId, worktreeId, ...chatIdParts] = key.split('/');
  const chatId = chatIdParts.join('/');
  const classification = classifyProviderRunEvent(data, {
    projectId: projectId ?? '',
    worktreeId: worktreeId ?? '',
    chatId,
  });
  if (
    classification.kind === 'reject' ||
    classification.kind === 'transcript_only'
  ) {
    return;
  }
  const descriptor =
    classification.kind === 'ordinary' ? classification.run : undefined;
  const providerOwnedTerminal =
    descriptor?.origin === 'provider_owned' &&
    isProviderOwnedTerminalEvent(data, descriptor);
  if (
    providerOwnedTerminal &&
    (entry.codexRootThreadId !== descriptor.threadId ||
      entry.codexRootTurnId !== descriptor.turnId)
  ) {
    return;
  }

  entry.lastActivityAt = Date.now();
  entry.lastEventType = describeChatEventData(data, {
    includePhaseEvents: true,
  });
  if (
    entry.providerType === 'claude' &&
    entry.model === undefined &&
    entry.reportedModel === undefined
  ) {
    const event = isPlainRecord(data) ? data : undefined;
    const message =
      event && isPlainRecord(event.message) ? event.message : undefined;
    const reportedModel = message
      ? resolveKnownModel(readRecordString(message, 'model') ?? '')
      : undefined;
    if (reportedModel) {
      entry.reportedModel = reportedModel;
    }
  }
  updateCodexRootTurnIdentity(entry, data);
  const wasBackgroundBusy = hasBusyBackgroundWork(entry);
  updateNativeSubagentCorrelation(entry, data);
  updateClaudeSessionCronToolUses(entry, data);
  const backgroundTaskActivityChanged = updateBackgroundTaskState(entry, data);
  const liveBackgroundTasksChanged = updateLiveBackgroundTaskState(entry, data);
  if (noteWorkflowRunIds(entry, data) || liveBackgroundTasksChanged)
    notifyLiveBackgroundTasksListeners(key);
  entry.taskOutputs.note(
    data,
    (toolUseId) =>
      Array.from(entry.liveBackgroundTasks).find(
        ([, task]) => task.toolUseId === toolUseId,
      )?.[0],
    (taskId) => entry.liveBackgroundTasks.has(taskId),
  );
  const providerBackgroundBusyChanged =
    wasBackgroundBusy !== hasBusyBackgroundWork(entry);
  const providerOwnedStart =
    descriptor?.origin === 'provider_owned' &&
    isProviderOwnedStartEvent(data, descriptor);
  const turnRevived = providerOwnedStart
    ? markProviderOwnedRunActive(key, entry)
    : providerOwnedTerminal
      ? markProviderOwnedRunIdle(key, entry)
      : reviveTurnForAgentContinuation(key, entry, data);
  if (
    turnRevived ||
    backgroundTaskActivityChanged ||
    providerBackgroundBusyChanged
  ) {
    notifyChatSessionActivityListeners('provider-transition');
  }
  syncChatWake(key);
  evaluateIdleSessionRelease(key, {
    providerActivity: !(isPlainRecord(data) && data.type === 'phase'),
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readRecordString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

function isTerminalTaskStatus(status: string | undefined): boolean {
  return (
    status === undefined ||
    status === 'completed' ||
    status === 'failed' ||
    status === 'stopped' ||
    status === 'killed' ||
    status === 'cancelled' ||
    status === 'canceled'
  );
}

function reviveTurnForAgentContinuation(
  key: string,
  entry: ActiveSession,
  data: unknown,
): boolean {
  if (entry.turnActive || !isAgentContinuationEvent(data)) {
    return false;
  }
  if (isPlainRecord(data) && typeof data.parent_tool_use_id === 'string') {
    return false;
  }
  if (entry.executionHarness === 'codex' && !canReviveCodexTurn(entry, data)) {
    return false;
  }

  entry.turnActive = true;
  entry.codexContinuationRevivalTurn = undefined;
  entry.turnStartedAt = Date.now();
  entry.lastActivityAt = entry.turnStartedAt;
  recordSessionDiagnostic(key, entry, {
    kind: 'turn_active',
  });
  return true;
}

function readCodexEventIdentity(data: unknown): CodexTurnIdentity | undefined {
  if (!isPlainRecord(data) || data.type !== 'codex') {
    return undefined;
  }
  const event = isPlainRecord(data.event) ? data.event : undefined;
  if (!event) {
    return undefined;
  }
  const threadId = readRecordString(event, 'thread_id');
  const turnId = readRecordString(event, 'turn_id');
  return threadId && turnId ? { threadId, turnId } : undefined;
}

function updateCodexRootTurnIdentity(
  entry: ActiveSession,
  data: unknown,
): void {
  if (entry.executionHarness !== 'codex' || !isPlainRecord(data)) {
    return;
  }

  if (
    data.type === 'system' &&
    data.subtype === 'init' &&
    typeof data.session_id === 'string'
  ) {
    if (entry.codexRootThreadId !== data.session_id) {
      entry.codexNativeSubagentThreadIds.clear();
      entry.codexNativeSubagentTurns.clear();
    }
    entry.codexLiveNativeSubagentTurns.clear();
    entry.codexRootThreadId = data.session_id;
    entry.codexRootTurnId = undefined;
    entry.codexContinuationRevivalTurn = undefined;
    return;
  }

  if (!isPlainRecord(data.event) || data.event.type !== 'turn.started') {
    return;
  }
  const identity = readCodexEventIdentity(data);
  if (identity && identity.threadId === entry.codexRootThreadId) {
    if (
      entry.codexRootTurnId !== undefined &&
      entry.codexRootTurnId !== identity.turnId
    ) {
      entry.codexNativeSubagentThreadIds.clear();
      entry.codexNativeSubagentTurns.clear();
    }
    entry.codexRootTurnId = identity.turnId;
  }
}

function updateNativeSubagentCorrelation(
  entry: ActiveSession,
  data: unknown,
): void {
  if (entry.executionHarness === 'claude') {
    updateClaudeNativeSubagentTasks(entry, data);
    return;
  }
  if (entry.executionHarness === 'codex') {
    updateCodexNativeSubagentTurns(entry, data);
    updateCodexLiveNativeSubagentTurns(entry, data);
  }
}

const MAX_CLAUDE_NATIVE_SUBAGENT_TASKS = 256;

function updateClaudeNativeSubagentTasks(
  entry: ActiveSession,
  data: unknown,
): void {
  if (!isPlainRecord(data) || data.type !== 'system') return;
  const subtype = readRecordString(data, 'subtype');
  const taskId = readRecordString(data, 'task_id');
  if (!subtype || !taskId) return;

  if (subtype === 'task_started') {
    const toolUseId = readRecordString(data, 'tool_use_id');
    const taskType = readRecordString(data, 'task_type');
    const subagentType = readRecordString(data, 'subagent_type');
    if (
      !toolUseId ||
      (taskType !== 'local_agent' && subagentType === undefined)
    ) {
      return;
    }
    entry.claudeNativeSubagentTasks.delete(toolUseId);
    entry.claudeNativeSubagentTasks.set(toolUseId, {
      taskId,
      backgrounded: data.is_backgrounded === true,
    });
    while (
      entry.claudeNativeSubagentTasks.size > MAX_CLAUDE_NATIVE_SUBAGENT_TASKS
    ) {
      const oldestToolUseId = entry.claudeNativeSubagentTasks
        .keys()
        .next().value;
      if (typeof oldestToolUseId !== 'string') break;
      entry.claudeNativeSubagentTasks.delete(oldestToolUseId);
    }
    return;
  }

  if (subtype === 'task_notification') {
    if (isTerminalTaskStatus(readRecordString(data, 'status'))) {
      deleteClaudeNativeSubagentTaskByTaskId(entry, taskId);
    }
    return;
  }

  if (subtype !== 'task_updated' || !isPlainRecord(data.patch)) return;
  if (isTerminalTaskUpdatePatchStatus(readRecordString(data.patch, 'status'))) {
    deleteClaudeNativeSubagentTaskByTaskId(entry, taskId);
    return;
  }
  if (data.patch.is_backgrounded !== true) return;
  for (const task of Array.from(entry.claudeNativeSubagentTasks.values())) {
    if (task.taskId === taskId) task.backgrounded = true;
  }
}

function deleteClaudeNativeSubagentTaskByTaskId(
  entry: ActiveSession,
  taskId: string,
): void {
  for (const [toolUseId, task] of Array.from(entry.claudeNativeSubagentTasks)) {
    if (task.taskId === taskId) {
      entry.claudeNativeSubagentTasks.delete(toolUseId);
    }
  }
}

const MAX_CODEX_NATIVE_SUBAGENT_THREADS = 256;

function updateCodexNativeSubagentTurns(
  entry: ActiveSession,
  data: unknown,
): void {
  if (
    !isPlainRecord(data) ||
    data.type !== 'codex' ||
    !isPlainRecord(data.event)
  ) {
    return;
  }
  const event = data.event;
  const eventType = readRecordString(event, 'type');
  const threadId = readRecordString(event, 'thread_id');
  if (!eventType || !threadId) return;

  if (
    eventType === 'item.started' ||
    eventType === 'item.updated' ||
    eventType === 'item.completed'
  ) {
    if (
      threadId !== entry.codexRootThreadId ||
      readRecordString(event, 'turn_id') !== entry.codexRootTurnId ||
      !isPlainRecord(event.item)
    ) {
      return;
    }
    const item = event.item;
    const itemType = readRecordString(item, 'type');
    if (
      itemType === 'collab_agent_tool_call' ||
      itemType === 'collabAgentToolCall'
    ) {
      const receiverIds = readRecordStringArray(
        item.receiver_thread_ids ?? item.receiverThreadIds,
      );
      for (const receiverId of receiverIds) {
        if (eventType === 'item.completed') {
          retireCodexNativeSubagentThread(entry, receiverId);
        } else {
          rememberCodexNativeSubagentThread(entry, receiverId);
        }
      }
    } else if (
      itemType === 'sub_agent_activity' ||
      itemType === 'subAgentActivity'
    ) {
      const childId =
        readRecordString(item, 'agent_thread_id') ??
        readRecordString(item, 'agentThreadId');
      if (childId) {
        if (eventType === 'item.completed') {
          retireCodexNativeSubagentThread(entry, childId);
        } else {
          rememberCodexNativeSubagentThread(entry, childId);
        }
      }
    }
    return;
  }

  if (eventType === 'turn.started') {
    const turnId = readRecordString(event, 'turn_id');
    if (
      turnId &&
      threadId !== entry.codexRootThreadId &&
      entry.codexNativeSubagentThreadIds.has(threadId)
    ) {
      entry.codexNativeSubagentTurns.set(threadId, turnId);
    }
    return;
  }

  if (
    eventType === 'turn.completed' ||
    eventType === 'turn.failed' ||
    eventType === 'error'
  ) {
    const activeTurnId = entry.codexNativeSubagentTurns.get(threadId);
    const reportedTurnId = readRecordString(event, 'turn_id');
    if (
      entry.codexNativeSubagentThreadIds.has(threadId) &&
      (activeTurnId === undefined ||
        reportedTurnId === undefined ||
        reportedTurnId === activeTurnId)
    ) {
      retireCodexNativeSubagentThread(entry, threadId);
    }
    if (
      threadId === entry.codexRootThreadId &&
      (!reportedTurnId || reportedTurnId === entry.codexRootTurnId)
    ) {
      entry.codexNativeSubagentThreadIds.clear();
      entry.codexNativeSubagentTurns.clear();
    }
  }
}

function updateCodexLiveNativeSubagentTurns(
  entry: ActiveSession,
  data: unknown,
): void {
  const rootThreadId = entry.codexRootThreadId;
  if (
    rootThreadId === undefined ||
    !isPlainRecord(data) ||
    data.type !== 'codex' ||
    !isPlainRecord(data.event)
  ) {
    return;
  }
  const event = data.event;
  const eventType = readRecordString(event, 'type');
  const threadId = readRecordString(event, 'thread_id');
  if (!eventType || !threadId || threadId === rootThreadId) return;
  const turnId = readRecordString(event, 'turn_id');

  if (eventType === 'turn.started') {
    entry.codexLiveNativeSubagentTurns.delete(threadId);
    entry.codexLiveNativeSubagentTurns.set(threadId, turnId ?? '');
    while (
      entry.codexLiveNativeSubagentTurns.size >
      MAX_CODEX_NATIVE_SUBAGENT_THREADS
    ) {
      const oldestThreadId = entry.codexLiveNativeSubagentTurns
        .keys()
        .next().value;
      if (typeof oldestThreadId !== 'string') break;
      entry.codexLiveNativeSubagentTurns.delete(oldestThreadId);
    }
    return;
  }

  if (
    eventType !== 'turn.completed' &&
    eventType !== 'turn.failed' &&
    eventType !== 'error'
  ) {
    return;
  }
  const liveTurnId = entry.codexLiveNativeSubagentTurns.get(threadId);
  if (turnId === undefined || liveTurnId === '' || turnId === liveTurnId) {
    entry.codexLiveNativeSubagentTurns.delete(threadId);
  }
}

function readRecordStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (candidate): candidate is string =>
      typeof candidate === 'string' && candidate.length > 0,
  );
}

function rememberCodexNativeSubagentThread(
  entry: ActiveSession,
  threadId: string,
): void {
  if (!threadId || threadId === entry.codexRootThreadId) return;
  entry.codexNativeSubagentThreadIds.delete(threadId);
  entry.codexNativeSubagentThreadIds.add(threadId);
  while (
    entry.codexNativeSubagentThreadIds.size > MAX_CODEX_NATIVE_SUBAGENT_THREADS
  ) {
    const oldestThreadId = entry.codexNativeSubagentThreadIds
      .values()
      .next().value;
    if (typeof oldestThreadId !== 'string') break;
    entry.codexNativeSubagentThreadIds.delete(oldestThreadId);
    entry.codexNativeSubagentTurns.delete(oldestThreadId);
  }
}

function retireCodexNativeSubagentThread(
  entry: ActiveSession,
  threadId: string,
): void {
  entry.codexNativeSubagentThreadIds.delete(threadId);
  entry.codexNativeSubagentTurns.delete(threadId);
}

export type CodexNativeSubagentInterruptState =
  | 'not_found'
  | 'not_running'
  | 'running';

export function getCodexNativeSubagentInterruptState(
  projectId: string,
  worktreeId: string,
  chatId: string,
  subagentThreadId: string,
): CodexNativeSubagentInterruptState {
  const entry = sessions.get(sessionKey(projectId, worktreeId, chatId));
  if (
    !entry ||
    entry.executionHarness !== 'codex' ||
    subagentThreadId === entry.codexRootThreadId ||
    !entry.codexNativeSubagentThreadIds.has(subagentThreadId)
  ) {
    return 'not_found';
  }
  return entry.codexNativeSubagentTurns.has(subagentThreadId)
    ? 'running'
    : 'not_running';
}

export function getClaudeNativeSubagentTaskForSession(
  projectId: string,
  worktreeId: string,
  chatId: string,
  toolUseId: string,
): ClaudeNativeSubagentTask | undefined {
  const entry = sessions.get(sessionKey(projectId, worktreeId, chatId));
  if (!entry || entry.executionHarness !== 'claude') return undefined;
  const task = entry.claudeNativeSubagentTasks.get(toolUseId);
  return task ? { ...task } : undefined;
}

function canReviveCodexTurn(entry: ActiveSession, data: unknown): boolean {
  const identity = readCodexEventIdentity(data);
  if (!identity || identity.threadId !== entry.codexRootThreadId) {
    return false;
  }

  const event = isPlainRecord(data) ? data.event : undefined;
  if (isPlainRecord(event) && event.type === 'turn.started') {
    return identity.turnId === entry.codexRootTurnId;
  }

  return (
    identity.threadId === entry.codexContinuationRevivalTurn?.threadId &&
    identity.turnId === entry.codexContinuationRevivalTurn.turnId
  );
}

function isTerminalTaskUpdatePatchStatus(status: string | undefined): boolean {
  return status !== undefined && isTerminalTaskStatus(status);
}

function updateLiveBackgroundTaskState(
  entry: LiveBackgroundTaskStateOwner,
  data: unknown,
): boolean {
  if (!isPlainRecord(data) || data.type !== 'system') {
    return false;
  }

  const subtype = readRecordString(data, 'subtype');

  if (data.ambient === true) {
    return false;
  }

  const previousTasks = new Map(entry.liveBackgroundTasks);
  const changed = (): boolean =>
    !liveBackgroundTaskMapsEqual(previousTasks, entry.liveBackgroundTasks);

  if (subtype === 'background_tasks_changed') {
    if (!Array.isArray(data.tasks)) {
      return false;
    }
    const replacement = new Map<string, LiveBackgroundTask>();
    for (const task of data.tasks) {
      if (!isPlainRecord(task) || task.ambient === true) continue;
      const taskId = readRecordString(task, 'task_id');
      if (!taskId) continue;
      const previous = entry.liveBackgroundTasks.get(taskId);
      const metadata = readLiveBackgroundTaskMetadata(task);
      if (metadata.taskType !== undefined) {
        warnForUnknownBackgroundTaskType(entry, metadata.taskType);
      }
      replacement.set(
        taskId,
        mergeLiveBackgroundTaskMetadata(previous, metadata),
      );
    }
    entry.liveBackgroundTasks = replacement;
    return changed();
  }

  const taskId = readRecordString(data, 'task_id');
  if (!taskId) {
    return false;
  }

  if (subtype === 'task_started') {
    const metadata = readLiveBackgroundTaskMetadata(data);
    const taskType = metadata.taskType;
    if (taskType !== undefined) {
      warnForUnknownBackgroundTaskType(entry, taskType);
    }

    const isBackgrounded = data.is_backgrounded;
    const hasBackgroundCorrelation =
      isBackgrounded === undefined &&
      entry.activeBackgroundTaskIds?.has(taskId) === true;
    const isKnownAlwaysBackground =
      taskType === 'local_workflow' ||
      taskType === 'remote_agent' ||
      taskType === 'in_process_teammate';
    const isBackgroundEligibleType =
      taskType === 'local_agent' ||
      taskType === 'local_bash' ||
      taskType === 'mcp_task';
    const isUnknownTaskType =
      taskType !== undefined &&
      !isKnownAlwaysBackground &&
      !isBackgroundEligibleType;
    const shouldInclude =
      isKnownAlwaysBackground ||
      isUnknownTaskType ||
      ((isBackgroundEligibleType || taskType === undefined) &&
        (isBackgrounded === true || hasBackgroundCorrelation));

    if (!shouldInclude) {
      rememberForegroundTaskMetadata(entry, taskId, metadata);
      return changed();
    }

    entry.foregroundTaskMetadata.delete(taskId);
    rememberLiveBackgroundTask(entry, taskId, metadata);
    return changed();
  }

  if (subtype === 'task_updated') {
    const patch = isPlainRecord(data.patch) ? data.patch : undefined;
    if (!patch) return false;
    if (isTerminalTaskUpdatePatchStatus(readRecordString(patch, 'status'))) {
      entry.liveBackgroundTasks.delete(taskId);
      entry.foregroundTaskMetadata.delete(taskId);
      return changed();
    }

    const patchMetadata = readLiveBackgroundTaskMetadata(patch);
    const current = entry.liveBackgroundTasks.get(taskId);
    if (current) {
      const foreground = entry.foregroundTaskMetadata.get(taskId);
      entry.foregroundTaskMetadata.delete(taskId);
      rememberLiveBackgroundTask(entry, taskId, {
        ...foreground,
        ...patchMetadata,
      });
      return changed();
    }

    if (patch.is_backgrounded === true) {
      const foreground = entry.foregroundTaskMetadata.get(taskId);
      entry.foregroundTaskMetadata.delete(taskId);
      rememberLiveBackgroundTask(entry, taskId, {
        ...foreground,
        ...readLiveBackgroundTaskMetadata(data),
        ...patchMetadata,
      });
      return changed();
    }

    if (entry.foregroundTaskMetadata.has(taskId)) {
      rememberForegroundTaskMetadata(entry, taskId, patchMetadata);
    }
    return changed();
  }

  if (subtype === 'task_progress') {
    if (!entry.liveBackgroundTasks.has(taskId)) return false;
    rememberLiveBackgroundTask(
      entry,
      taskId,
      readLiveBackgroundTaskProgress(data),
    );
    return changed();
  }

  if (
    subtype === 'task_notification' &&
    isTerminalTaskStatus(readRecordString(data, 'status'))
  ) {
    entry.liveBackgroundTasks.delete(taskId);
    entry.foregroundTaskMetadata.delete(taskId);
    return changed();
  }

  return false;
}

const MAX_FOREGROUND_TASK_METADATA = 256;
const MAX_LIVE_BACKGROUND_TASK_STRING_LENGTH = 500;
const KNOWN_BACKGROUND_TASK_TYPES = new Set([
  'local_workflow',
  'remote_agent',
  'in_process_teammate',
  'local_agent',
  'local_bash',
  'mcp_task',
]);

function readBoundedRecordString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = readRecordString(record, key);
  return value === undefined
    ? undefined
    : value.slice(0, MAX_LIVE_BACKGROUND_TASK_STRING_LENGTH);
}

function readRecordNumber(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function readLiveBackgroundTaskMetadata(
  record: Record<string, unknown>,
): LiveBackgroundTask {
  const metadata: LiveBackgroundTask = {};
  const toolUseId = readBoundedRecordString(record, 'tool_use_id');
  const description = readBoundedRecordString(record, 'description');
  const taskType = readBoundedRecordString(record, 'task_type');
  const workflowName = readBoundedRecordString(record, 'workflow_name');
  const spawnDepth = readRecordNumber(record, 'spawn_depth');
  const isBackgrounded = record.is_backgrounded;
  const status = readRecordString(record, 'status');
  if (toolUseId !== undefined) metadata.toolUseId = toolUseId;
  if (description !== undefined) metadata.description = description;
  if (taskType !== undefined) metadata.taskType = taskType;
  if (workflowName !== undefined) metadata.workflowName = workflowName;
  if (spawnDepth !== undefined) metadata.spawnDepth = spawnDepth;
  if (typeof isBackgrounded === 'boolean') {
    metadata.isBackgrounded = isBackgrounded;
  }
  if (status === 'pending' || status === 'running' || status === 'paused') {
    metadata.status = status;
  }
  const summary = readBoundedRecordString(record, 'summary');
  if (summary !== undefined) metadata.summary = summary;
  const usage = readBackgroundTaskUsage(record.usage);
  if (usage) metadata.usage = usage;
  return metadata;
}

function readLiveBackgroundTaskProgress(
  record: Record<string, unknown>,
): LiveBackgroundTask {
  const progress: LiveBackgroundTask = {};
  const phase = readBoundedRecordString(record, 'description');
  const summary = readBoundedRecordString(record, 'summary');
  if (phase !== undefined) progress.phase = phase;
  if (summary !== undefined) progress.summary = summary;
  const usage = readBackgroundTaskUsage(record.usage);
  if (usage) progress.usage = usage;
  return progress;
}

function readBackgroundTaskUsage(
  value: unknown,
): LiveBackgroundTaskUsage | undefined {
  if (!isPlainRecord(value)) return undefined;
  const totalTokens = readRecordNumber(value, 'total_tokens');
  const toolUses = readRecordNumber(value, 'tool_uses');
  const durationMs = readRecordNumber(value, 'duration_ms');
  if (
    totalTokens === undefined &&
    toolUses === undefined &&
    durationMs === undefined
  ) {
    return undefined;
  }
  return {
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(toolUses !== undefined ? { toolUses } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

function mergeLiveBackgroundTaskMetadata(
  ...sources: (LiveBackgroundTask | undefined)[]
): LiveBackgroundTask {
  const merged: LiveBackgroundTask = {};
  for (const source of sources) {
    if (!source) continue;
    const usage = source.usage;
    const flatMetadata = { ...source };
    delete flatMetadata.usage;
    Object.assign(merged, flatMetadata);
    if (usage) merged.usage = { ...merged.usage, ...usage };
  }
  return merged;
}

function liveBackgroundTaskMapsEqual(
  first: Map<string, LiveBackgroundTask>,
  second: Map<string, LiveBackgroundTask>,
): boolean {
  if (first.size !== second.size) return false;
  const firstTasks = Array.from(first.entries());
  const secondTasks = Array.from(second.entries());
  for (let index = 0; index < firstTasks.length; index += 1) {
    const [firstId, firstTask] = firstTasks[index];
    const [secondId, secondTask] = secondTasks[index];
    if (firstId !== secondId) return false;
    const fields: (keyof LiveBackgroundTask)[] = [
      'toolUseId',
      'description',
      'taskType',
      'workflowName',
      'spawnDepth',
      'isBackgrounded',
      'status',
      'phase',
      'summary',
      'runId',
    ];
    if (fields.some((field) => firstTask[field] !== secondTask[field])) {
      return false;
    }
    const firstUsage = firstTask.usage;
    const secondUsage = secondTask.usage;
    if (
      firstUsage?.totalTokens !== secondUsage?.totalTokens ||
      firstUsage?.toolUses !== secondUsage?.toolUses ||
      firstUsage?.durationMs !== secondUsage?.durationMs
    ) {
      return false;
    }
  }
  return true;
}

function warnForUnknownBackgroundTaskType(
  entry: LiveBackgroundTaskStateOwner,
  taskType: string,
): void {
  if (
    KNOWN_BACKGROUND_TASK_TYPES.has(taskType) ||
    entry.unknownTaskTypesLogged.has(taskType)
  ) {
    return;
  }
  entry.unknownTaskTypesLogged.add(taskType);
  logMainProcessWarn(
    '[session-manager] Unknown background task type; treating it as background work',
  );
}

function rememberForegroundTaskMetadata(
  entry: LiveBackgroundTaskStateOwner,
  taskId: string,
  task: LiveBackgroundTask,
): void {
  const previous = entry.foregroundTaskMetadata.get(taskId);
  entry.foregroundTaskMetadata.delete(taskId);
  entry.foregroundTaskMetadata.set(
    taskId,
    mergeLiveBackgroundTaskMetadata(previous, task),
  );
  while (entry.foregroundTaskMetadata.size > MAX_FOREGROUND_TASK_METADATA) {
    const oldestTaskId = entry.foregroundTaskMetadata.keys().next().value;
    if (typeof oldestTaskId !== 'string') break;
    entry.foregroundTaskMetadata.delete(oldestTaskId);
  }
}

function workflowReceiptRunId(content: unknown): string | undefined {
  const body = Array.isArray(content)
    ? content
        .map((part) =>
          isPlainRecord(part) ? readRecordString(part, 'text') : '',
        )
        .join('\n')
    : typeof content === 'string'
      ? content
      : '';
  if (!isWorkflowLaunchReceipt(body)) return undefined;
  const { runId } = parseWorkflowReceipt(body);
  return runId !== undefined && WORKFLOW_RUN_ID_RE.test(runId)
    ? runId
    : undefined;
}

function noteWorkflowRunIds(
  entry: LiveBackgroundTaskStateOwner,
  data: unknown,
): boolean {
  if (!isPlainRecord(data)) return false;
  const pending = (entry.pendingWorkflowRunIds ??= new Map<string, string>());
  const message = isPlainRecord(data.message) ? data.message : undefined;
  if (data.type === 'user' && Array.isArray(message?.content)) {
    for (const block of message.content) {
      if (!isPlainRecord(block) || block.type !== 'tool_result') continue;
      const toolUseId = readRecordString(block, 'tool_use_id');
      const runId = workflowReceiptRunId(block.content);
      if (toolUseId === undefined || runId === undefined) continue;
      pending.delete(toolUseId);
      pending.set(toolUseId, runId);
      if (pending.size > 32) pending.delete(pending.keys().next().value ?? '');
    }
  }
  if (pending.size === 0) return false;
  let changed = false;
  for (const [taskId, task] of entry.liveBackgroundTasks) {
    const runId =
      task.toolUseId === undefined ? undefined : pending.get(task.toolUseId);
    if (runId === undefined || task.toolUseId === undefined) continue;
    pending.delete(task.toolUseId);
    if (task.runId === runId) continue;
    entry.liveBackgroundTasks.set(taskId, { ...task, runId });
    changed = true;
  }
  return changed;
}

function rememberLiveBackgroundTask(
  entry: LiveBackgroundTaskStateOwner,
  taskId: string,
  task: LiveBackgroundTask,
): void {
  const previous = entry.liveBackgroundTasks.get(taskId);
  entry.liveBackgroundTasks.set(
    taskId,
    mergeLiveBackgroundTaskMetadata(previous, task),
  );
}

function notifySessionEndedBackgroundTasks(
  key: string,
  entry: ActiveSession,
  options: { notifyListeners?: boolean } = {},
): void {
  const stopCause = entry.teardownCause ?? 'session_ended';
  entry.teardownCause = undefined;
  const tasks = Array.from(entry.liveBackgroundTasks.entries());
  entry.liveBackgroundTasks = new Map<string, LiveBackgroundTask>();
  if (options.notifyListeners !== false) {
    notifyLiveBackgroundTasksListeners(key);
  }
  if (tasks.length === 0) return;

  let target: { projectId: string; worktreeId: string; chatId: string };
  try {
    target = parseSessionKey(key);
  } catch {
    return;
  }

  for (const [taskId, task] of tasks) {
    agentSessionHostPort().backgroundAndQueue.emitSessionEndedBackgroundTaskNotification(
      target,
      {
        taskId,
        ...(task.toolUseId ? { toolUseId: task.toolUseId } : {}),
        ...(task.description ? { description: task.description } : {}),
        stopCause,
      },
    );
  }
}

export function markSessionTeardownCause(
  key: string,
  cause: SessionStopCause,
): void {
  const entry = sessions.get(key);
  if (entry && entry.teardownCause === undefined) entry.teardownCause = cause;
}

export function resetSessionLiveBackgroundTasks(key: string): void {
  const entry = sessions.get(key);
  const e2eOwner = e2eIngestedLiveBackgroundTasks.get(key);
  if (!entry) {
    if (!e2eOwner) return;
    e2eOwner.liveBackgroundTasks = new Map<string, LiveBackgroundTask>();
    e2eOwner.foregroundTaskMetadata.clear();
    notifyLiveBackgroundTasksListeners(key);
    return;
  }
  const wasBackgroundBusy = hasBusyBackgroundWork(entry);
  notifySessionEndedBackgroundTasks(key, entry, { notifyListeners: false });
  entry.foregroundTaskMetadata.clear();
  entry.claudeNativeSubagentTasks.clear();
  entry.activeBackgroundTaskIds.clear();
  entry.continuationToolUseIds.clear();
  entry.nonBusyBackgroundToolUseIds.clear();
  entry.teardownCause = undefined;
  if (e2eOwner) {
    e2eOwner.liveBackgroundTasks = new Map<string, LiveBackgroundTask>();
    e2eOwner.foregroundTaskMetadata.clear();
  }
  syncChatWake(key);
  notifyLiveBackgroundTasksListeners(key);
  if (wasBackgroundBusy !== hasBusyBackgroundWork(entry)) {
    notifyChatSessionActivityListeners('background-reset');
  }
}

export function getSessionLiveBackgroundTaskIds(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string[] | undefined {
  const entry = sessions.get(sessionKey(projectId, worktreeId, chatId));
  if (!entry) return undefined;
  return Array.from(entry.liveBackgroundTasks.keys());
}

function toActivityLiveBackgroundTasks(
  owner: Pick<LiveBackgroundTaskStateOwner, 'liveBackgroundTasks'>,
): ActivityLiveBgTask[] {
  return Array.from(owner.liveBackgroundTasks, ([taskId, task]) => ({
    taskId,
    ...task,
  }));
}

export function getLiveBackgroundTaskSnapshot(
  projectId: string,
  worktreeId: string,
): Record<string, ActivityLiveBgTasksChatState> {
  const prefix = `${projectId}/${worktreeId}/`;
  const chats: Record<string, ActivityLiveBgTasksChatState> = {};

  for (const [key, entry] of Array.from(sessions.entries())) {
    if (!key.startsWith(prefix)) continue;
    const chatId = key.slice(prefix.length);
    if (!chatId || chatId.includes('/')) continue;
    chats[chatId] = {
      sessionActive: true,
      liveTasks: toActivityLiveBackgroundTasks(entry),
    };
  }

  if (isE2eBuild()) {
    for (const [key, entry] of Array.from(
      e2eIngestedLiveBackgroundTasks.entries(),
    )) {
      if (!key.startsWith(prefix)) continue;
      const chatId = key.slice(prefix.length);
      if (!chatId || chatId.includes('/')) continue;
      if (chats[chatId]) continue;
      chats[chatId] = {
        sessionActive: true,
        liveTasks: toActivityLiveBackgroundTasks(entry),
      };
    }
  }

  return chats;
}

const e2eIngestedLiveBackgroundTasks = new Map<
  string,
  LiveBackgroundTaskStateOwner
>();

export function listLiveBackgroundTaskOwners(): LiveBackgroundTaskOwner[] {
  const owners: LiveBackgroundTaskOwner[] = [];

  for (const [key, entry] of Array.from(sessions.entries())) {
    const target = parseSessionKey(key);
    owners.push({
      sessionKey: key,
      ...target,
      liveTasks: toActivityLiveBackgroundTasks(entry),
    });
  }

  if (isE2eBuild()) {
    for (const [key, entry] of Array.from(
      e2eIngestedLiveBackgroundTasks.entries(),
    )) {
      if (sessions.has(key)) continue;
      const target = parseSessionKey(key);
      owners.push({
        sessionKey: key,
        ...target,
        liveTasks: toActivityLiveBackgroundTasks(entry),
      });
    }
  }

  return owners;
}

export function getRecordedTaskOutput(
  projectId: string,
  worktreeId: string,
  chatId: string,
  taskId: string,
): { outputFile: string; live: boolean } | undefined {
  const entry = sessions.get(sessionKey(projectId, worktreeId, chatId));
  const outputFile = entry?.taskOutputs.get(taskId);
  return entry && outputFile !== undefined
    ? { outputFile, live: entry.liveBackgroundTasks.has(taskId) }
    : undefined;
}

export function getLiveBackgroundTasksForChat(
  projectId: string,
  worktreeId: string,
  chatId: string,
): ActivityLiveBgTask[] | undefined {
  const key = sessionKey(projectId, worktreeId, chatId);
  const owner =
    sessions.get(key) ??
    (isE2eBuild() ? e2eIngestedLiveBackgroundTasks.get(key) : undefined);
  return owner ? toActivityLiveBackgroundTasks(owner) : undefined;
}

export function registerCodexBackgroundOwner(scope: {
  projectId: string;
  worktreeId: string;
  chatId: string;
}): CodexBackgroundOwnerToken | undefined {
  const key = sessionKey(scope.projectId, scope.worktreeId, scope.chatId);
  const entry = sessions.get(key);
  if (!entry || entry.executionHarness !== 'codex') return undefined;

  const token: CodexBackgroundOwnerToken = {
    scope: { ...scope },
  };
  Object.freeze(token.scope);
  Object.freeze(token);
  entry.codexBackgroundOwnerToken = token;
  entry.codexBackgroundOwnerRevision = undefined;
  codexBackgroundOwnerEntries.set(token, key);
  return token;
}

function getCurrentCodexBackgroundOwner(
  token: CodexBackgroundOwnerToken,
): { key: string; entry: ActiveSession } | undefined {
  const key = codexBackgroundOwnerEntries.get(token);
  if (!key) return undefined;
  const entry = sessions.get(key);
  if (
    !entry ||
    entry.executionHarness !== 'codex' ||
    entry.codexBackgroundOwnerToken !== token
  ) {
    return undefined;
  }
  return { key, entry };
}

export function replaceCodexLiveBackgroundTasks(
  token: CodexBackgroundOwnerToken,
  snapshot: {
    revision: number;
    tasks: readonly CodexLiveBackgroundTaskInput[];
  },
): boolean {
  const owner = getCurrentCodexBackgroundOwner(token);
  if (!owner) return false;

  const { key, entry } = owner;
  const previousRevision = entry.codexBackgroundOwnerRevision;
  if (
    !Number.isFinite(snapshot.revision) ||
    (previousRevision !== undefined && snapshot.revision <= previousRevision)
  ) {
    return false;
  }

  const snapshotTasks = new Map<string, LiveBackgroundTask>();
  for (const task of snapshot.tasks) {
    if (
      !entry.codexBackgroundTaskIds.has(task.taskId) &&
      entry.liveBackgroundTasks.has(task.taskId)
    ) {
      continue;
    }
    snapshotTasks.set(task.taskId, {
      taskType: task.taskType,
      status: 'running',
      stoppable: false,
      ...(task.description === undefined
        ? {}
        : { description: task.description }),
      ...(task.toolUseId === undefined ? {} : { toolUseId: task.toolUseId }),
    });
  }

  const replacement = new Map<string, LiveBackgroundTask>();
  for (const [taskId, task] of Array.from(
    entry.liveBackgroundTasks.entries(),
  )) {
    if (entry.codexBackgroundTaskIds.has(taskId)) {
      const updatedTask = snapshotTasks.get(taskId);
      if (updatedTask) replacement.set(taskId, updatedTask);
    } else {
      replacement.set(taskId, task);
    }
  }
  for (const [taskId, task] of Array.from(snapshotTasks.entries())) {
    if (!replacement.has(taskId)) replacement.set(taskId, task);
  }

  const previousTasks = new Map(entry.liveBackgroundTasks);
  const wasBackgroundBusy = hasBusyBackgroundWork(entry);
  const changed = !liveBackgroundTaskMapsEqual(previousTasks, replacement);
  entry.codexBackgroundTaskIds = new Set(snapshotTasks.keys());
  entry.codexBackgroundOwnerRevision = snapshot.revision;
  if (!changed) return true;

  entry.liveBackgroundTasks = replacement;
  notifyLiveBackgroundTasksListeners(key);
  syncChatWake(key);
  if (wasBackgroundBusy !== hasBusyBackgroundWork(entry)) {
    notifyChatSessionActivityListeners('codex-background-tasks');
  }
  return true;
}

export function retireCodexLiveBackgroundTasks(
  token: CodexBackgroundOwnerToken,
): boolean {
  const owner = getCurrentCodexBackgroundOwner(token);
  if (!owner) return false;

  const { key, entry } = owner;
  const previousTasks = new Map(entry.liveBackgroundTasks);
  const wasBackgroundBusy = hasBusyBackgroundWork(entry);
  const replacement = new Map(
    Array.from(entry.liveBackgroundTasks.entries()).filter(
      ([taskId]) => !entry.codexBackgroundTaskIds.has(taskId),
    ),
  );
  const changed = !liveBackgroundTaskMapsEqual(previousTasks, replacement);

  entry.codexBackgroundOwnerToken = undefined;
  entry.codexBackgroundOwnerRevision = undefined;
  entry.codexBackgroundTaskIds.clear();
  if (!changed) return true;

  entry.liveBackgroundTasks = replacement;
  notifyLiveBackgroundTasksListeners(key);
  syncChatWake(key);
  if (wasBackgroundBusy !== hasBusyBackgroundWork(entry)) {
    notifyChatSessionActivityListeners('codex-background-retired');
  }
  return true;
}

export function getChildToolLiveness(
  projectId: string,
  worktreeId: string,
  chatId: string,
): ChildToolLiveness {
  const liveTasks = getLiveBackgroundTasksForChat(
    projectId,
    worktreeId,
    chatId,
  );
  if (liveTasks === undefined) return { kind: 'no-live-session' };

  return {
    kind: 'known',
    liveParentToolUseIds: liveTasks.flatMap((task) =>
      task.toolUseId === undefined ? [] : [task.toolUseId],
    ),
    hasUncorrelatedLiveTask: liveTasks.some(
      (task) => task.toolUseId === undefined,
    ),
  };
}

export function applyE2eIngestedLiveBackgroundTaskEvent(
  projectId: string,
  worktreeId: string,
  chatId: string,
  data: unknown,
): void {
  if (!isE2eBuild()) return;
  if (!isPlainRecord(data) || (data.type !== 'system' && data.type !== 'user'))
    return;

  const key = sessionKey(projectId, worktreeId, chatId);
  let owner = e2eIngestedLiveBackgroundTasks.get(key);
  if (!owner) {
    owner = {
      liveBackgroundTasks: new Map<string, LiveBackgroundTask>(),
      foregroundTaskMetadata: new Map<string, LiveBackgroundTask>(),
      unknownTaskTypesLogged: new Set<string>(),
    };
    e2eIngestedLiveBackgroundTasks.set(key, owner);
  }
  const changed = updateLiveBackgroundTaskState(owner, data);
  if (noteWorkflowRunIds(owner, data) || changed) {
    notifyLiveBackgroundTasksListeners(key);
  }
}

function updateBackgroundTaskState(
  entry: ActiveSession,
  data: unknown,
): boolean {
  if (!isPlainRecord(data)) {
    return false;
  }

  if (data.type === 'assistant') {
    rememberToolUseNames(entry, data);
    return false;
  }

  if (data.type !== 'system' || data.ambient === true) {
    return false;
  }

  const subtype = readRecordString(data, 'subtype');
  if (subtype === 'background_tasks_changed') {
    if (!Array.isArray(data.tasks)) {
      return false;
    }
    const liveTaskIds = new Set<string>();
    for (const task of data.tasks) {
      if (!isPlainRecord(task)) return false;
      if (task.ambient === true) continue;
      const liveTaskId = readRecordString(task, 'task_id');
      if (!liveTaskId) return false;
      liveTaskIds.add(liveTaskId);
    }

    let changed = false;
    for (const activeTaskId of Array.from(entry.activeBackgroundTaskIds)) {
      if (liveTaskIds.has(activeTaskId)) continue;
      entry.activeBackgroundTaskIds.delete(activeTaskId);
      changed = true;
    }
    return changed;
  }

  const taskId = readRecordString(data, 'task_id');
  if (!taskId) {
    return false;
  }

  if (subtype === 'task_started') {
    const toolUseId = readRecordString(data, 'tool_use_id');
    if (toolUseId && entry.continuationToolUseIds.has(toolUseId)) {
      const previousSize = entry.activeBackgroundTaskIds.size;
      entry.activeBackgroundTaskIds.add(taskId);
      return entry.activeBackgroundTaskIds.size !== previousSize;
    }
    return false;
  }

  if (
    subtype === 'task_notification' &&
    isTerminalTaskStatus(readRecordString(data, 'status'))
  ) {
    return entry.activeBackgroundTaskIds.delete(taskId);
  }

  return false;
}

function rememberToolUseNames(
  entry: ActiveSession,
  data: Record<string, unknown>,
): void {
  const message = isPlainRecord(data.message) ? data.message : null;
  const content = Array.isArray(message?.content) ? message.content : [];
  for (const block of content) {
    if (!isPlainRecord(block) || block.type !== 'tool_use') {
      continue;
    }

    const id = readRecordString(block, 'id');
    const name = readRecordString(block, 'name');
    if (id && name) {
      const input = isPlainRecord(block.input) ? block.input : undefined;
      if (isContinuationToolUse(name, input)) {
        entry.continuationToolUseIds.add(id);
      } else if (
        (name === 'Bash' || name === 'PowerShell') &&
        input !== undefined &&
        isPersistentBackgroundService(
          readRecordString(input, 'command') ?? '',
          readRecordString(input, 'description') ?? '',
        )
      ) {
        entry.nonBusyBackgroundToolUseIds.add(id);
      }
    }
  }
}

function isContinuationToolUse(
  name: string,
  input: Record<string, unknown> | undefined,
): boolean {
  if (name === 'Workflow') {
    return true;
  }
  return (
    (name === 'Bash' || name === 'PowerShell') && isFiniteBackgroundBash(input)
  );
}

function isFiniteBackgroundBash(
  input: Record<string, unknown> | undefined,
): boolean {
  if (!input || input.run_in_background !== true) {
    return false;
  }

  const command = readRecordString(input, 'command') ?? '';
  if (!command.trim()) {
    return false;
  }

  const description = readRecordString(input, 'description') ?? '';
  return !isPersistentBackgroundService(command, description);
}

function isPersistentBackgroundService(
  command: string,
  description: string,
): boolean {
  const lowerCommand = command.toLowerCase();
  const lowerDescription = description.toLowerCase();

  return (
    /\bdev server\b/.test(lowerDescription) ||
    /\bstart(?:ing)?\b[\s\S]{0,80}\b(server|service|gateway|app)\b/.test(
      lowerDescription,
    ) ||
    /\bnpm\s+(?:(?:run\s+)?start(?::dev)?|run\s+(?:dev|serve))\b/.test(
      lowerCommand,
    ) ||
    /\b(?:pnpm|yarn)\s+(?:run\s+)?(dev|serve|start)\b/.test(lowerCommand) ||
    /\b(?:next|vite|webpack-dev-server|electron-vite)\s+dev\b/.test(
      lowerCommand,
    )
  );
}

export function createSessionPhaseTimer(
  key: string,
  phase: string,
): () => void {
  const phaseStartedAt = Date.now();
  const timeoutId = setTimeout(() => {
    const entry = sessions.get(key);
    if (!entry) {
      return;
    }

    // eslint-disable-next-line no-console
    console.warn('[agent-session] Session startup phase still pending', {
      sessionKey: key,
      phase,
      providerType: entry.providerType,
      model: entry.model,
      turnActive: entry.turnActive,
      pendingMessageCount: entry.pendingMessageCount,
      lastEventType: entry.lastEventType,
      elapsedMs: Date.now() - phaseStartedAt,
    });
    recordSessionDiagnostic(key, entry, {
      kind: 'phase_slow',
      phase,
      elapsedMs: Date.now() - phaseStartedAt,
    });
  }, SLOW_SESSION_PHASE_MS);

  return (): void => {
    clearTimeout(timeoutId);
  };
}

export type SessionKeyOwnership = 'registered' | 'released' | 'replaced';

export function getSessionKeyOwnership(
  key: string,
  session: AgentSession,
): SessionKeyOwnership {
  const entry = sessions.get(key);
  if (!entry) return 'released';
  return entry.session === session ? 'registered' : 'replaced';
}

export function unregisterSession(key: string, session?: AgentSession): void {
  if (session !== undefined && sessions.get(key)?.session !== session) return;
  clearPresentationTurn(key);
  const entry = removeSessionEntry(key);
  if (!entry) return;
  void flushAndStopOutputPollingForSession(key).finally(() => {
    notifySessionEndedBackgroundTasks(key, entry);
  });
}

export function buildSessionKey(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string {
  return sessionKey(projectId, worktreeId, chatId);
}

export function isProviderChangeAllowed(
  projectId: string,
  worktreeId: string,
  chatId: string,
  newModel: ChatModel,
  lockedHarness?: AgentSessionOptions['executionHarness'],
  requestedHarness?: AgentSessionOptions['executionHarness'],
  options: { recyclesActiveSession?: boolean } = {},
): boolean {
  const newHarness = requestedHarness ?? getExecutionHarnessForModel(newModel);
  if (!newHarness) return false;

  if (lockedHarness && lockedHarness !== newHarness) return false;
  if (options.recyclesActiveSession === true) return true;

  const entry = sessions.get(sessionKey(projectId, worktreeId, chatId));
  const activeHarness = entry?.executionHarness;
  if (activeHarness && activeHarness !== newHarness) return false;

  return true;
}
