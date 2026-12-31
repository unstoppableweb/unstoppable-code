import { projectClaudeTerminalState } from '@canopy/core-runtime';
import type {
  CoreClaudeTerminalEvent,
  CoreClaudeTerminalState,
} from '@canopy/protocol/canopy-core';
import {
  admitClaudeTerminalCleanup,
  admitClaudeTerminalInterrupt,
  admitClaudeTerminalTranscriptSync,
  admitObservedClaudeTerminalInterrupt,
  transitionClaudeTerminal,
  type ClaudeTerminalPeerSession,
} from '../canopy-runtime/daemon-claude-terminal-route';
import {
  botModeGovernsTerminalTurns,
  botModeToolRefusal,
} from '../app-advisor/bot-mode-gate';
import type { AgentTurnSource } from '@canopy/protocol/observability';
import { registerChatTurnLivenessProbe } from '@canopy/core-runtime/node/agent/session';
import {
  discardTerminalLaunchPrompt,
  forgetTerminalInput,
  nextTerminalPromptOrder,
  noteTerminalPromptCommit,
  recordTerminalLaunchPrompt,
  takeTerminalPromptOrigin,
  terminalPromptOrderOf,
  withoutTerminalPromptSubmission,
  type TerminalLaunchPromptOrigin,
} from '../remote-control/host/terminal-input-origin';
import {
  latestTerminalSubmission,
  noteTerminalPromptSeen,
  terminalPromptUnseen,
  announceTerminalWrite,
  noteTerminalCompacted,
  noteTerminalPrompt,
  terminalSubmissionOf,
  type TerminalSubmission,
} from '../remote-control/host/terminal-typing';
import {
  terminalRootTurns,
  type TerminalTurnWindow,
} from '@canopy/core-runtime/node/chat/state/lib/terminal-transcript-merge';
import { chatAddressPrompt } from '@canopy/desktop-shared/lib/chat-address-prompt';
import { assertChatScopeAcceptsTurns } from '../lib/retired-chat-scope-guard';
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import { isBotsExperimentEnabled } from '../bots/gate';
import { isBotModesEnabled } from '../bots/bot-modes-rollout';
import { botMemoryPromptFor } from '../bots/memory-prompt';
import { isBotWorkEnabled } from '../bots/bot-work-rollout';
import { BOT_WORK_PROMPT } from '../bots/work-prompt';
import { BOT_DECISIONS_PROMPT } from '../bots/decisions-prompt';
import { isBotDecisionsEnabled } from '../bots/bot-decisions-rollout';
import {
  botChatTurnGetsMemoryBlock,
  captureBotChatMemorySession,
  endBotChatTurn,
  forgetBotTerminalInput,
  recordBotChatSteeredOrigin,
  recordBotChatTurnOrigin,
  recordBotTerminalInput,
  takeBotTerminalPromptOrigin,
} from '../bots/memory-session';
import { canopyMemoryEnabled } from '../lib/canopy-memory-setting';
import { readLocalMemoryEnabledPreference } from '../lib/preferences-store';
import {
  type ActiveChatInputProvider,
  type ChatTerminalDisposition,
} from '@canopy/desktop-shared/lib/chat-watcher-contracts';
import {
  resolveCanonicalChatAddress,
  captureChatWatcherEvidence,
  type ChatLifecycleTarget,
} from '../services/active-chat-input';
import {
  forgetTerminalPromptWrites,
  countTerminalWriteAsDone,
  hasTerminalWriteReceipt,
} from '../services/terminal-service';
import {
  acceptTerminalPresentationTurn,
  capturePresentationTurn,
  clearPresentationTurn,
  presentationChatKey,
  stageTerminalPresentationTurn,
} from '@canopy/desktop-shared/node/lib/presentation-state';
import {
  terminalPresentationPrompt,
  terminalPresentationTurnId,
  stripTerminalPresentationMarker,
} from '@canopy/desktop-shared/lib/terminal-presentation';
import { browserHandoffs } from '../browser/browser-handoffs';
import { resolveSessionInterfaceTools } from '@canopy/desktop-shared/node/agent/interface-tool-binding';
import { randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import {
  WORKER_TERMINAL_LOST_SIGNAL,
  type CoreTerminalClaudeHookScope,
  type CoreTerminalClaudePromptOrigin,
  type CoreTerminalClaudeRuntimeState,
  type WorkerAgentHostActionRequest,
  type WorkerAgentHostResult,
} from '@canopy/protocol/canopy-core';
import {
  assertDaemonCanLaunchClaudeTerminal,
  daemonTakesClaudeTerminalLaunch,
  reserveDaemonClaudeTerminalSlot,
} from '../terminal/daemon-claude-terminal-bot-target';
import {
  closeDaemonClaudeTerminalSession,
  createClaudeTerminalHookForwarder,
  openDaemonClaudeTerminalSession,
  updateDaemonClaudeTerminalSession,
  usesDaemonClaudeTerminalHooks,
  vouchClaudeTerminalLaunch,
  withdrawClaudeTerminalLaunch,
} from '../terminal/daemon-claude-terminal-hook-route';
import { toPortableLaunchSessionRules } from '../terminal/daemon-claude-terminal-launch-route';
import {
  allowTerminalClearOnDaemon,
  authorizeTerminalClearOnDaemon,
  authorizeTerminalInputOnDaemon,
  readClaudeTerminalChatOnDaemon,
  recordChatStartedOnDaemon,
  recordTerminalPickupLater,
  recordTerminalPickupOnDaemon,
} from '../terminal/daemon-claude-terminal-chat-route';
import { setTerminalApprovalModeReader } from '../approvals/live-approval-modes';
import { requestApprovalDecision } from '../approvals/prompt-bridge';
import { cancelApproval } from '../approvals/pending-approvals';
import {
  approvalPolicyWorkspaceId,
  protectedApprovalFileWritePaths,
  protectedApprovalWriteOnlyPaths,
} from '../approvals/approval-rule-sources';
import {
  IPC_CHANNELS,
  ClaudeTerminalLaunchError,
  STANDALONE_CHAT_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  TERMINAL_CANOPY_MANAGED_CLEANUP_SIGNAL,
  clampThinkingLevelForModel,
  type AgentAuditStatus,
  type ApprovalMode,
  type ApprovalRule,
  type ChatEvent,
  type ChatInterfaceMode,
  type ChatModel,
  type ChatTabPluginSelections,
  type ClaudeTerminalTranscriptSyncEventData,
  type ClaudeTerminalCleanupReason,
  type ClaudeTerminalCleanupRequest,
  type ClaudeTerminalInterruptRequest,
  type ClaudeTerminalLaunchRequest,
  type ClaudeTerminalLaunchResponse,
  type ClaudeTerminalRuntimeState,
  type ClaudeTerminalSyncTranscriptRequest,
  type ClaudeTerminalSyncTranscriptResponse,
  type DeferredResourceSummary,
  type TurnDiffData,
  type TranscriptSyncResult,
} from '@canopy/desktop-shared/types';
import { BRAND } from '@canopy/brand/current';
import {
  captureSessionWorkOwner,
  resolveSessionWorkOwner,
} from '../agents/work-owner';
import {
  clearClaudeModAdmissionSessionRecords,
  replaceClaudeModAdmissionSessionRecords,
  shouldReloadForClaudeModChange,
  spawnWithClaudeModsSkippedEvent,
} from '@canopy/desktop-shared/node/lib/claude-mod-admission-session';
import { tellOfSkippedPicks } from './skipped-picks-notice';
import type { ClaudeTerminalHookEventName } from '@canopy/desktop-shared/lib/desktop-integration-transport';
import {
  commitTerminalPromptOrigin,
  readRetainedTerminalPromptInput,
  TERMINAL_PROMPT_DAEMON_BUDGET_MS,
  type RetainedTerminalPromptInput,
} from '../canopy-runtime/daemon-chat-turn-origin-route';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { resolveClaudeCodeSessionTranscriptPath } from '@canopy/execution-engine/node/claude/claude-project-paths';
import { isClaudeTuiChatsEnabled } from '../lib/claude-tui-chats';
import { isLiveClaudeTerminalTurnState } from '../lib/terminal-driven-chat';
import {
  resolveWorktreeCwd,
  resolveWorktreeTargetIds,
} from '../lib/resolve-worktree';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import {
  getAppAdvisorHomeDir,
  getBotHomeDirForProjectId,
  getClaudeTerminalRuntimeDir,
  getWorktreeDataDir,
} from '../lib/paths';
import { ensureAppAdvisorHomeScaffold } from '../lib/app-advisor-workspace';
import { guardBotEntry, isCustomBotProject } from '../bots/bot-entry-guard';
import { buildWorktreeInjectedToolPrompt } from '../canopy-tools/prompting';
import {
  mayExposeLedgerTools,
  openLedgerChatTools,
  type LedgerChatTarget,
  type LedgerChatToolsSession,
} from '../canopy-tools/ledger-tools-runtime';
import { readClaudeCodeGraphToolAnswer } from '@canopy/execution-engine/node/claude/code-graph-orientation';
import {
  CLAUDE_CODE_GRAPH_STEERING_CONTEXT,
  isClaudeCodeGraphBuildToolName,
  isClaudeCodeGraphPostToolUse,
  isClaudeCodeGraphToolName,
} from '@canopy/execution-engine/node/claude/code-graph-search-steering';
import {
  claudeCodeGraphOrientation,
  loadConfiguredClaudeCodeGraphSourceExtensions,
} from '../lib/claude-code-graph';
import { isCodeGraphAvailableForWorkspace } from '../lib/code-graph-availability';
import { buildCodeGraphAvailabilityPrompt } from '../lib/code-graph-availability-prompt';
import { spawnDaemonOwnedClaudeTerminal } from '../services/terminal-service';
import type { ClaudeTerminalRuntimeFile } from '@canopy/desktop-shared/node/claude/claude-worker/claude-terminal-launch-config';
import type {
  TerminalInterruptHint,
  WorkerTerminalEvent,
} from '@canopy/core-runtime/node/terminal';
import { workerTerminal } from '../terminal/worker-terminal';
import {
  authorizePlanWrite,
  claimPlanLaunch,
  isKeyOfRunningPlan,
  planWriteRefusal,
  refuseSavedPlan,
  reportSavedPlan,
  savedPlanMayRun,
  startPlanLaunch,
} from '../terminal/claude-terminal-plan-delivery';
import { oweClaudeTerminalExit } from '../terminal/claude-terminal-turn-recovery';
import {
  recoverTerminalWatchers,
  stopTerminalWatcherRecovery,
} from '../terminal/claude-terminal-watcher-recovery';
import {
  fromPortableLaunchSessionRules,
  prepareClaudeTerminalLaunchOnDaemon,
  resolveClaudeTerminalLaunchRoute,
  settleClaudeTerminalLaunchOnDaemon,
  toClaudeTerminalLaunchSeedTab,
} from '../terminal/daemon-claude-terminal-launch-route';
import type { TerminalRunningChangedEvent } from '@canopy/desktop-shared/types';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import { getDesktopIntegrationServer } from './desktop-integration-server';
import {
  buildClaudeTerminalLaunchConfig,
  CLAUDE_TERMINAL_APPROVAL_PROMPT_TIMEOUT_MS,
} from './claude-terminal-settings';
import { ensureClaudeWorkspaceTrust } from './claude-workspace-trust';
import { isLiveClaudeTerminal } from './claude-terminal-liveness';
import type { AppAdvisorToolRuntime } from '../app-advisor/runtime';
import { getAppAdvisorWatcherService } from '../app-advisor/watchers';
import { orchestratorPrompts } from '../app-advisor/system-prompt-lazy';
import {
  isAllowedClaudeTerminalTranscriptPath,
  syncClaudeTerminalTranscript,
  readTerminalWatcherObservations,
  writeTerminalWatcherObservations,
  terminalWatcherObservationsPath,
  type TerminalObservation,
  type TranscriptSyncResultWithMessages,
  type TranscriptSyncRequest,
} from './claude-terminal-transcript-sync';
import {
  captureTurnEndAndDiff,
  captureTurnStart,
} from '../lib/turn-diff-capture';
import { getCachedClaudeAuthStatusObserved } from '../auth/provider-auth-state';
import { claudeTerminalAuthRefusal } from './claude-terminal-auth';
import { deferredToolsReloadCoordinator } from '../deferred-tools/reload-coordinator';
import { scheduleCodeGraphBuild } from '../lib/code-graph-scheduler';
import {
  getPlanFileSyncService,
  planChatTurnKey,
  resolvePlanTurnScope,
  type PlanTurnLease,
} from '../lib/plan-file-sync';
import { getChatStateService } from '../services/chat-state-service';
import { routesTerminalTranscriptToDaemon } from '../canopy-runtime/daemon-chat-terminal-transcript-route';
import { ingestTerminalChatEventIfAdmitted } from '../lib/admitted-chat-state-guards';
import {
  approvalDefaultsFromPreferences,
  lessPermissiveApprovalMode,
  readApprovalPreferencesForSurface,
  resolveApprovalMode,
  resolvePersistedApprovalMode,
  surfaceForChat,
} from '../lib/approval-mode-resolution';
import { HookTerminalLaunchSupersededError } from '../terminal/hook-terminal-launch-error';
import { narrowPluginSelections } from '../lib/hook-chat-resume-authority';
import { readWorkspaceApprovals } from '../lib/approvals-persistence';
import { readWorkspaceApprovalsManifest } from '../lib/workspace-approvals-manifest';
import { assertUntrustedChatInput } from '../agent-messaging/untrusted-input';
import { waitForWorktreeGitSetup } from '../lib/worktree-git-setup';

const TERMINAL_CHAT_TURN = true;

type EventSender = (
  channel:
    | typeof IPC_CHANNELS.chatEvent
    | typeof IPC_CHANNELS.claudeTerminalStateChanged
    | typeof IPC_CHANNELS.claudeTerminalSyncCompleted
    | typeof IPC_CHANNELS.claudeTerminalError,
  payload:
    | ChatEvent
    | (ClaudeTerminalRuntimeState & {
        projectId: string;
        worktreeId: string;
        chatId: string;
      })
    | TranscriptSyncResult
    | { chatId: string; message: string },
) => void;

interface RuntimeRecord {
  watcherObservations?: TerminalObservation[];
  watcherObservationsDirty?: boolean;
  stoppedObservation?: TerminalObservation;
  watcherRuntimeGeneration?: string;
  watcherPublishTail?: Promise<void>;
  watcherPersistenceTail?: Promise<void>;
  watcherAcceptTail?: Promise<void>;
  presentationTurnId?: string;
  presentationTurnSource?: AgentTurnSource;
  projectId: string;
  worktreeId: string;
  chatId: string;
  runtimeDir: string;
  authToken: string;
  state: ClaudeTerminalRuntimeState;
  sequence?: number;
  pendingState?: CoreClaudeTerminalState | null;
  unacknowledgedPrompt?: number;
  closing?: boolean;
  transcriptPath?: string;
  cwd?: string;
  interfaceMode: ChatInterfaceMode;
  model?: ChatModel;
  assistantMode: 'default' | 'app-advisor';
  planMode: boolean;
  auditTurnOpen: boolean;
  auditUserMessageId?: string;
  automationTurnInputId?: string;
  planImplementationUserMessageId?: string;
  suspendedPlanImplementationUserMessageId?: string;
  pendingPlanImplementationUserMessageId?: string;
  spawnedAt?: number;
  turnUsage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadInputTokens: number;
    cacheCreationInputTokens: number;
  };
  turnDiffCaptureActive: boolean;
  turnDiffCaptureStart?: Promise<void>;
  projectedSubmission?: TerminalSubmission;
  projectedPromptText?: string;
  previousTurnEnd?: TurnEnd;
  turnPrompts?: readonly TurnPrompt[];
  interruptSettling?: {
    readonly target: InterruptTarget;
    successor?: { readonly text: string | undefined };
  };
  askedInterrupt?: InterruptTarget;
  turnCalls?: AbortController;
  resumeHandlerUnsubscribe?: () => void;
  appAdvisorRuntime?: AppAdvisorToolRuntime;
  deferredToolsReloadContinuation?: {
    planImplementationUserMessageId?: string;
    text: string;
    enabledResources: DeferredResourceSummary[];
    turnUserMessageId?: string;
  };
  suppressDeferredToolsReloadContinuation?: boolean;
  daemonHooks?: {
    modeUpdate?: Promise<void>;
    readonly scope: CoreTerminalClaudeHookScope;
    readonly sessionKey: string;
    readonly cardWindow: () => BrowserWindow | null;
  };
  approvalMode?: ApprovalMode;
  inheritsApprovalMode?: boolean;
  hookTurnCeiling?: ApprovalMode;
  suspendedHookTurnCeiling?: ApprovalMode;
  pendingApprovalMode?: ApprovalMode;
  codeGraphToolsAdvertised?: boolean;
  codeGraphAvailableThisTurn?: boolean;
  codeGraphOrientationTurn: object;
  codeGraphCustomSourceExtensionsThisTurn?: readonly string[];
  ledgerTools?: LedgerChatToolsSession;
  planTurnLease?: PlanTurnLease;
  inheritedPlanTurnLease?: PlanTurnLease;
  relaunchWhenIdle?: boolean;
  forwardedBotTurn?: 'continuation' | object | null;
}

interface TurnEnd {
  readonly at: number;
  readonly stopped: boolean;
  readonly submission?: TerminalSubmission | undefined;
  replaced?: boolean;
}

interface TurnPrompt {
  readonly at: number;
  readonly submission: TerminalSubmission;
  readonly messageId: string | undefined;
}

interface InterruptTarget {
  readonly sessionKey: string;
  readonly startedAt: number;
  readonly interruptedAt: number;
  readonly submission: TerminalSubmission | undefined;
  readonly auditUserMessageId: string | undefined;
  readonly planUserMessageId: string | undefined;
  readonly turnCalls: AbortController | undefined;
}

type InterruptSource =
  | 'renderer-escape'
  | 'terminal-running-changed'
  | 'terminal-output';

export interface ClaudeTerminalLaunchRuntimeOptions {
  appAdvisorRuntime?: AppAdvisorToolRuntime;
  getWindow?: () => BrowserWindow | null;
  pluginSelections?: ChatTabPluginSelections;
  hookPromptMessageId?: string;
  executionContext?: string;
  initialPromptOrigin: TerminalLaunchPromptOrigin;
  fromLocalPersonWindow?: boolean;
  approvalCeiling?: () => Promise<ApprovalMode>;
  beforeSpawn?: () => void;
  daemonSlot?: () => void;
  watcherRuntimeGeneration?: string;
  deferredToolsReloadContinuation?: {
    hookTurnCeiling?: ApprovalMode;
    planImplementationUserMessageId?: string;
    text: string;
    enabledResources: DeferredResourceSummary[];
    turnUserMessageId?: string;
    previousTurnEnd?: TurnEnd;
  };
}

interface LaunchSlot {
  release?: () => void;
}

export interface HookStateUpdate {
  sessionKey: string;
  hookEventName: ClaudeTerminalHookEventName;
  hookPayload: unknown;
  origin?: CoreTerminalClaudePromptOrigin;
  promptOrder?: number;
}

export interface ClaudeTerminalChatSummaryRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  workOwner: Promise<WorkOwner | undefined>;
  daemonStored?: true;
  handedOffMessageId?: string;
}

export type ClaudeTerminalChatSummaryScheduler = (
  request: ClaudeTerminalChatSummaryRequest,
) => void;

interface ProcessedTranscriptSyncResult {
  result: TranscriptSyncResultWithMessages;
  event?: ClaudeTerminalTranscriptSyncEventData;
}

export interface ClaudeTerminalSessionService {
  getActiveChatInput(
    target: ChatLifecycleTarget,
  ): ReturnType<ActiveChatInputProvider['getActiveChatInput']>;
  resumePendingObservations(target: ChatLifecycleTarget): Promise<void>;
  retainPlanImplementationDelivery(
    target: ChatLifecycleTarget & { userMessageId: string },
  ): void;
  releasePlanImplementationDelivery(
    target: ChatLifecycleTarget & { userMessageId: string },
  ): void;
  recordPlanImplementationWriteFailure(
    terminalId: string,
    idempotencyKey?: string,
  ): Promise<void> | undefined;
  authorizeAgentInputTerminalWrite(
    terminalId: string,
    idempotencyKey?: string,
  ): Promise<void> | undefined;
  getChatForTerminal(
    terminalId: string,
  ): { projectId: string; worktreeId: string; chatId: string } | undefined;
  launch(
    request: ClaudeTerminalLaunchRequest,
    options: ClaudeTerminalLaunchRuntimeOptions,
  ): Promise<ClaudeTerminalLaunchResponse>;
  cleanup(request: ClaudeTerminalCleanupRequest): Promise<void>;
  getState(
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): ClaudeTerminalRuntimeState | undefined;
  isLaunching(projectId: string, worktreeId: string, chatId: string): boolean;
  mayRunTerminalTurn(
    target: ChatLifecycleTarget & { userMessageId: string },
  ): boolean;
  liveTurnChatIds(projectId: string, worktreeId: string): string[];
  runsLiveTerminal(
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): boolean;
  setPlanMode(
    projectId: string,
    worktreeId: string,
    chatId: string,
    enabled: boolean,
  ): Promise<void>;
  restartForSettingsChange(target: ChatLifecycleTarget): Promise<void>;
  setApprovalMode(
    projectId: string,
    worktreeId: string,
    chatId: string,
    mode: ApprovalMode,
  ): Promise<void>;
  relaunchForModAdmissionChange(scope: 'skipped' | 'all'): void;
  updateDeferredToolsContext(
    projectId: string,
    worktreeId: string,
    chatId: string,
    context: {
      pluginSelections: ChatTabPluginSelections;
      deferredToolsAllowed?: boolean;
    },
  ): void;
  interrupt(request: ClaudeTerminalInterruptRequest): Promise<void>;
  interruptTurn(
    request: ClaudeTerminalInterruptRequest & { userMessageId: string },
  ): Promise<void>;
  syncTranscriptForChat(
    request: ClaudeTerminalSyncTranscriptRequest,
  ): Promise<ClaudeTerminalSyncTranscriptResponse>;
  syncTranscriptForWindow(
    request: ClaudeTerminalSyncTranscriptRequest,
  ): Promise<ClaudeTerminalSyncTranscriptResponse>;
  markHookState(input: HookStateUpdate): Promise<void>;
  presentDaemonApprovalCard(
    request: Extract<
      WorkerAgentHostActionRequest,
      { kind: 'claudeTerminal.approval.card' }
    >,
    signal: AbortSignal,
  ): Promise<
    Extract<
      WorkerAgentHostResult,
      { status: 'claudeTerminal.approval.answer' }
    >['decision']
  >;
  daemonCodeGraphFacts(
    request: Extract<
      WorkerAgentHostActionRequest,
      { kind: 'claudeTerminal.codeGraph.context' }
    >,
  ): Promise<{ context: string | null; orientationCurrent: boolean }>;
  daemonPromptFacts(
    request: Extract<
      WorkerAgentHostActionRequest,
      { kind: 'claudeTerminal.prompt.facts' }
    >,
  ): Promise<{ ledgerHint: string | null; botModesGovern: boolean }>;
  daemonBotModeCheck(
    request: Extract<
      WorkerAgentHostActionRequest,
      { kind: 'claudeTerminal.botMode.check' }
    >,
  ): Promise<string | null>;
  projectDaemonHook(
    request: Extract<
      WorkerAgentHostActionRequest,
      { kind: 'claudeTerminal.hook.observed' }
    >,
  ): Promise<void>;
  runningAutomationTurn(target: ChatLifecycleTarget): boolean;
  runningTurnUserMessageId(
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): string | undefined;
  syncTranscript(
    input: TranscriptSyncRequest,
  ): Promise<TranscriptSyncResultWithMessages>;
  cleanupWorktree(projectId: string, worktreeId: string): Promise<void>;
  shutdown(options?: { recordInterrupted?: boolean }): Promise<void>;
  setEventSender(sender: EventSender): void;
  setChatSummaryScheduler(scheduler: ClaudeTerminalChatSummaryScheduler): void;
  noteLaunchPromptSaved(target: ChatLifecycleTarget, messageId: string): void;
}

function hostedState(record: RuntimeRecord): CoreClaudeTerminalState | null {
  if (record.pendingState !== undefined) return record.pendingState;
  const {
    sessionKey,
    sdkSessionId,
    startedAt,
    terminalId,
    turnState,
    readyForInput,
    firstOutputAt,
    lastHookAt,
    lastSyncAt,
  } = record.state;
  if (
    !sessionKey ||
    !sdkSessionId ||
    startedAt === undefined ||
    turnState === 'uninitialized'
  )
    return null;
  return {
    sessionKey,
    sdkSessionId,
    startedAt,
    terminalId,
    turnState,
    readyForInput,
    firstOutputAt,
    lastHookAt,
    lastSyncAt,
  };
}

function peerSession(
  record: { state: ClaudeTerminalRuntimeState } | undefined,
): ClaudeTerminalPeerSession | undefined {
  const sessionKey = record?.state.sessionKey;
  if (!record || !sessionKey) return undefined;
  const { startedAt, turnState } = record.state;
  return {
    sessionKey,
    ...(startedAt !== undefined ? { startedAt } : {}),
    running: turnState === 'running',
  };
}

function currentSubmission(
  record: RuntimeRecord,
  sessionKey: string,
): TerminalSubmission | undefined {
  return (
    latestTerminalSubmission(record, sessionKey) ?? record.projectedSubmission
  );
}

function interruptTarget(record: RuntimeRecord): InterruptTarget | undefined {
  const { sessionKey, startedAt, turnState } = record.state;
  if (!sessionKey || startedAt === undefined || turnState !== 'running')
    return undefined;
  return {
    sessionKey,
    startedAt,
    interruptedAt: Date.now(),
    submission: currentSubmission(record, sessionKey),
    auditUserMessageId: record.auditUserMessageId,
    planUserMessageId: record.planImplementationUserMessageId,
    turnCalls: record.turnCalls,
  };
}

function runsSinceInterruptTarget(
  record: RuntimeRecord,
  target: InterruptTarget,
): boolean {
  return (
    record.state.sessionKey === target.sessionKey &&
    record.state.startedAt === target.startedAt &&
    record.state.turnState === 'running'
  );
}

function matchesInterruptTarget(
  record: RuntimeRecord,
  target: InterruptTarget,
): boolean {
  return (
    runsSinceInterruptTarget(record, target) &&
    currentSubmission(record, target.sessionKey) === target.submission
  );
}

function promptReplacedInterruptTarget(
  record: RuntimeRecord,
  target: InterruptTarget,
): boolean {
  return (
    runsSinceInterruptTarget(record, target) &&
    currentSubmission(record, target.sessionKey) !== target.submission
  );
}

function endedBy({ at, submission }: TurnPrompt, end: TurnEnd): boolean {
  const last = end.submission;
  if (!last) return end.stopped && at <= end.at;
  return (
    submission.sessionKey === last.sessionKey &&
    submission.sequence <= last.sequence
  );
}

function endTurn(record: RuntimeRecord, end: TurnEnd): TerminalTurnWindow {
  const { previousTurnEnd: previous, turnPrompts = [] } = record;
  const waiting = previous
    ? turnPrompts.filter((prompt) => !endedBy(prompt, previous))
    : turnPrompts;
  const first = waiting.find((prompt) => endedBy(prompt, end));
  record.previousTurnEnd = end;
  record.turnPrompts = waiting.filter((prompt) => !endedBy(prompt, end));
  return {
    ...(first?.messageId !== undefined && { userMessageId: first.messageId }),
    ...(first && { promptAt: first.at }),
    after: previous?.at ?? end.at,
    until: end.at,
  };
}

function holdsInterruptedAuditTurn(
  record: RuntimeRecord,
  target: InterruptTarget,
): boolean {
  return (
    record.auditTurnOpen &&
    target.auditUserMessageId !== undefined &&
    record.auditUserMessageId === target.auditUserMessageId
  );
}

function projectedSuccessor(
  record: RuntimeRecord,
  target: InterruptTarget,
): { readonly text: string | undefined } | undefined {
  const { projectedSubmission, projectedPromptText } = record;
  return projectedSubmission?.sessionKey === target.sessionKey &&
    projectedSubmission.sequence > (target.submission?.sequence ?? 0)
    ? { text: projectedPromptText }
    : undefined;
}

function isSameInterruptTarget(
  left: InterruptTarget,
  right: InterruptTarget,
): boolean {
  return (
    left.sessionKey === right.sessionKey &&
    left.startedAt === right.startedAt &&
    left.submission === right.submission
  );
}

function runtimeKey(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string {
  return `${projectId}\0${worktreeId}\0${chatId}`;
}

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getStringField(value: unknown, field: string): string | undefined {
  if (!isUnknownRecord(value)) {
    return undefined;
  }
  const fieldValue = value[field];
  return typeof fieldValue === 'string' ? fieldValue : undefined;
}

function importedTurnCompletionMessage(
  result: TranscriptSyncResultWithMessages,
): boolean {
  return result.importedMessages.some((message) =>
    message.blocks.some((block) => block.type === 'turn_timer'),
  );
}

function shouldScheduleTrailingTranscriptSync(
  hookEventName: ClaudeTerminalHookEventName,
  result: TranscriptSyncResultWithMessages,
): boolean {
  if (hookEventName === 'StopFailure') {
    return true;
  }
  if (hookEventName !== 'Stop') {
    return false;
  }
  const importedUserMessage = result.importedMessages.some(
    (message) => message.role === 'user',
  );
  const importedAssistantMessage = result.importedMessages.some(
    (message) => message.role === 'assistant',
  );
  if (importedUserMessage && !importedAssistantMessage) {
    return true;
  }
  return !importedTurnCompletionMessage(result);
}

const TRANSCRIPT_PATH_HOOK_EVENTS = new Set<ClaudeTerminalHookEventName>([
  'SessionStart',
  'UserPromptSubmit',
  'Stop',
  'StopFailure',
  'SubagentStop',
  'SessionEnd',
  'PostCompact',
]);

const CLEANUP_REASONS_THAT_PERSIST_EXIT_STATE =
  new Set<ClaudeTerminalCleanupReason>([
    'switch-to-native-send',
    'app-shutdown',
    'auto-idle-ttl',
    'settings-change',
    'manual',
  ]);
const CLAUDE_TERMINAL_EXECUTION_HARNESS = 'claude';
const WORKTREE_SETUP_FAILED = 'The worktree could not be set up.';
const WORKTREE_SETUP_CANCELLED = 'Setup for this worktree was cancelled.';
const TRAILING_TRANSCRIPT_SYNC_DELAY_MS = 750;
const MAX_TRAILING_TRANSCRIPT_SYNC_ATTEMPTS = 4;
const INTERRUPT_TRANSCRIPT_SYNC_DELAY_MS =
  process.env.NODE_ENV === 'test' ? 0 : TRAILING_TRANSCRIPT_SYNC_DELAY_MS;
const CLAUDE_TERMINAL_AUTO_IDLE_TTL_MS = 10 * 60_000;
const NODE_SIGNAL_NAMES = new Set<string>([
  'SIGABRT',
  'SIGALRM',
  'SIGBUS',
  'SIGCHLD',
  'SIGCONT',
  'SIGFPE',
  'SIGHUP',
  'SIGILL',
  'SIGINT',
  'SIGIO',
  'SIGIOT',
  'SIGKILL',
  'SIGPIPE',
  'SIGPOLL',
  'SIGPROF',
  'SIGPWR',
  'SIGQUIT',
  'SIGSEGV',
  'SIGSTKFLT',
  'SIGSTOP',
  'SIGSYS',
  'SIGTERM',
  'SIGTRAP',
  'SIGTSTP',
  'SIGTTIN',
  'SIGTTOU',
  'SIGUNUSED',
  'SIGURG',
  'SIGUSR1',
  'SIGUSR2',
  'SIGVTALRM',
  'SIGWINCH',
  'SIGXCPU',
  'SIGXFSZ',
  'SIGBREAK',
  'SIGLOST',
  'SIGINFO',
]);

function isNodeSignal(value: string): value is NodeJS.Signals {
  return NODE_SIGNAL_NAMES.has(value);
}

function toNodeSignal(value: string | null): NodeJS.Signals | null {
  if (value === null) {
    return null;
  }
  return isNodeSignal(value) ? value : null;
}

export {
  claudeProjectDirCandidates,
  findClaudeCodeSessionTranscriptInProjectsDir,
} from '@canopy/execution-engine/node/claude/claude-project-paths';

export function claudeCodeSessionTranscriptExists(
  sdkSessionId: string,
  cwd: string,
): Promise<boolean> {
  return resolveClaudeCodeSessionTranscriptPath(sdkSessionId, cwd).then(
    Boolean,
  );
}

function toPortableClaudeTerminalState(
  state: ClaudeTerminalRuntimeState,
): CoreTerminalClaudeRuntimeState {
  return {
    turnState: state.turnState,
    ...(state.terminalId !== undefined ? { terminalId: state.terminalId } : {}),
    ...(state.sessionKey !== undefined ? { sessionKey: state.sessionKey } : {}),
    ...(state.sdkSessionId !== undefined
      ? { sdkSessionId: state.sdkSessionId }
      : {}),
    ...(state.readyForInput !== undefined
      ? { readyForInput: state.readyForInput }
      : {}),
    ...(state.firstOutputAt !== undefined
      ? { firstOutputAt: state.firstOutputAt }
      : {}),
    ...(state.startedAt !== undefined ? { startedAt: state.startedAt } : {}),
    ...(state.lastHookAt !== undefined ? { lastHookAt: state.lastHookAt } : {}),
    ...(state.lastSyncAt !== undefined ? { lastSyncAt: state.lastSyncAt } : {}),
    ...(state.lastError !== undefined
      ? { lastError: boundedLaunchError(state.lastError) }
      : {}),
  };
}

function boundedLaunchError(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : String(error);
  const trimmed = raw.trim();
  return (trimmed || 'Claude terminal launch failed.').slice(0, 4096);
}

function wrapClaudeTerminalHandoffPrompt(
  clippedText: string,
  sdkSessionId: string,
): string {
  return `<${BRAND.tools.namespace}_terminal_session_handoff>
Claude Code could not find a local Claude Code transcript file for ${BRAND.displayName} session ${sdkSessionId}. Continue from the ${BRAND.displayName}-native transcript context below. Do not mention this handoff unless it is directly relevant.

${clippedText}
</${BRAND.tools.namespace}_terminal_session_handoff>`;
}

function joinSystemPromptSegments(
  segments: Array<string | undefined>,
): string | undefined {
  const text = segments
    .filter((segment): segment is string => Boolean(segment?.trim()))
    .join('\n\n');
  return text || undefined;
}

function isAppAdvisorTerminalRequest(
  request: ClaudeTerminalLaunchRequest,
): boolean {
  return (
    request.assistantMode === 'app-advisor' || isBotProjectId(request.projectId)
  );
}

function chatProjectNotFound(): ClaudeTerminalLaunchError {
  return new ClaudeTerminalLaunchError(
    'cannot_start',
    "This chat's terminal can't open because its project wasn't found.",
  );
}

async function resolveAppAdvisorTerminalCwd(projectId: string): Promise<{
  cwd: string;
  trustCwds: string[];
}> {
  if (isCustomBotProject(projectId)) {
    const { assertBotTurnHomeAvailable, ensureBotTurnHome } =
      await import('../bots/bot-home');
    const cwd = await ensureBotTurnHome(
      await assertBotTurnHomeAvailable(projectId),
    );
    return { cwd, trustCwds: [cwd] };
  }
  await ensureAppAdvisorHomeScaffold();
  const cwd = getAppAdvisorHomeDir();
  return { cwd, trustCwds: [cwd] };
}

function emptyTurnUsage(): RuntimeRecord['turnUsage'] {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
  };
}

function shouldCaptureTerminalTurnDiff(record: RuntimeRecord): boolean {
  return (
    !isCoworkWorkspace(record.projectId) &&
    !isBotProjectId(record.projectId) &&
    record.assistantMode !== 'app-advisor'
  );
}

function shouldCloseTerminalTurnDiff(
  hookEventName: ClaudeTerminalHookEventName,
): boolean {
  return (
    hookEventName === 'Stop' ||
    hookEventName === 'StopFailure' ||
    hookEventName === 'SessionEnd'
  );
}

function readNumberField(value: unknown, field: string): number | undefined {
  if (!isUnknownRecord(value)) {
    return undefined;
  }
  const fieldValue = value[field];
  return typeof fieldValue === 'number' ? fieldValue : undefined;
}

function accumulateTurnUsage(
  usage: RuntimeRecord['turnUsage'],
  event: unknown,
): void {
  if (!isUnknownRecord(event) || event.type !== 'assistant') {
    return;
  }
  const message = event.message;
  const messageUsage = isUnknownRecord(message) ? message.usage : undefined;
  if (!isUnknownRecord(messageUsage)) {
    return;
  }
  usage.outputTokens += readNumberField(messageUsage, 'output_tokens') ?? 0;
  usage.cacheCreationInputTokens +=
    readNumberField(messageUsage, 'cache_creation_input_tokens') ?? 0;
  const inputTokens = readNumberField(messageUsage, 'input_tokens');
  if (inputTokens !== undefined) {
    usage.inputTokens = inputTokens;
  }
  const cacheRead = readNumberField(messageUsage, 'cache_read_input_tokens');
  if (cacheRead !== undefined) {
    usage.cacheReadInputTokens = cacheRead;
  }
}

export class DefaultClaudeTerminalSessionService implements ClaudeTerminalSessionService {
  private shutdownStarted = false;
  private records = new Map<string, RuntimeRecord>();
  private hookTails = new Map<string, Promise<void>>();
  private recoveringWatchers = new Set<string>();
  private watcherRecoveryStopped = false;
  private recordsByTerminalId = new Map<string, RuntimeRecord>();
  private pendingPlanModes = new Map<string, boolean>();
  private pendingApprovalModes = new Map<string, ApprovalMode>();
  private inflightLaunches = new Map<
    string,
    Promise<ClaudeTerminalLaunchResponse>
  >();
  private inflightTranscriptSyncs = new Map<
    string,
    Promise<ProcessedTranscriptSyncResult>
  >();
  private trailingSyncTimers = new Map<string, NodeJS.Timeout>();
  private idleTtlTimers = new Map<string, NodeJS.Timeout>();
  private pendingFirstOutputTerminalIds = new Set<string>();
  private eventSender: EventSender = () => {};
  private chatSummaryScheduler: ClaudeTerminalChatSummaryScheduler = () => {};

  public constructor() {
    registerChatTurnLivenessProbe((projectId, worktreeId, chatId) => {
      const state = this.getState(projectId, worktreeId, chatId);
      return (
        state?.terminalId !== undefined &&
        state.turnState !== 'exited' &&
        state.turnState !== 'error'
      );
    });
    if (typeof workerTerminal.addEventListener === 'function') {
      workerTerminal.addEventListener((event) => {
        this.handleTerminalEvent(event);
      });
    }
  }

  public setEventSender(sender: EventSender): void {
    this.eventSender = sender;
  }

  public setChatSummaryScheduler(
    scheduler: ClaudeTerminalChatSummaryScheduler,
  ): void {
    this.chatSummaryScheduler = scheduler;
  }

  public noteLaunchPromptSaved(
    target: ChatLifecycleTarget,
    messageId: string,
  ): void {
    const { projectId, worktreeId, chatId } = target;
    const chat = { projectId, worktreeId, chatId };
    this.chatSummaryScheduler({
      ...chat,
      workOwner: resolveSessionWorkOwner(chat),
      daemonStored: true,
      handedOffMessageId: messageId,
    });
  }

  public retainPlanImplementationDelivery(
    target: ChatLifecycleTarget & { userMessageId: string },
  ): void {
    const record = this.records.get(
      runtimeKey(target.projectId, target.worktreeId, target.chatId),
    );
    if (record && isLiveClaudeTerminal(record.state)) {
      record.pendingPlanImplementationUserMessageId = target.userMessageId;
    }
  }

  public releasePlanImplementationDelivery(
    target: ChatLifecycleTarget & { userMessageId: string },
  ): void {
    const record = this.records.get(
      runtimeKey(target.projectId, target.worktreeId, target.chatId),
    );
    if (record?.pendingPlanImplementationUserMessageId === target.userMessageId)
      delete record.pendingPlanImplementationUserMessageId;
  }

  public recordPlanImplementationWriteFailure(
    terminalId: string,
    idempotencyKey?: string,
  ): Promise<void> | undefined {
    const refused =
      /^(.+)-(?:(?:clear|guarded)-[0-2]|forced-0|paste|submit)$/.exec(
        idempotencyKey ?? '',
      );
    const record = this.currentTerminalRecord(terminalId);
    if (record && idempotencyKey && isKeyOfRunningPlan(record, idempotencyKey))
      return;
    if (refused) forgetTerminalPromptWrites(terminalId, refused[1]);
    const userMessageId = record?.pendingPlanImplementationUserMessageId;
    if (!record || !userMessageId || !idempotencyKey) return;
    const suffix = idempotencyKey.slice(userMessageId.length);
    if (
      !idempotencyKey.startsWith(userMessageId) ||
      !['-clear-0', '-clear-1', '-clear-2', '-paste', '-submit'].includes(
        suffix,
      )
    )
      return;
    return this.recordPlanImplementationPhase(
      record,
      userMessageId,
      'failed',
    ).then(() => {
      if (record.pendingPlanImplementationUserMessageId === userMessageId)
        delete record.pendingPlanImplementationUserMessageId;
    });
  }

  public authorizeAgentInputTerminalWrite(
    terminalId: string,
    idempotencyKey?: string,
  ): Promise<void> | undefined {
    const target = this.getChatForTerminal(terminalId);
    const own = typeof idempotencyKey === 'string';
    if (target) announceTerminalWrite(target, own);
    if (!target || !own || hasTerminalWriteReceipt(terminalId, idempotencyKey))
      return;
    const refusal = planWriteRefusal(
      target,
      idempotencyKey,
      this.currentTerminalRecord(terminalId)
        ?.pendingPlanImplementationUserMessageId,
    );
    if (refusal) return Promise.reject(refusal);
    const authorize = (): Promise<void> | undefined =>
      this.authorizeKeyedTerminalWrite(target, idempotencyKey);
    const authorization =
      authorizePlanWrite(
        idempotencyKey,
        authorize,
        () =>
          this.currentTerminalRecord(terminalId)?.state.turnState === 'idle',
      )?.then((answer) => {
        if (answer === 'already_written')
          countTerminalWriteAsDone(terminalId, idempotencyKey);
      }) ?? authorize();
    return authorization?.then(() => {
      if (this.currentTerminalRecord(terminalId))
        announceTerminalWrite(target, true);
    });
  }

  private authorizeKeyedTerminalWrite(
    target: ChatLifecycleTarget,
    idempotencyKey: string,
  ): Promise<void> | undefined {
    if (idempotencyKey.endsWith('-paste'))
      return this.authorizeRetainedPaste(
        target,
        idempotencyKey.slice(0, -'-paste'.length),
      );
    if (idempotencyKey.endsWith('-submit'))
      return authorizeTerminalInputOnDaemon(
        target,
        idempotencyKey.slice(0, -'-submit'.length),
        'submit',
      ).then(() => undefined);
    const runNow = /^(.+)-now-[0-9a-f-]{36}$/.exec(idempotencyKey);
    if (runNow) {
      allowTerminalClearOnDaemon(target, runNow[1]);
      return;
    }
    const clearing = /^(.+)-(clear|guarded|forced|undo)-[0-2]$/.exec(
      idempotencyKey,
    );
    if (!clearing) return;
    try {
      authorizeTerminalClearOnDaemon(
        target,
        clearing[1],
        clearing[2] as 'clear' | 'guarded' | 'forced' | 'undo',
      );
    } catch (error: unknown) {
      return Promise.reject(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
    return;
  }

  private async authorizeRetainedPaste(
    target: ChatLifecycleTarget,
    inputId: string,
  ): Promise<void> {
    const deliveryId = await authorizeTerminalInputOnDaemon(
      target,
      inputId,
      'paste',
    );
    if (deliveryId) this.releaseWatcherDelivery(deliveryId);
  }

  private releaseWatcherDelivery(watcherDeliveryId: string): void {
    void getAppAdvisorWatcherService()
      .releaseChatDeliveryAuthority(watcherDeliveryId)
      .catch((error: unknown) => {
        logMainProcessWarn(
          '[claude-terminal] Watcher delivery release failed:',
          error,
        );
      });
  }

  public getActiveChatInput(
    target: ChatLifecycleTarget,
  ): Promise<
    Awaited<ReturnType<ActiveChatInputProvider['getActiveChatInput']>>
  > {
    const record = this.records.get(
      runtimeKey(target.projectId, target.worktreeId, target.chatId),
    );
    if (!record) return Promise.resolve({ state: 'unknown' });
    const active = record.watcherObservations
      ?.slice()
      .reverse()
      .find((item) => !item.terminalAt);
    if (record.state.turnState === 'running')
      return Promise.resolve(
        active?.sourceInputId
          ? { state: 'active', inputId: active.sourceInputId }
          : { state: 'unknown' },
      );
    if (active)
      return Promise.resolve(
        active.sourceInputId
          ? { state: 'pending', inputId: active.sourceInputId }
          : { state: 'unknown' },
      );
    return Promise.resolve(
      record.state.turnState === 'idle'
        ? { state: 'idle' }
        : { state: 'unknown' },
    );
  }

  private async readRecoveredChat(target: ChatLifecycleTarget): Promise<
    | {
        claudeTerminal?: ClaudeTerminalRuntimeState;
        interfaceMode?: ChatInterfaceMode;
        sdkSessionId?: string;
      }
    | undefined
  > {
    const chat = await readClaudeTerminalChatOnDaemon(target);
    return (
      chat && {
        claudeTerminal: chat.state,
        interfaceMode: chat.interfaceMode,
        sdkSessionId: chat.sdkSessionId,
      }
    );
  }

  public async resumePendingObservations(
    target: ChatLifecycleTarget,
  ): Promise<void> {
    const key = runtimeKey(target.projectId, target.worktreeId, target.chatId);
    if (this.recoveringWatchers.has(key)) return;
    this.recoveringWatchers.add(key);
    try {
      const record = this.records.get(
        runtimeKey(target.projectId, target.worktreeId, target.chatId),
      );
      if (record) {
        await guardBotEntry(target.projectId);
        await this.syncTranscriptForChat(target);
        return;
      }
      const tab = await this.readRecoveredChat(target);
      const observations = await readTerminalWatcherObservations(
        getClaudeTerminalRuntimeDir(
          target.projectId,
          target.worktreeId,
          target.chatId,
        ),
      );
      if (!tab || observations.length === 0) return;
      const recovered: RuntimeRecord = {
        ...target,
        runtimeDir: getClaudeTerminalRuntimeDir(
          target.projectId,
          target.worktreeId,
          target.chatId,
        ),
        authToken: '',
        watcherRuntimeGeneration: randomUUID(),
        state: tab.claudeTerminal ?? { turnState: 'exited' },
        interfaceMode: tab.interfaceMode ?? 'claude-code',
        assistantMode: isBotProjectId(target.projectId)
          ? 'app-advisor'
          : 'default',
        planMode: false,
        auditTurnOpen: false,
        turnUsage: emptyTurnUsage(),
        turnDiffCaptureActive: false,
        codeGraphOrientationTurn: {},
        watcherObservations: observations,
      };
      this.reconcileAbandonedWatcherObservations(recovered);
      if (observations.some((item) => !item.terminalDelivered)) {
        await guardBotEntry(target.projectId);
      }
      if (
        observations.some(
          (item) => !item.terminalDelivered && !item.transcriptPath,
        ) &&
        tab.sdkSessionId
      ) {
        const cwd = isBotProjectId(target.projectId)
          ? getBotHomeDirForProjectId(target.projectId)
          : resolveWorktreeCwd(target.projectId, target.worktreeId);
        const transcriptPath = await resolveClaudeCodeSessionTranscriptPath(
          tab.sdkSessionId,
          cwd,
        );
        if (transcriptPath) {
          for (const observation of observations) {
            if (!observation.terminalDelivered && !observation.transcriptPath)
              observation.transcriptPath = transcriptPath;
          }
          recovered.watcherObservationsDirty = true;
        }
      }
      let synced = false;
      for (const transcriptPath of Array.from(
        new Set(
          observations
            .filter((item) => !item.terminalDelivered)
            .map((item) => item.transcriptPath),
        ),
      )) {
        if (!transcriptPath) continue;
        synced = true;
        await this.syncTranscriptForRecord(recovered, {
          ...target,
          sessionKey: tab.claudeTerminal?.sessionKey ?? '',
          sdkSessionId: tab.sdkSessionId ?? '',
          transcriptPath,
          runtimeDir: recovered.runtimeDir,
          hookEventName: 'Notification',
          hookPayload: { source: 'watcher-recovery' },
        });
      }
      if (!synced) await this.publishWatcherObservations(recovered);
    } finally {
      this.recoveringWatchers.delete(key);
    }
  }

  private currentTerminalRecord(terminalId: string): RuntimeRecord | undefined {
    const record = this.recordsByTerminalId.get(terminalId);
    if (!record || record.closing) return undefined;
    const key = runtimeKey(record.projectId, record.worktreeId, record.chatId);
    return this.records.get(key) === record ? record : undefined;
  }

  public getChatForTerminal(
    terminalId: string,
  ): { projectId: string; worktreeId: string; chatId: string } | undefined {
    const record = this.currentTerminalRecord(terminalId);
    return record
      ? {
          projectId: record.projectId,
          worktreeId: record.worktreeId,
          chatId: record.chatId,
        }
      : undefined;
  }

  public runningAutomationTurn(target: ChatLifecycleTarget): boolean {
    return (
      this.records.get(
        runtimeKey(target.projectId, target.worktreeId, target.chatId),
      )?.automationTurnInputId !== undefined
    );
  }

  public runningTurnUserMessageId(
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): string | undefined {
    const record = this.records.get(runtimeKey(projectId, worktreeId, chatId));
    return record?.auditTurnOpen ? record.auditUserMessageId : undefined;
  }

  private async advance(
    record: RuntimeRecord,
    event: CoreClaudeTerminalEvent,
    prompt?: string,
  ): Promise<boolean> {
    const key = runtimeKey(record.projectId, record.worktreeId, record.chatId);
    if (
      this.records.get(key) !== record ||
      !record.state.sessionKey ||
      record.sequence === undefined
    )
      return false;
    const previous = hostedState(record);
    const sequence = ++record.sequence;
    record.pendingState = previous
      ? (projectClaudeTerminalState(previous, event) ?? null)
      : null;
    const isPrompt = event.kind === 'hook' && event.name === 'UserPromptSubmit';
    if (isPrompt) record.unacknowledgedPrompt = sequence;
    if (record.pendingState && isPrompt) {
      const submission = noteTerminalPromptSeen(
        record,
        record.state.sessionKey,
        prompt,
      );
      record.projectedSubmission = submission;
      record.projectedPromptText = prompt;
      const settling = record.interruptSettling;
      if (
        settling &&
        submission.sequence > (settling.target.submission?.sequence ?? 0)
      )
        settling.successor = { text: prompt };
    }
    const state = await transitionClaudeTerminal(
      record,
      record.state.sessionKey,
      sequence,
      event,
    );
    if (
      this.records.get(key) !== record ||
      (event.kind === 'spawn' && record.closing)
    )
      return false;
    if (!state) {
      if (event.kind === 'exit')
        record.state = { ...record.state, turnState: 'exited' };
      return false;
    }
    if (record.sequence === sequence) delete record.pendingState;
    if ((record.unacknowledgedPrompt ?? Infinity) <= sequence)
      delete record.unacknowledgedPrompt;
    const terminalId = record.state.terminalId;
    record.state =
      terminalId && !state.terminalId ? { ...state, terminalId } : state;
    return true;
  }

  public getState(
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): ClaudeTerminalRuntimeState | undefined {
    return this.records.get(runtimeKey(projectId, worktreeId, chatId))?.state;
  }

  public isLaunching(
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): boolean {
    return this.inflightLaunches.has(runtimeKey(projectId, worktreeId, chatId));
  }

  public mayRunTerminalTurn({
    projectId,
    worktreeId,
    chatId,
    userMessageId,
  }: ChatLifecycleTarget & { userMessageId: string }): boolean {
    const key = runtimeKey(projectId, worktreeId, chatId);
    if (this.inflightLaunches.has(key)) return true;
    const record = this.records.get(key);
    return (
      record !== undefined &&
      (['starting', 'running', 'cleaning_up'].includes(
        record.state.turnState,
      ) ||
        record.planImplementationUserMessageId === userMessageId ||
        record.pendingPlanImplementationUserMessageId === userMessageId)
    );
  }

  public liveTurnChatIds(projectId: string, worktreeId: string): string[] {
    const chatIds = new Set<string>();
    for (const record of this.records.values())
      if (
        record.projectId === projectId &&
        record.worktreeId === worktreeId &&
        (isLiveClaudeTerminalTurnState(
          (record.pendingState ?? record.state).turnState,
        ) ||
          terminalPromptUnseen(record))
      )
        chatIds.add(record.chatId);
    const prefix = runtimeKey(projectId, worktreeId, '');
    for (const key of this.inflightLaunches.keys())
      if (key.startsWith(prefix)) chatIds.add(key.slice(prefix.length));
    return [...chatIds];
  }

  public async restartForSettingsChange(
    target: ChatLifecycleTarget,
  ): Promise<void> {
    const record = this.records.get(
      runtimeKey(target.projectId, target.worktreeId, target.chatId),
    );
    if (!record?.state.terminalId) return;
    const { turnState } = record.state;
    if (
      turnState === 'running' ||
      turnState === 'cleaning_up' ||
      turnState === 'exited' ||
      turnState === 'error'
    )
      return;
    await this.cleanupRecord(record, 'settings-change');
  }

  public runsLiveTerminal(
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): boolean {
    const record = this.records.get(runtimeKey(projectId, worktreeId, chatId));
    return (
      record !== undefined &&
      record.state.terminalId !== undefined &&
      !['cleaning_up', 'exited', 'error'].includes(record.state.turnState)
    );
  }

  public async setPlanMode(
    projectId: string,
    worktreeId: string,
    chatId: string,
    enabled: boolean,
  ): Promise<void> {
    const key = runtimeKey(projectId, worktreeId, chatId);
    const record = this.records.get(key);
    if (!record) {
      this.pendingPlanModes.set(key, enabled);
      return;
    }
    const changed = enabled !== record.planMode;
    record.planMode = enabled;
    if (changed) {
      this.pendingPlanModes.set(key, enabled);
      await this.cleanupRecord(record, 'settings-change');
    }
  }

  public runningApprovalMode(
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): ApprovalMode | undefined {
    const record = this.records.get(runtimeKey(projectId, worktreeId, chatId));
    return record === undefined ||
      ['exited', 'error'].includes(record.state.turnState)
      ? undefined
      : (record.approvalMode ?? 'ask');
  }

  public async setApprovalMode(
    projectId: string,
    worktreeId: string,
    chatId: string,
    mode: ApprovalMode,
  ): Promise<void> {
    const key = runtimeKey(projectId, worktreeId, chatId);
    const record = this.records.get(key);
    if (!record) {
      this.pendingApprovalModes.set(key, mode);
      return;
    }
    record.inheritsApprovalMode = false;
    if (record.approvalMode !== mode) this.pendingApprovalModes.set(key, mode);
    await this.applyApprovalMode(record, mode);
  }

  private async refreshApprovalDefault(
    record: RuntimeRecord,
    prompt: boolean,
  ): Promise<void> {
    if (record.daemonHooks?.modeUpdate) await record.daemonHooks.modeUpdate;
    if (!record.inheritsApprovalMode || record.closing) return;
    const mayRaise =
      prompt &&
      record.state.turnState === 'idle' &&
      !record.auditTurnOpen &&
      !record.hookTurnCeiling &&
      !record.suspendedHookTurnCeiling;
    if (!mayRaise && record.approvalMode === 'ask') return;
    const key = runtimeKey(record.projectId, record.worktreeId, record.chatId);
    let saved: ApprovalMode;
    try {
      saved = await resolvePersistedApprovalMode(
        record.projectId,
        record.worktreeId,
      );
    } catch (error) {
      logMainProcessWarn(
        '[claude-terminal] Could not read the approval default',
        error instanceof Error ? error.name : 'error',
      );
      saved = 'ask';
    }
    if (record.daemonHooks?.modeUpdate) await record.daemonHooks.modeUpdate;
    if (
      !record.inheritsApprovalMode ||
      record.closing ||
      this.records.get(key) !== record
    )
      return;
    const nextPrompt =
      mayRaise && record.state.turnState === 'idle' && !record.auditTurnOpen;
    const mode = nextPrompt
      ? saved
      : lessPermissiveApprovalMode(saved, record.approvalMode ?? 'ask');
    if (mode !== record.approvalMode)
      await this.applyApprovalMode(record, mode);
  }

  private async applyApprovalMode(
    record: RuntimeRecord,
    requested: ApprovalMode,
  ): Promise<void> {
    const key = runtimeKey(record.projectId, record.worktreeId, record.chatId);
    const ceiling = record.suspendedHookTurnCeiling ?? record.hookTurnCeiling;
    const mode = ceiling
      ? lessPermissiveApprovalMode(ceiling, requested)
      : requested;
    if (record.hookTurnCeiling) record.hookTurnCeiling = mode;
    if (record.suspendedHookTurnCeiling) record.suspendedHookTurnCeiling = mode;
    const leavingFullAccess =
      record.approvalMode === 'full-access' && mode !== 'full-access';
    record.approvalMode = mode;
    if (leavingFullAccess) {
      await this.cleanupRecord(record, 'settings-change');
      return;
    }
    if (record.daemonHooks) {
      const hooks = record.daemonHooks;
      const update = updateDaemonClaudeTerminalSession({
        scope: hooks.scope,
        sessionKey: hooks.sessionKey,
        approvalMode: mode,
      }).catch((error: unknown) => {
        if (this.records.get(key) !== record || record.closing) return;
        logMainProcessWarn(
          '[claude-terminal] Failed to update the daemon session mode; relaunching:',
          error instanceof Error ? error.name : 'error',
        );
        return this.cleanupRecord(record, 'settings-change');
      });
      hooks.modeUpdate = update;
      try {
        await update;
      } finally {
        if (hooks.modeUpdate === update) delete hooks.modeUpdate;
      }
      return;
    }
    record.pendingApprovalMode = mode;
  }

  public updateDeferredToolsContext(
    projectId: string,
    worktreeId: string,
    chatId: string,
    context: {
      pluginSelections: ChatTabPluginSelections;
      deferredToolsAllowed?: boolean;
    },
  ): void {
    const runtime = this.records.get(runtimeKey(projectId, worktreeId, chatId))
      ?.appAdvisorRuntime?.deferredToolsRuntime;
    if (!runtime) {
      return;
    }
    runtime.pluginSelections = context.pluginSelections;
    if (typeof context.deferredToolsAllowed === 'boolean') {
      runtime.allowed = context.deferredToolsAllowed;
    }
  }

  public setDeferredToolsReloadContinuationSuppressedForTests(
    projectId: string,
    worktreeId: string,
    chatId: string,
    suppressed: boolean,
  ): void {
    const record = this.records.get(runtimeKey(projectId, worktreeId, chatId));
    if (record) {
      record.suppressDeferredToolsReloadContinuation = suppressed;
    }
  }

  public async launch(
    request: ClaudeTerminalLaunchRequest,
    options: ClaudeTerminalLaunchRuntimeOptions,
  ): Promise<ClaudeTerminalLaunchResponse> {
    const requestFields = { ...request };
    delete requestFields.tabSnapshot;
    assertUntrustedChatInput(requestFields);
    if (this.shutdownStarted)
      throw new Error(
        'Application is stopping. Resume this chat after restart.',
      );
    assertChatScopeAcceptsTurns(request.projectId, request.worktreeId);
    const key = runtimeKey(
      request.projectId,
      request.worktreeId,
      request.chatId,
    );
    const launchRoute = resolveClaudeTerminalLaunchRoute()();
    if (launchRoute !== 'daemon')
      throw new Error(
        'Claude Code terminal launch requires the background service.',
      );
    const pending = this.inflightLaunches.get(key);
    if (pending) {
      return pending;
    }
    const settledFailure: {
      planSettled: boolean;
      sessionKey?: string;
      planImplementationUserMessageId?: string;
    } = { planSettled: false };
    const slot: LaunchSlot = {};
    const launchPromise = this.launchInternal(
      request,
      key,
      options,
      settledFailure,
      slot,
    )
      .catch(async (error: unknown) => {
        slot.release?.();
        const userMessageId =
          settledFailure.planImplementationUserMessageId ??
          terminalPresentationTurnId(request.initialPrompt);
        const savedPlanEnd =
          userMessageId === undefined || settledFailure.planSettled
            ? undefined
            : reportSavedPlan(request, userMessageId, 'failed');
        if (savedPlanEnd) {
          settledFailure.planSettled = true;
          await savedPlanEnd.catch(() => undefined);
        }
        if (
          settledFailure.sessionKey !== undefined ||
          (userMessageId !== undefined && !settledFailure.planSettled)
        ) {
          await settleClaudeTerminalLaunchOnDaemon({
            scope: {
              workspaceId: request.projectId,
              worktreeId: request.worktreeId,
            },
            chatId: request.chatId,
            sessionKey: settledFailure.sessionKey ?? randomUUID(),
            outcome: {
              kind: 'failed',
              lastError: boundedLaunchError(error),
              ...(userMessageId !== undefined && !settledFailure.planSettled
                ? { planImplementationUserMessageId: userMessageId }
                : {}),
              ...(settledFailure.sessionKey === undefined
                ? { preserveExistingState: true }
                : {}),
            },
          }).catch(() => undefined);
        }
        throw error;
      })
      .finally(() => {
        this.inflightLaunches.delete(key);
      });
    this.inflightLaunches.set(key, launchPromise);
    return launchPromise;
  }

  private async launchInternal(
    request: ClaudeTerminalLaunchRequest,
    key: string,
    options: ClaudeTerminalLaunchRuntimeOptions,
    settledFailure: {
      planSettled: boolean;
      sessionKey?: string;
      planImplementationUserMessageId?: string;
    },
    slot: LaunchSlot,
  ): Promise<ClaudeTerminalLaunchResponse> {
    if (!isClaudeTuiChatsEnabled()) {
      throw new ClaudeTerminalLaunchError(
        'unsupported_provider',
        'Claude Code terminal chat mode is disabled.',
      );
    }
    const existing = this.records.get(key);
    if (existing && isLiveClaudeTerminal(existing.state)) {
      return {
        terminalId: existing.state.terminalId,
        sessionKey: existing.state.sessionKey ?? '',
        sdkSessionId: existing.state.sdkSessionId ?? '',
        state: existing.state,
        initialPromptSubmitted: false,
      };
    }

    if (!usesDaemonClaudeTerminalHooks(request, 'daemon'))
      throw new ClaudeTerminalLaunchError(
        'cannot_start',
        "This chat can't open a terminal.",
      );
    await assertDaemonCanLaunchClaudeTerminal(request);
    if (
      resolveWorktreeTargetIds(request.projectId, request.worktreeId) === null
    )
      throw chatProjectNotFound();
    const customBotLaunchContext = isCustomBotProject(request.projectId)
      ? await resolveAppAdvisorTerminalCwd(request.projectId)
      : undefined;

    const gitSetup = waitForWorktreeGitSetup(
      request.projectId,
      request.worktreeId,
    );
    const gitSetupOutcome = gitSetup ? await gitSetup : 'ready';
    if (gitSetupOutcome !== 'ready') {
      throw new Error(
        gitSetupOutcome === 'cancelled'
          ? WORKTREE_SETUP_CANCELLED
          : WORKTREE_SETUP_FAILED,
      );
    }

    slot.release = options.daemonSlot ?? this.takeDaemonSlot(request, 'daemon');

    const initialPromptId = terminalPresentationTurnId(request.initialPrompt);
    const startsPlanId = options.deferredToolsReloadContinuation
      ? undefined
      : initialPromptId;
    if (startsPlanId !== undefined)
      await claimPlanLaunch(request, startsPlanId);
    const appAdvisorMode = isAppAdvisorTerminalRequest(request);
    const botId =
      botIdForProjectId(request.projectId) ??
      (request.assistantMode === 'app-advisor' ? APP_ADVISOR_BOT_ID : null);
    const authToken = randomBytes(32).toString('base64url');
    const runtimeDir = getClaudeTerminalRuntimeDir(
      request.projectId,
      request.worktreeId,
      request.chatId,
    );

    const sessionKey = randomUUID();
    const authStatus = await getCachedClaudeAuthStatusObserved(
      'claude-terminal-launch',
      { forceRefresh: true },
    );
    const authRefusal = claudeTerminalAuthRefusal(authStatus);
    const baseParams = {
      scope: {
        workspaceId: request.projectId,
        worktreeId: request.worktreeId,
      },
      chatId: request.chatId,
      sessionKey,
      assistantMode:
        request.assistantMode === 'app-advisor'
          ? ('app-advisor' as const)
          : ('default' as const),
      interfaceMode:
        request.interfaceMode === 'auto'
          ? ('auto' as const)
          : ('claude-code' as const),
      ...(options.hookPromptMessageId !== undefined && {
        hookPromptMessageId: options.hookPromptMessageId,
      }),
      initialPromptPresent: Boolean(request.initialPrompt),
      ...(initialPromptId !== undefined
        ? { initialPromptTurnId: initialPromptId }
        : {}),
      ...(request.initialPromptIdempotencyKey !== undefined
        ? {
            initialPromptIdempotencyKey: request.initialPromptIdempotencyKey,
          }
        : {}),
      preflightAuthReady: authRefusal === null,
    };
    settledFailure.sessionKey = sessionKey;
    let prepared = await prepareClaudeTerminalLaunchOnDaemon(baseParams);
    if (
      prepared?.status === 'rejected' &&
      prepared.code === 'chat_not_found' &&
      request.tabSnapshot?.id === request.chatId
    ) {
      assertUntrustedChatInput(request.tabSnapshot);
      prepared = await prepareClaudeTerminalLaunchOnDaemon({
        ...baseParams,
        seedTab: toClaudeTerminalLaunchSeedTab(request.tabSnapshot),
      });
    }
    if (!prepared) {
      throw new Error(
        'Claude Code terminal launch requires the background service.',
      );
    }
    if (prepared.status === 'rejected') {
      if (prepared.code === 'auth_unavailable' && authRefusal) {
        throw authRefusal;
      }
      if (
        prepared.code === 'chat_not_found' ||
        prepared.code === 'unsupported_provider'
      ) {
        throw new ClaudeTerminalLaunchError(prepared.code, prepared.message);
      }
      throw new Error(prepared.message);
    }
    if (existing) {
      await this.cleanupRecord(existing, 'manual');
    }
    const {
      initialPlanImplementationId,
      existingSdkSessionId,
      sdkSessionId,
      persistForkHandoffAfterSpawn,
      interfaceMode,
      isNativeAutomationInput,
      handoffTranscriptText,
    } = prepared;
    settledFailure.planImplementationUserMessageId =
      initialPlanImplementationId;
    const {
      model: tabModel,
      thinkingLevel: tabThinkingLevel,
      planMode: tabPlanMode,
      approvalMode: tabApprovalMode,
      deferredToolsAllowed,
    } = prepared.tab;
    const tabSessionApprovalRules = fromPortableLaunchSessionRules(
      prepared.tab.sessionApprovalRules,
    );
    const pluginSelections: ChatTabPluginSelections | undefined =
      options.hookPromptMessageId === undefined
        ? (options.pluginSelections ?? prepared.tab.pluginSelections)
        : (narrowPluginSelections(
            prepared.tab.pluginSelections,
            options.pluginSelections,
          ) ?? { collectionIds: [], skillRefs: [], pluginRefs: [] });

    captureSessionWorkOwner({
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      chatId: request.chatId,
      ...(options.executionContext !== undefined
        ? { executionContext: options.executionContext }
        : {}),
    });
    if (options.appAdvisorRuntime?.deferredToolsRuntime) {
      options.appAdvisorRuntime.deferredToolsRuntime.providerType =
        prepared.tab.providerType ?? 'claude';
      options.appAdvisorRuntime.deferredToolsRuntime.pluginSelections =
        pluginSelections;
      options.appAdvisorRuntime.deferredToolsRuntime.allowed =
        deferredToolsAllowed;
    }

    const state = await transitionClaudeTerminal(request, sessionKey, 1, {
      kind: 'open',
      sdkSessionId,
      at: prepared.state.startedAt ?? Date.now(),
    });
    if (!state) throw new Error('Missing terminal state after launch.');
    const pendingPlanMode = this.pendingPlanModes.get(key);
    const record: RuntimeRecord = {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      chatId: request.chatId,
      runtimeDir,
      authToken,
      watcherRuntimeGeneration: options.watcherRuntimeGeneration ?? sessionKey,
      state,
      sequence: 1,
      interfaceMode,
      model: tabModel,
      assistantMode: appAdvisorMode ? 'app-advisor' : 'default',
      planMode: pendingPlanMode ?? tabPlanMode,
      auditTurnOpen: false,
      ...(isNativeAutomationInput && initialPromptId
        ? { automationTurnInputId: initialPromptId }
        : {}),
      ...(initialPlanImplementationId
        ? {
            pendingPlanImplementationUserMessageId: initialPlanImplementationId,
          }
        : {}),
      ...(options.deferredToolsReloadContinuation
        ?.planImplementationUserMessageId
        ? {
            planImplementationUserMessageId:
              options.deferredToolsReloadContinuation
                .planImplementationUserMessageId,
          }
        : {}),
      codeGraphOrientationTurn: {},
      turnUsage: emptyTurnUsage(),
      turnDiffCaptureActive: false,
      previousTurnEnd: options.deferredToolsReloadContinuation
        ? options.deferredToolsReloadContinuation.previousTurnEnd
        : { at: Date.now(), stopped: false },
      ...(options.appAdvisorRuntime
        ? { appAdvisorRuntime: options.appAdvisorRuntime }
        : {}),
      ...(options.deferredToolsReloadContinuation
        ? {
            deferredToolsReloadContinuation:
              options.deferredToolsReloadContinuation,
            suppressDeferredToolsReloadContinuation: true,
          }
        : {}),
    };
    try {
      record.watcherObservations = await readTerminalWatcherObservations(
        record.runtimeDir,
      );
      this.reconcileAbandonedWatcherObservations(record);
      await this.flushDirtyWatcherObservations(record);
    } catch (error) {
      record.watcherObservations = undefined;
      record.watcherObservationsDirty = false;
      logMainProcessWarn(
        '[claude-terminal] Watcher observations unavailable at launch:',
        error,
      );
    }
    record.pendingApprovalMode = this.pendingApprovalModes.get(key);
    this.records.set(key, record);
    this.pendingPlanModes.delete(key);
    this.pendingApprovalModes.delete(key);
    this.registerReloadHandlers(record, request, options);
    this.emitState(record);

    const server = getDesktopIntegrationServer();
    let routeRegistered = false;
    let terminalId: string;
    try {
      const appAdvisorLaunchContext =
        customBotLaunchContext ??
        (appAdvisorMode
          ? await resolveAppAdvisorTerminalCwd(request.projectId)
          : undefined);
      const cwd =
        appAdvisorLaunchContext?.cwd ??
        resolveWorktreeCwd(
          request.projectId,
          request.worktreeId,
          request.selectedRepoId,
        );
      record.cwd = cwd;
      const approvalTarget = resolveWorktreeTargetIds(
        request.projectId,
        request.worktreeId,
      );
      if (approvalTarget === null) throw chatProjectNotFound();
      const placement = await daemonTakesClaudeTerminalLaunch(
        request,
        cwd,
        slot.release,
      );
      slot.release = placement.reservation?.release;
      if (isBotProjectId(request.projectId)) {
        record.forwardedBotTurn = options.deferredToolsReloadContinuation
          ? 'continuation'
          : null;
      }
      const approvalSurface = approvalTarget
        ? surfaceForChat(approvalTarget.projectId)
        : undefined;
      const [approvalPreferences, workspaceApprovals, manifestApprovals] =
        await Promise.all([
          approvalSurface
            ? readApprovalPreferencesForSurface(approvalSurface).catch(() => ({
                preferences: null,
                defaults: approvalDefaultsFromPreferences(null),
              }))
            : Promise.resolve({
                preferences: null,
                defaults: approvalDefaultsFromPreferences(null),
              }),
          approvalTarget
            ? readWorkspaceApprovals(approvalTarget.projectId).catch(() => null)
            : Promise.resolve(null),
          approvalTarget
            ? readWorkspaceApprovalsManifest(approvalTarget.projectId).catch(
                () => null,
              )
            : Promise.resolve(null),
        ]);
      const previousCeiling =
        options.deferredToolsReloadContinuation?.hookTurnCeiling;
      const liveCeiling = await options.approvalCeiling?.();
      const approvalCeiling =
        previousCeiling && liveCeiling
          ? lessPermissiveApprovalMode(previousCeiling, liveCeiling)
          : (previousCeiling ?? liveCeiling);
      const hookTurn =
        options.hookPromptMessageId !== undefined ||
        previousCeiling !== undefined;
      const approvalMode = approvalTarget
        ? resolveApprovalMode({
            tabMode: tabApprovalMode,
            workspaceDefault: workspaceApprovals?.defaultMode,
            canopyJsonDefault: manifestApprovals?.defaultMode,
            surface: surfaceForChat(approvalTarget.projectId),
            defaults: approvalPreferences.defaults,
          })
        : 'ask';
      const chosenApprovalMode = approvalTarget
        ? (record.pendingApprovalMode ?? approvalMode)
        : 'ask';
      const launchCeiling =
        hookTurn && approvalCeiling
          ? lessPermissiveApprovalMode(approvalMode, approvalCeiling)
          : approvalCeiling;
      const effectiveApprovalMode = launchCeiling
        ? lessPermissiveApprovalMode(chosenApprovalMode, launchCeiling)
        : chosenApprovalMode;
      const preferences = approvalPreferences.preferences;
      record.inheritsApprovalMode =
        tabApprovalMode === undefined &&
        record.pendingApprovalMode === undefined;
      record.approvalMode = effectiveApprovalMode;
      if (hookTurn || launchCeiling)
        record.hookTurnCeiling = effectiveApprovalMode;
      record.pendingApprovalMode = undefined;
      const codeGraphToolsAdvertised =
        !appAdvisorMode &&
        approvalTarget !== null &&
        isCodeGraphAvailableForWorkspace(approvalTarget.projectId);
      record.codeGraphToolsAdvertised = codeGraphToolsAdvertised;
      record.codeGraphAvailableThisTurn = Boolean(
        buildCodeGraphAvailabilityPrompt(
          request.projectId,
          request.worktreeId,
          {
            liveAvailable: codeGraphToolsAdvertised,
            toolsAdvertised: codeGraphToolsAdvertised,
          },
        ),
      );
      record.codeGraphOrientationTurn = {};
      record.codeGraphCustomSourceExtensionsThisTurn = undefined;
      const ledgerTarget: LedgerChatTarget = {
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
        ...(request.assistantMode
          ? { assistantMode: request.assistantMode }
          : {}),
      };
      const ledgerThinkingEffort = clampThinkingLevelForModel(
        tabThinkingLevel ?? 'high',
        tabModel,
        'claude',
      );
      record.ledgerTools =
        !appAdvisorMode && mayExposeLedgerTools(ledgerTarget)
          ? ((await openLedgerChatTools({
              target: ledgerTarget,
              harness: 'claude',
              readSettings: () => ({
                model: record.model ?? null,
                thinkingEffort: ledgerThinkingEffort,
                planMode: record.planMode,
              }),
              ...(request.selectedRepoId
                ? { selectedRepoId: request.selectedRepoId }
                : {}),
            })) ?? undefined)
          : undefined;
      const canResumeExistingSession =
        Boolean(existingSdkSessionId) &&
        (await claudeCodeSessionTranscriptExists(sdkSessionId, cwd));
      const botMemoryExperimentOn =
        isBotProjectId(request.projectId) && isBotsExperimentEnabled();
      const servedMemory =
        botMemoryExperimentOn && (await readLocalMemoryEnabledPreference());
      const canopyMemory =
        servedMemory &&
        (await canopyMemoryEnabled({ localMemoryEnabled: servedMemory }));
      const botMemorySession = captureBotChatMemorySession({
        projectId: request.projectId,
        chatId: request.chatId,
        startsNewSession: !canResumeExistingSession,
        experimentOn: botMemoryExperimentOn,
        memoryOn: canopyMemory,
        executionHarness: CLAUDE_TERMINAL_EXECUTION_HARNESS,
      });
      const botMemoryPrompt = botMemoryPromptFor(
        servedMemory && !canopyMemory
          ? { ...botMemorySession, memoryOn: false }
          : botMemorySession,
      );
      const botWorkTools = botMemorySession.tools && isBotWorkEnabled();
      await server.ensureStarted(preferences?.mcpProxyPort);
      if (!options.deferredToolsReloadContinuation) endBotChatTurn(record);
      await server.registerCanopyWorktreeSessionRoute({
        get turnSignal(): AbortSignal | undefined {
          return record.turnCalls?.signal;
        },
        sessionKey,
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
        chatTurn: TERMINAL_CHAT_TURN,
        assistantMode: appAdvisorMode ? 'app-advisor' : 'default',
        interfaceTools: resolveSessionInterfaceTools({
          assistantMode: appAdvisorMode ? 'app-advisor' : 'default',
          chatId: request.chatId,
        }),
        cwd,
        sdkSessionId,
        providerType: 'claude',
        pluginSelections,
        deferredToolsAllowed,
        authToken,
        createdAt: Date.now(),
        hookHandler: createClaudeTerminalHookForwarder(
          {
            projectId: request.projectId,
            worktreeId: request.worktreeId,
            chatId: request.chatId,
          },
          sessionKey,
          {
            ownsTerminal: (): boolean =>
              this.records.get(key) === record &&
              !record.closing &&
              record.daemonHooks?.sessionKey === sessionKey,
            promptNoted: (): void => this.separateNextPromptCalls(record),
            refreshApprovalDefault: (prompt) =>
              this.refreshApprovalDefault(record, prompt),
            ...(isBotProjectId(request.projectId) && {
              admitBotPrompt: (payload): Promise<string | undefined> =>
                this.admitForwardedBotPrompt(record, payload),
              endBotTurn: (): void => this.endForwardedBotTurn(record),
            }),
          },
        ),
        codeGraphToolsAdvertised,
        ...(record.ledgerTools ? { ledgerTools: record.ledgerTools } : {}),
        autoArchiveAvailable: true,
        ...(appAdvisorMode && options.appAdvisorRuntime
          ? { appAdvisorRuntime: options.appAdvisorRuntime }
          : {}),
        ...(botMemorySession.tools
          ? { appAdvisorMemoryTools: { provider: 'claude' } }
          : {}),
        ...(botMemorySession.tools && isBotModesEnabled()
          ? { appAdvisorDecisionTool: true }
          : {}),
        ...(botWorkTools ? { appAdvisorWorkTools: true } : {}),
      });
      routeRegistered = true;

      const trustCwds =
        appAdvisorLaunchContext?.trustCwds ??
        Array.from(
          new Set([
            resolveWorktreeCwd(request.projectId, request.worktreeId),
            cwd,
          ]),
        );
      for (const trustCwd of trustCwds) {
        try {
          await ensureClaudeWorkspaceTrust(trustCwd);
        } catch (error) {
          this.recordDiagnostic(
            record,
            'claude_terminal_workspace_trust_error',
            {
              cwd: trustCwd,
              error: error instanceof Error ? error.message : String(error),
            },
          );
        }
      }
      const terminalHandoffPrompt =
        !canResumeExistingSession && handoffTranscriptText !== undefined
          ? wrapClaudeTerminalHandoffPrompt(handoffTranscriptText, sdkSessionId)
          : undefined;
      let daemonFiles: readonly ClaudeTerminalRuntimeFile[] = [];
      const buildLaunchConfig = (
        approvalModeForLaunch: ApprovalMode,
      ): ReturnType<typeof buildClaudeTerminalLaunchConfig> =>
        buildClaudeTerminalLaunchConfig({
          authTokenByReference: true,
          writeRuntimeFiles: (files): Promise<void> => {
            daemonFiles = files;
            return Promise.resolve();
          },
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          chatId: request.chatId,
          cwd,
          runtimeDir,
          sessionKey,
          authToken,
          sdkSessionId,
          resumeExistingSession: canResumeExistingSession,
          planMode: record.planMode,
          approvalMode: approvalModeForLaunch,
          model: tabModel,
          thinkingLevel: tabThinkingLevel,
          systemPromptAppend: joinSystemPromptSegments([
            appAdvisorMode
              ? orchestratorPrompts().APP_ADVISOR_SYSTEM_PROMPT
              : buildWorktreeInjectedToolPrompt(
                  'claude',
                  codeGraphToolsAdvertised,
                  false,
                  false,
                ),
            botMemoryPrompt ?? undefined,
            botWorkTools ? BOT_WORK_PROMPT : undefined,
            botWorkTools && isBotDecisionsEnabled()
              ? BOT_DECISIONS_PROMPT
              : undefined,
            chatAddressPrompt(
              botId
                ? {
                    botId,
                    taskId: request.worktreeId,
                    chatId: request.chatId,
                  }
                : {
                    projectId: resolveCoworkWorkspaceId(request.projectId),
                    taskId: request.worktreeId,
                    chatId: request.chatId,
                  },
            ),
            record.ledgerTools?.systemPrompt(),
            buildCodeGraphAvailabilityPrompt(
              request.projectId,
              request.worktreeId,
              {
                liveAvailable: codeGraphToolsAdvertised,
                toolsAdvertised: codeGraphToolsAdvertised,
              },
            ),
            terminalHandoffPrompt,
          ]),
          initialPrompt: request.initialPrompt,
          pluginSelections,
          rtkEnabled: preferences?.rtkEnabled !== false,
          preventClaudeNativeCaffeinate:
            preferences?.preventClaudeNativeCaffeinate !== false,
          canopyMcpServerName: appAdvisorMode ? 'canopy_app_advisor' : 'canopy',
        }).then((config) => {
          replaceClaudeModAdmissionSessionRecords(
            sessionKey,
            config.claudeModAdmission?.skippedMods ?? [],
          );
          return config;
        });
      let launchApprovalMode = effectiveApprovalMode;
      let config = await buildLaunchConfig(launchApprovalMode);

      if (this.records.get(key) !== record) {
        throw new Error(
          'Terminal launch was superseded by an approval change.',
        );
      }
      if (record.approvalMode !== launchApprovalMode) {
        launchApprovalMode = record.approvalMode;
        config = await buildLaunchConfig(launchApprovalMode);
        if (
          this.records.get(key) !== record ||
          record.approvalMode !== launchApprovalMode
        ) {
          throw new Error(
            'Terminal launch was superseded by an approval change.',
          );
        }
      }

      if (request.initialPrompt && !options.deferredToolsReloadContinuation) {
        recordTerminalLaunchPrompt(request, options.initialPromptOrigin);
        recordBotTerminalInput({
          projectId: request.projectId,
          chatId: request.chatId,
          localPersonInput: options.fromLocalPersonWindow === true,
        });
      }
      const spawnRequest = {
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        selectedRepoId: appAdvisorMode ? undefined : request.selectedRepoId,
        cwd,
        cols: request.cols,
        rows: request.rows,
        managedCommand: {
          executable: config.executable,
          args: config.args,
          env: config.env,
          pathPrepend: config.pathPrepend,
          title: 'Claude Code' as const,
          kind: 'claude-code' as const,
          chatId: request.chatId,
          sessionKey,
        },
      };
      await this.openDaemonHookSession(record, {
        sessionKey,
        authToken,
        runtimeDir,
        files: daemonFiles,
        env: config.env,
        cwd,
        sessionRules: tabSessionApprovalRules,
        codeGraph: codeGraphToolsAdvertised,
        cardWindow: options.getWindow ?? ((): BrowserWindow | null => null),
      });
      if (startsPlanId !== undefined) await startPlanLaunch(startsPlanId);
      if (hookTurn) {
        const assertCurrent = (): void => {
          if (
            this.records.get(key) !== record ||
            record.closing ||
            record.approvalMode !== launchApprovalMode ||
            (launchCeiling &&
              lessPermissiveApprovalMode(launchApprovalMode, launchCeiling) !==
                launchApprovalMode)
          )
            throw new HookTerminalLaunchSupersededError();
        };
        assertCurrent();
        if (options.hookPromptMessageId !== undefined) {
          const ceilingAtHandoff = await options.approvalCeiling?.();
          if (
            ceilingAtHandoff &&
            lessPermissiveApprovalMode(launchApprovalMode, ceilingAtHandoff) !==
              launchApprovalMode
          )
            throw new HookTerminalLaunchSupersededError();
          assertCurrent();
          const handoff = await settleClaudeTerminalLaunchOnDaemon({
            scope: {
              workspaceId: request.projectId,
              worktreeId: request.worktreeId,
            },
            chatId: request.chatId,
            sessionKey,
            outcome: {
              kind: 'hookPromptHandoff',
              messageId: options.hookPromptMessageId,
            },
          });
          if (!handoff?.applied) {
            throw new Error(
              'The hook prompt was not released for this terminal.',
            );
          }
          assertCurrent();
        }
      }
      options.beforeSpawn?.();
      const placedTerminal = await spawnDaemonOwnedClaudeTerminal(
        spawnRequest,
        placement,
      );
      slot.release = undefined;
      if (
        this.records.get(key) !== record ||
        record.closing ||
        record.state.turnState === 'cleaning_up' ||
        record.state.turnState === 'exited'
      ) {
        workerTerminal.kill(placedTerminal.id, {
          signal: TERMINAL_CANOPY_MANAGED_CLEANUP_SIGNAL,
        });
        throw new Error(
          'Terminal launch was superseded while its terminal started.',
        );
      }
      const terminal = spawnWithClaudeModsSkippedEvent(
        sessionKey,
        () => placedTerminal,
        (data): void =>
          ingestTerminalChatEventIfAdmitted(
            {
              projectId: request.projectId,
              worktreeId: request.worktreeId,
              chatId: request.chatId,
              mutationId: data.sourceEventId,
              data,
              source: 'terminal',
            },
            (): void => {
              getExecutionObservabilityIngest().observeChatEvent(
                request.projectId,
                request.worktreeId,
                request.chatId,
                data,
              );
              this.eventSender(IPC_CHANNELS.chatEvent, {
                projectId: request.projectId,
                worktreeId: request.worktreeId,
                chatId: request.chatId,
                data,
              });
            },
          ),
      );
      terminalId = terminal.id;
      void tellOfSkippedPicks(request, config.skippedPicks ?? []);
      await this.bindSpawnedTerminal(record, terminalId);
    } catch (error) {
      slot.release?.();
      if (request.initialPrompt && !options.deferredToolsReloadContinuation)
        discardTerminalLaunchPrompt(request, options.initialPromptOrigin);
      if (routeRegistered) {
        server.unregisterCanopyWorktreeSessionRoute(sessionKey);
        server.unregisterMcpProxyRoutesForSession(sessionKey);
      }
      this.disposeSessionResources(record);
      record.ledgerTools?.dispose();
      record.ledgerTools = undefined;
      this.closeDaemonHooks(record);
      await this.advance(record, { kind: 'failed' }).catch(() => undefined);
      record.state = {
        ...record.state,
        turnState: 'error',
        lastError: error instanceof Error ? error.message : String(error),
      };
      await rm(record.runtimeDir, { recursive: true, force: true }).catch(
        () => undefined,
      );
      try {
        await settleClaudeTerminalLaunchOnDaemon({
          scope: {
            workspaceId: request.projectId,
            worktreeId: request.worktreeId,
          },
          chatId: request.chatId,
          sessionKey,
          outcome: {
            kind: 'failed',
            lastError: boundedLaunchError(error),
            ...(initialPlanImplementationId !== undefined
              ? {
                  planImplementationUserMessageId: initialPlanImplementationId,
                }
              : {}),
          },
        });
        settledFailure.planSettled = true;
        settledFailure.sessionKey = undefined;
      } catch {}
      this.emitState(record);
      this.recordDiagnostic(record, 'claude_terminal_process_error', {
        error: record.state.lastError,
      });
      throw error;
    }
    this.reconcilePlacedTerminalEvents(record, terminalId);
    try {
      const settled = await settleClaudeTerminalLaunchOnDaemon({
        scope: {
          workspaceId: request.projectId,
          worktreeId: request.worktreeId,
        },
        chatId: request.chatId,
        sessionKey,
        outcome: {
          kind: 'spawned',
          terminalId,
          lastHookAt: record.state.lastHookAt ?? Date.now(),
          persistForkHandoff: persistForkHandoffAfterSpawn,
          sdkSessionId,
          ...(request.initialPrompt &&
          !options.deferredToolsReloadContinuation &&
          isNativeAutomationInput &&
          initialPromptId !== undefined
            ? { nativeAutomationInputId: initialPromptId }
            : {}),
        },
      });
      if (!settled?.applied || settled.superseded) {
        throw new Error(
          'Terminal launch was superseded while its terminal started.',
        );
      }
      settledFailure.sessionKey = undefined;
      settledFailure.planSettled = true;
    } catch (error) {
      await this.cleanupRecord(record, 'chat-closed').catch(() => undefined);
      throw error;
    }
    this.emitState(record);
    if (
      record.watcherObservations?.some(
        (item) => item.terminalAt && !item.terminalDelivered,
      )
    ) {
      await this.syncTranscriptForChat(record).catch(() => undefined);
    }
    this.scheduleIdleTtl(record);
    return {
      terminalId,
      sessionKey,
      sdkSessionId,
      state: record.state,
      initialPromptSubmitted: Boolean(request.initialPrompt),
    };
  }

  private async bindSpawnedTerminal(
    record: RuntimeRecord,
    terminalId: string,
  ): Promise<void> {
    const key = runtimeKey(record.projectId, record.worktreeId, record.chatId);
    try {
      if (
        !(await this.advance(record, {
          kind: 'spawn',
          terminalId,
          at: Date.now(),
        })) ||
        record.closing ||
        this.records.get(key) !== record
      ) {
        throw new Error(
          'Terminal launch was superseded while its terminal started.',
        );
      }
    } catch (error) {
      workerTerminal.kill(terminalId, {
        signal: TERMINAL_CANOPY_MANAGED_CLEANUP_SIGNAL,
      });
      throw error;
    }
    record.spawnedAt = Date.now();
    this.pendingFirstOutputTerminalIds.add(terminalId);
    this.recordsByTerminalId.set(terminalId, record);
  }

  public async cleanup(request: ClaudeTerminalCleanupRequest): Promise<void> {
    const key = runtimeKey(
      request.projectId,
      request.worktreeId,
      request.chatId,
    );
    const pending = this.inflightLaunches.get(key);
    if (pending) {
      await pending.catch(() => undefined);
    }
    let hosted: RuntimeRecord | undefined;
    const decision = await admitClaudeTerminalCleanup(
      request,
      request.reason,
      () => {
        hosted = this.records.get(key);
        return peerSession(hosted);
      },
    );
    if (decision === 'removeArtifacts') {
      if (this.records.has(key) || this.inflightLaunches.has(key)) return;
      await rm(
        getClaudeTerminalRuntimeDir(
          request.projectId,
          request.worktreeId,
          request.chatId,
        ),
        { recursive: true, force: true },
      );
      return;
    }
    if (decision !== 'release' || !hosted) return;
    if (this.records.get(key) !== hosted) return;
    await this.cleanupRecord(hosted, request.reason);
  }

  public async interrupt(
    request: ClaudeTerminalInterruptRequest,
  ): Promise<void> {
    const key = runtimeKey(
      request.projectId,
      request.worktreeId,
      request.chatId,
    );
    const record = this.records.get(key);
    if (!record) return;
    const target = interruptTarget(record);
    if (!target) return;
    await this.settleAskedInterrupt(record, target);
  }

  private async settleAskedInterrupt(
    record: RuntimeRecord,
    target: InterruptTarget,
  ): Promise<void> {
    let taken: boolean;
    record.askedInterrupt = target;
    try {
      taken = await this.settleInterruptOnDaemon(record, target);
    } catch (error) {
      await this.settleReplacedTurn(record, target).catch(
        (failure: unknown) => {
          logMainProcessWarn(
            '[claude-terminal] Could not end a stopped turn:',
            failure,
          );
        },
      );
      throw error;
    } finally {
      if (record.askedInterrupt === target) delete record.askedInterrupt;
    }
    if (taken)
      await this.settleUserInterruptedTurn(record, 'renderer-escape', target);
    else await this.settleReplacedTurn(record, target);
  }

  private async settleReplacedTurn(
    record: RuntimeRecord,
    target: InterruptTarget,
  ): Promise<void> {
    if (
      this.records.get(
        runtimeKey(record.projectId, record.worktreeId, record.chatId),
      ) === record &&
      promptReplacedInterruptTarget(record, target) &&
      holdsInterruptedAuditTurn(record, target)
    )
      await this.settleUserInterruptedTurn(
        record,
        'renderer-escape',
        target,
        Promise.resolve(false),
      );
  }

  private async settleInterruptOnDaemon(
    record: RuntimeRecord,
    target: InterruptTarget,
    admit = admitClaudeTerminalInterrupt,
  ): Promise<boolean> {
    const key = runtimeKey(record.projectId, record.worktreeId, record.chatId);
    const isHosted = (): boolean =>
      this.records.get(key) === record &&
      matchesInterruptTarget(record, target);
    const decision = await admit(record, () => {
      const hosted = isHosted() ? peerSession(record) : undefined;
      const planId =
        record.planImplementationUserMessageId ??
        record.pendingPlanImplementationUserMessageId;
      return (
        hosted && {
          ...hosted,
          ...(planId !== undefined &&
            savedPlanMayRun(record, planId) && {
              planImplementationUserMessageId: planId,
            }),
        }
      );
    });
    return decision === 'interrupt' && isHosted();
  }

  public async interruptTurn(
    request: ClaudeTerminalInterruptRequest & { userMessageId: string },
  ): Promise<void> {
    const record = this.records.get(
      runtimeKey(request.projectId, request.worktreeId, request.chatId),
    );
    if (
      !record?.state.terminalId ||
      record.state.turnState !== 'running' ||
      this.runningTurnUserMessageId(
        request.projectId,
        request.worktreeId,
        request.chatId,
      ) !== request.userMessageId
    ) {
      return;
    }
    const target = interruptTarget(record);
    workerTerminal.write(record.state.terminalId, '\u001b');
    if (!target) return;
    record.turnCalls?.abort();
    await this.settleAskedInterrupt(record, target);
  }

  public async syncTranscriptForWindow(
    request: ClaudeTerminalSyncTranscriptRequest,
  ): Promise<ClaudeTerminalSyncTranscriptResponse> {
    const key = runtimeKey(
      request.projectId,
      request.worktreeId,
      request.chatId,
    );
    const record = this.records.get(key);
    const sessionKey = record?.state.sessionKey;
    const sequence = record?.sequence;
    const dropped = (error: string): ClaudeTerminalSyncTranscriptResponse => ({
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      chatId: request.chatId,
      importedEventCount: 0,
      errors: [error],
    });
    if (!record || !sessionKey || sequence === undefined)
      return dropped('Claude Code terminal session is not running.');
    const admitted = await admitClaudeTerminalTranscriptSync(
      record,
      sessionKey,
      sequence,
      () => {
        if (
          this.records.get(key) !== record ||
          record.closing ||
          record.state.sessionKey !== sessionKey ||
          record.sequence !== sequence
        )
          return null;
        const { turnState } = record.state;
        if (turnState === 'cleaning_up') return null;
        if (turnState === 'exited' || turnState === 'error') return undefined;
        const snapshot = hostedState(record);
        if (!snapshot || snapshot.turnState === 'cleaning_up') return null;
        if (snapshot.turnState === 'exited' || snapshot.turnState === 'error')
          return undefined;
        return {
          sdkSessionId: snapshot.sdkSessionId,
          startedAt: snapshot.startedAt,
          terminalId: snapshot.terminalId,
          turnState: snapshot.turnState,
          readyForInput: snapshot.readyForInput,
          firstOutputAt: snapshot.firstOutputAt,
          lastHookAt: snapshot.lastHookAt,
          lastSyncAt: snapshot.lastSyncAt,
        };
      },
    );
    if (
      !admitted ||
      record.closing ||
      this.records.get(key) !== record ||
      record.state.sessionKey !== sessionKey
    )
      return dropped('Claude Code terminal session has changed.');
    if (
      record.sequence === sequence &&
      record.pendingState &&
      admitted.sessionKey === sessionKey &&
      record.state.turnState !== 'exited' &&
      record.state.turnState !== 'error'
    ) {
      record.state = {
        ...admitted,
        terminalId: admitted.terminalId ?? record.state.terminalId,
      };
      delete record.pendingState;
      delete record.unacknowledgedPrompt;
      this.emitState(record);
    }
    return this.syncTranscriptForChat(request);
  }

  public async syncTranscriptForChat(
    request: ClaudeTerminalSyncTranscriptRequest,
  ): Promise<ClaudeTerminalSyncTranscriptResponse> {
    const record = this.records.get(
      runtimeKey(request.projectId, request.worktreeId, request.chatId),
    );
    if (!record) {
      return {
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
        importedEventCount: 0,
        errors: ['Claude Code terminal session is not running.'],
      };
    }
    if (!record.transcriptPath && record.state.sdkSessionId && record.cwd) {
      record.transcriptPath = await resolveClaudeCodeSessionTranscriptPath(
        record.state.sdkSessionId,
        record.cwd,
      );
    }
    const { result, event } = await this.syncTranscriptForRecord(record, {
      projectId: record.projectId,
      worktreeId: record.worktreeId,
      chatId: record.chatId,
      sessionKey: record.state.sessionKey ?? '',
      sdkSessionId: record.state.sdkSessionId ?? '',
      transcriptPath: record.transcriptPath,
      hookEventName: 'Notification',
      hookPayload: { source: 'renderer-pre-fork' },
      runtimeDir: record.runtimeDir,
    });
    this.recordDiagnostic(record, 'terminal_transcript_sync_end', {
      transcriptPath: result.transcriptPath,
      importedEventCount: result.importedEventCount,
      compactionAppended: result.compactionAppended,
      eventType: 'renderer-pre-fork',
      error: result.errors?.join('\n'),
    });
    const publicResult: ClaudeTerminalSyncTranscriptResponse = {
      projectId: result.projectId,
      worktreeId: result.worktreeId,
      chatId: result.chatId,
      importedEventCount: result.importedEventCount,
      transcriptPath: result.transcriptPath,
      replayedFromStart: result.replayedFromStart,
      compactionAppended: result.compactionAppended,
      settingsSync: result.settingsSync,
      turnDiffs: result.turnDiffs,
      errors: result.errors,
    };
    return {
      ...publicResult,
      ...(event ? { event } : {}),
    };
  }

  private registerReloadHandlers(
    record: RuntimeRecord,
    request: ClaudeTerminalLaunchRequest,
    options: ClaudeTerminalLaunchRuntimeOptions,
  ): void {
    const key = runtimeKey(record.projectId, record.worktreeId, record.chatId);
    const { interfaceMode } = record;
    record.resumeHandlerUnsubscribe =
      deferredToolsReloadCoordinator.registerResumeHandler(
        {
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          chatId: request.chatId,
        },
        async (reloadRequest) => {
          reloadRequest.signal.throwIfAborted();
          const current = this.records.get(key);
          const reloadPlanTurnLease = current
            ? this.takePlanTurnLease(current)
            : undefined;
          const reloadTurnUserMessageId = current?.auditUserMessageId;
          const reloadPlanImplementationUserMessageId =
            current?.planImplementationUserMessageId;
          const presentationOrigin = {
            projectId: request.projectId,
            worktreeId: request.worktreeId,
            chatTabId: request.chatId,
          };
          const presentationTurn = capturePresentationTurn(presentationOrigin);
          const presentationKey = presentationChatKey(presentationOrigin);
          const continuationText = presentationTurn
            ? terminalPresentationPrompt(
                reloadRequest.continuationText,
                presentationTurn.turnId,
              )
            : reloadRequest.continuationText;
          const hookTurnCeiling =
            record.suspendedHookTurnCeiling ??
            record.hookTurnCeiling ??
            (record.inheritsApprovalMode ? record.approvalMode : undefined);
          const continuation = {
            ...(hookTurnCeiling && { hookTurnCeiling }),
            ...(reloadPlanImplementationUserMessageId
              ? {
                  planImplementationUserMessageId:
                    reloadPlanImplementationUserMessageId,
                }
              : {}),
            text: reloadRequest.continuationText,
            enabledResources: reloadRequest.enabledResources,
            ...(reloadTurnUserMessageId
              ? { turnUserMessageId: reloadTurnUserMessageId }
              : {}),
            ...(current?.previousTurnEnd && {
              previousTurnEnd: current.previousTurnEnd,
            }),
          };
          let launchedSession: string | undefined;
          let daemonSlot: (() => void) | undefined;
          try {
            const route = resolveClaudeTerminalLaunchRoute()();
            if (
              !this.inflightLaunches.has(key) &&
              usesDaemonClaudeTerminalHooks(request, route)
            ) {
              await assertDaemonCanLaunchClaudeTerminal(request);
              reloadRequest.signal.throwIfAborted();
            }
            if (!this.inflightLaunches.has(key))
              daemonSlot = this.takeDaemonSlot(request, route);
            if (current) {
              await this.cleanupRecord(current, 'deferred-tools-reload');
            }
            reloadRequest.signal.throwIfAborted();
            if (presentationTurn?.source) {
              stageTerminalPresentationTurn(
                presentationKey,
                presentationTurn.turnId,
                presentationTurn.source,
              );
            }
            const joining =
              this.inflightLaunches.has(key) ||
              isLiveClaudeTerminal(this.records.get(key)?.state);
            const launched = await this.launch(
              {
                projectId: request.projectId,
                worktreeId: request.worktreeId,
                chatId: request.chatId,
                assistantMode: request.assistantMode,
                initialPrompt: continuationText,
                selectedRepoId: request.selectedRepoId,
                interfaceMode: reloadRequest.interfaceMode ?? interfaceMode,
                cols: request.cols,
                rows: request.rows,
              },
              {
                ...(record.appAdvisorRuntime
                  ? { appAdvisorRuntime: record.appAdvisorRuntime }
                  : {}),
                ...(options.getWindow ? { getWindow: options.getWindow } : {}),
                initialPromptOrigin: 'main',
                watcherRuntimeGeneration:
                  current?.watcherRuntimeGeneration ??
                  record.watcherRuntimeGeneration,
                deferredToolsReloadContinuation: continuation,
                ...(daemonSlot && { daemonSlot }),
                ...(hookTurnCeiling &&
                  options.approvalCeiling && {
                    approvalCeiling: options.approvalCeiling,
                  }),
                ...(reloadRequest.pluginSelections
                  ? { pluginSelections: reloadRequest.pluginSelections }
                  : {}),
              },
            );
            if (!joining) launchedSession = launched.sessionKey;
          } catch (error) {
            reloadPlanTurnLease?.end();
            await this.retireAbandonedReload(record);
            if (current)
              await this.settlePlanImplementation(
                current,
                reloadRequest.signal.aborted ? 'cancelled' : 'failed',
              );
            throw error;
          } finally {
            daemonSlot?.();
          }
          if (reloadPlanTurnLease) {
            const relaunched = this.records.get(key);
            if (
              relaunched &&
              relaunched !== current &&
              !relaunched.planTurnLease
            ) {
              relaunched.inheritedPlanTurnLease = reloadPlanTurnLease;
            } else {
              reloadPlanTurnLease.end();
            }
          }
          if (reloadRequest.signal.aborted) {
            await this.retireAbandonedReload(record, launchedSession);
            reloadRequest.signal.throwIfAborted();
          }
        },
      );
    const unsubscribeResume = record.resumeHandlerUnsubscribe;
    const unsubscribeReloadOutcome = deferredToolsReloadCoordinator.subscribe(
      (event) => {
        if (
          event.lifecycle.kind !== 'outcome' ||
          event.scope.projectId !== record.projectId ||
          event.scope.worktreeId !== record.worktreeId ||
          event.scope.chatId !== record.chatId ||
          this.records.get(key) !== record
        )
          return;
        delete record.suspendedHookTurnCeiling;
        const userMessageId = record.suspendedPlanImplementationUserMessageId;
        if (
          !userMessageId ||
          (record.planImplementationUserMessageId !== userMessageId &&
            record.pendingPlanImplementationUserMessageId !== userMessageId)
        )
          return;
        delete record.planImplementationUserMessageId;
        delete record.suspendedPlanImplementationUserMessageId;
        record.pendingPlanImplementationUserMessageId = userMessageId;
        void this.settlePlanImplementation(
          record,
          event.lifecycle.outcome === 'cancelled' ? 'cancelled' : 'failed',
        ).catch((error: unknown) => {
          this.recordDiagnostic(record, 'terminal_transcript_sync_failure', {
            error: error instanceof Error ? error.message : String(error),
          });
        });
      },
    );
    record.resumeHandlerUnsubscribe = (): void => {
      unsubscribeResume();
      unsubscribeReloadOutcome();
    };
  }

  private takeDaemonSlot(
    request: ClaudeTerminalLaunchRequest,
    launchRoute: 'daemon' | 'in_process',
  ): (() => void) | undefined {
    return usesDaemonClaudeTerminalHooks(request, launchRoute) &&
      resolveWorktreeTargetIds(request.projectId, request.worktreeId) !== null
      ? reserveDaemonClaudeTerminalSlot(request)
      : undefined;
  }

  private async retireAbandonedReload(
    record: RuntimeRecord,
    launchedSession?: string,
  ): Promise<void> {
    const key = runtimeKey(record.projectId, record.worktreeId, record.chatId);
    const current = this.records.get(key);
    if (
      launchedSession &&
      current?.state.sessionKey === launchedSession &&
      !current.closing
    ) {
      const decision = await admitClaudeTerminalCleanup(current, 'manual', () =>
        peerSession(current),
      );
      if (decision === 'release' && !current.closing)
        await this.cleanupRecord(current, 'manual');
      return;
    }
    this.retireAbandonedDraft(record, key, 'immediate');
  }

  private retireAbandonedDraft(
    record: RuntimeRecord,
    key: string,
    timing: 'immediate' | 'late',
  ): void {
    const pending = this.inflightLaunches.get(key);
    if (pending) {
      void pending.catch(() => this.retireAbandonedDraft(record, key, 'late'));
      return;
    }

    const current = this.records.get(key);
    if (current) {
      const { terminalId, turnState } = current.state;
      const exited = current === record && turnState === 'exited';
      const failed =
        !current.closing &&
        turnState === 'error' &&
        (!terminalId || this.recordsByTerminalId.get(terminalId) !== current);
      if (!exited && !failed) return;
    }
    if (timing === 'immediate') {
      this.endBotTerminalTurn(record);
      forgetBotTerminalInput(record);
    }
    forgetTerminalInput(record);
  }

  private disposeSessionResources(record: RuntimeRecord): void {
    const unsubscribe = record.resumeHandlerUnsubscribe;
    record.resumeHandlerUnsubscribe = undefined;
    unsubscribe?.();
    if (record.state.sessionKey)
      clearClaudeModAdmissionSessionRecords(record.state.sessionKey);
  }

  private async cleanupRecord(
    record: RuntimeRecord,
    reason: ClaudeTerminalCleanupReason,
  ): Promise<void> {
    const key = runtimeKey(record.projectId, record.worktreeId, record.chatId);
    if (this.records.get(key) !== record) return;
    record.closing = true;
    this.clearTrailingSync(key);
    this.clearIdleTtl(key);
    this.disposeSessionResources(record);
    this.closeDaemonHooks(record);
    record.turnCalls?.abort();
    if (record.state.terminalId) {
      this.pendingFirstOutputTerminalIds.delete(record.state.terminalId);
      this.recordsByTerminalId.delete(record.state.terminalId);
    }
    let released = false;
    let settlementFailure: { error: unknown } | undefined;
    try {
      if (reason !== 'deferred-tools-reload') {
        try {
          const receivedHooks = record.state.sessionKey
            ? this.hookTails.get(record.state.sessionKey)
            : undefined;
          await receivedHooks?.catch(() => undefined);
          await this.settleDaemonPlanImplementationCancelled(record);
        } catch (error: unknown) {
          settlementFailure = { error };
          this.recordDiagnostic(record, 'terminal_transcript_sync_failure', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
        this.closeAuditTurn(
          record,
          'cancelled',
          `Claude Code terminal cleaned up (${reason}).`,
        );
      }
      this.endPlanTurn(record);
      const cleaning = await this.advance(record, { kind: 'cleanup' }).catch(
        (error: unknown) => {
          settlementFailure ??= { error };
          return false;
        },
      );
      if (cleaning) this.emitState(record);
      if (record.state.terminalId) {
        workerTerminal.kill(record.state.terminalId, {
          signal: TERMINAL_CANOPY_MANAGED_CLEANUP_SIGNAL,
        });
      }
      if (record.state.sessionKey) {
        const server = getDesktopIntegrationServer();
        server.unregisterCanopyWorktreeSessionRoute(record.state.sessionKey);
        server.unregisterMcpProxyRoutesForSession(record.state.sessionKey);
      }
      if (
        reason !== 'deferred-tools-reload' &&
        this.records.get(key) === record
      ) {
        this.endBotTerminalTurn(record);
        forgetBotTerminalInput(record);
        forgetTerminalInput(record);
      }
      record.ledgerTools?.dispose();
      record.ledgerTools = undefined;
      try {
        if (this.records.get(key) === record)
          await this.removeRuntimeArtifacts(record, reason);
      } catch (error) {
        settlementFailure ??= { error };
      }
      try {
        await this.advance(record, { kind: 'exit' });
        released = true;
      } catch (error) {
        record.state = { ...record.state, turnState: 'exited' };
        settlementFailure ??= { error };
      }
      if (
        this.records.get(key) === record &&
        CLEANUP_REASONS_THAT_PERSIST_EXIT_STATE.has(reason)
      ) {
        const exitedAt = Date.now();
        const { sessionKey, terminalId } = record.state;
        await this.settleDaemonExitState(record).catch((error: unknown) => {
          if (sessionKey)
            oweClaudeTerminalExit(
              {
                projectId: record.projectId,
                worktreeId: record.worktreeId,
                chatId: record.chatId,
                sessionKey,
                ...(terminalId !== undefined && { terminalId }),
                exitedAt,
              },
              error,
            );
          throw error;
        });
      }
    } finally {
      if (released && this.records.get(key) === record)
        this.records.delete(key);
      this.emitState(record);
      if (reason !== 'deferred-tools-reload') recoverTerminalWatchers(record);
    }
    if (settlementFailure) throw settlementFailure.error;
  }

  public async cleanupWorktree(
    projectId: string,
    worktreeId: string,
  ): Promise<void> {
    const records = Array.from(this.records.values()).filter(
      (record) =>
        record.projectId === projectId && record.worktreeId === worktreeId,
    );
    await Promise.all(
      records.map((record) =>
        this.cleanup({
          projectId: record.projectId,
          worktreeId: record.worktreeId,
          chatId: record.chatId,
          reason: 'worktree-deletion',
        }),
      ),
    );
    await rm(
      path.join(getWorktreeDataDir(projectId, worktreeId), 'claude-terminal'),
      {
        recursive: true,
        force: true,
      },
    );
  }

  public markHookState(input: HookStateUpdate): Promise<void> {
    const occurredAt = Date.now();
    const terminalHook =
      input.hookEventName === 'Stop' ||
      input.hookEventName === 'StopFailure' ||
      input.hookEventName === 'SessionEnd';
    const record = Array.from(this.records.values()).find(
      (candidate) => candidate.state.sessionKey === input.sessionKey,
    );
    if (
      record &&
      input.hookEventName === 'UserPromptSubmit' &&
      input.origin === undefined
    )
      noteTerminalPrompt(
        record,
        getStringField(input.hookPayload, 'prompt'),
        true,
      );
    if (record && input.hookEventName === 'PostCompact')
      noteTerminalCompacted(record);
    const suppressPlanTerminal =
      terminalHook &&
      record !== undefined &&
      deferredToolsReloadCoordinator.shouldSuppressProviderTerminal(record);
    if (suppressPlanTerminal) {
      record.suspendedHookTurnCeiling ??= record.hookTurnCeiling;
      record.suspendedPlanImplementationUserMessageId =
        record.planImplementationUserMessageId ??
        record.pendingPlanImplementationUserMessageId;
    }
    const previous = this.hookTails.get(input.sessionKey) ?? Promise.resolve();
    const pending = previous
      .catch(() => undefined)
      .then(async () => {
        let planRecorded = false;
        const recordPlanStart = async (): Promise<void> => {
          if (planRecorded) return;
          planRecorded = true;
          if (!record || input.hookEventName !== 'UserPromptSubmit') return;
          const submittedTurnId = terminalPresentationTurnId(
            getStringField(input.hookPayload, 'prompt'),
          );
          if (
            submittedTurnId &&
            (await this.startPlanImplementation(record, submittedTurnId))
          ) {
            record.planImplementationUserMessageId = submittedTurnId;
            if (
              record.pendingPlanImplementationUserMessageId === submittedTurnId
            )
              delete record.pendingPlanImplementationUserMessageId;
          }
        };
        try {
          await this.markHookStateOrdered(input, occurredAt, recordPlanStart);
        } finally {
          await recordPlanStart();
          if (record && terminalHook && !suppressPlanTerminal) {
            if (record.forwardedBotTurn === undefined)
              this.endBotTerminalTurn(record);
            await this.settlePlanImplementation(
              record,
              record.interruptSettling || input.hookEventName === 'SessionEnd'
                ? 'cancelled'
                : input.hookEventName === 'StopFailure'
                  ? 'failed'
                  : 'completed',
            );
          }
        }
      });
    this.hookTails.set(input.sessionKey, pending);
    void pending
      .finally(() => {
        if (this.hookTails.get(input.sessionKey) === pending)
          this.hookTails.delete(input.sessionKey);
      })
      .catch(() => undefined);
    return pending;
  }

  private startPlanImplementation(
    record: RuntimeRecord,
    userMessageId: string,
  ): Promise<boolean> {
    return this.recordPlanImplementationPhase(
      record,
      userMessageId,
      'started',
    ).catch((error: unknown) => {
      logMainProcessWarn(
        '[claude-terminal] Could not record a plan as started:',
        error,
      );
      return record.pendingPlanImplementationUserMessageId === userMessageId;
    });
  }

  private async admitBotTerminalPrompt(
    record: RuntimeRecord,
    prompt: string | undefined,
    carriesInputMarker: boolean,
    startsTurn: boolean,
    forwarded = false,
  ): Promise<string | undefined> {
    if (!isBotProjectId(record.projectId)) return undefined;
    if (record.forwardedBotTurn !== undefined && !forwarded) return undefined;
    if (!forwarded && record.deferredToolsReloadContinuation) return undefined;
    const target = { projectId: record.projectId, chatId: record.chatId };
    const localPersonInput = takeBotTerminalPromptOrigin({
      ...target,
      carriesInputMarker,
    });
    if (!startsTurn) {
      recordBotChatSteeredOrigin({ ...target, localPersonInput });
      return undefined;
    }
    recordBotChatTurnOrigin({ ...target, localPersonTurn: localPersonInput });
    if (!botChatTurnGetsMemoryBlock(target)) return undefined;
    const memory = await import('../memory/local/prepare')
      .then(({ prepareBotMemoryContext }) =>
        prepareBotMemoryContext({
          userText: stripTerminalPresentationMarker(prompt ?? ''),
          projectId: record.projectId,
          worktreeId: record.worktreeId,
        }),
      )
      .catch(() => null);
    return memory?.renderedBlock || undefined;
  }

  private async admitForwardedBotPrompt(
    record: RuntimeRecord,
    hookPayload: unknown,
  ): Promise<string | undefined> {
    const previous = record.forwardedBotTurn;
    const turn = previous && previous !== 'continuation' ? previous : {};
    record.forwardedBotTurn = turn;
    if (previous === 'continuation') return undefined;
    const prompt = getStringField(hookPayload, 'prompt');
    try {
      const block = await this.admitBotTerminalPrompt(
        record,
        prompt,
        terminalPresentationTurnId(prompt) !== undefined,
        previous === null || previous === undefined,
        true,
      );
      return record.forwardedBotTurn === turn ? block : undefined;
    } catch {
      if (record.forwardedBotTurn === turn) this.endBotTerminalTurn(record);
      return undefined;
    }
  }

  private endForwardedBotTurn(record: RuntimeRecord): void {
    if (
      record.forwardedBotTurn &&
      !deferredToolsReloadCoordinator.shouldSuppressProviderTerminal(record)
    )
      this.endBotTerminalTurn(record);
  }

  private async observeTerminalPromptOrigin(
    record: RuntimeRecord,
    promptId: string,
    startsTurn: boolean,
    input:
      | 'typed'
      | 'injected'
      | 'unreadable'
      | { retained: RetainedTerminalPromptInput },
    budget: AbortSignal,
    forwarded?: CoreTerminalClaudePromptOrigin,
    forwardedOrder?: number,
  ): Promise<void> {
    const reload = record.deferredToolsReloadContinuation !== undefined;
    const typed = input === 'typed' && !reload;
    const order =
      forwarded === undefined ? nextTerminalPromptOrder() : forwardedOrder;
    const writes = forwarded ?? takeTerminalPromptOrigin(record, typed);
    const remote =
      writes === 'remote' ||
      (typed && writes === 'none') ||
      (input === 'unreadable' && !reload) ||
      (typeof input === 'object' && input.retained.remote);
    if (!remote && (reload || input === 'injected' || writes === 'main'))
      return;
    noteTerminalPromptCommit(record, { remote, startsTurn }, false, order);
    const target = {
      projectId: record.projectId,
      worktreeId: record.worktreeId,
      chatId: record.chatId,
    };
    const prompt = { promptId, remote, startsTurn };
    let committed = false;
    try {
      await commitTerminalPromptOrigin(target, prompt, budget, async () =>
        getChatStateService().observeTerminalPrompt(target, prompt),
      );
      committed = true;
    } catch (error: unknown) {
      this.recordDiagnostic(record, 'terminal_transcript_sync_failure', {
        eventType: 'UserPromptSubmit',
        error: `Failed to record the prompt's origin: ${
          error instanceof Error ? error.message : String(error)
        }`,
      });
    }
    if (
      this.records.get(
        runtimeKey(record.projectId, record.worktreeId, record.chatId),
      ) !== record
    )
      return;
    noteTerminalPromptCommit(record, { remote, startsTurn }, committed, order);
  }

  private endBotTerminalTurn(record: RuntimeRecord): void {
    if (record.forwardedBotTurn !== undefined) record.forwardedBotTurn = null;
    endBotChatTurn({ projectId: record.projectId, chatId: record.chatId });
  }

  private async advanceTurnState(
    record: RuntimeRecord,
    event: Extract<
      CoreClaudeTerminalEvent,
      { kind: 'hook' | 'sync' | 'interrupt' }
    >,
    prompt?: string,
  ): Promise<'updated' | 'unavailable' | 'detached'> {
    try {
      return (await this.advance(record, event, prompt))
        ? 'updated'
        : 'detached';
    } catch (error) {
      const key = runtimeKey(
        record.projectId,
        record.worktreeId,
        record.chatId,
      );
      if (this.records.get(key) !== record) return 'detached';
      logMainProcessWarn(
        `[claude-terminal] Could not update terminal state for ${event.kind}:`,
        error,
      );
      return 'unavailable';
    }
  }

  private async markHookStateOrdered(
    input: HookStateUpdate,
    occurredAt: number,
    recordPlanStart: () => Promise<void>,
  ): Promise<void> {
    const record = Array.from(this.records.values()).find(
      (candidate) => candidate.state.sessionKey === input.sessionKey,
    );
    if (!record) return;
    if (input.hookEventName === 'UserPromptSubmit') {
      const origin = {
        projectId: record.projectId,
        worktreeId: record.worktreeId,
        chatTabId: record.chatId,
      };
      const handoffsAtSend = browserHandoffs.captureOrigin(origin);
      const submittedTurnId = terminalPresentationTurnId(
        getStringField(input.hookPayload, 'prompt'),
      );
      record.turnPrompts = [
        ...(record.turnPrompts ?? []),
        {
          at: occurredAt,
          submission: terminalSubmissionOf(
            record,
            input.sessionKey,
            getStringField(input.hookPayload, 'prompt'),
          ),
          messageId: submittedTurnId,
        },
      ];
      delete record.automationTurnInputId;
      let retainedInput: RetainedTerminalPromptInput | undefined;
      let unreadable = false;
      const budget = AbortSignal.timeout(TERMINAL_PROMPT_DAEMON_BUDGET_MS);
      if (submittedTurnId) {
        record.automationTurnInputId = submittedTurnId;
        try {
          retainedInput = await readRetainedTerminalPromptInput(
            record,
            submittedTurnId,
            budget,
          );
        } catch (error: unknown) {
          unreadable = true;
          recordTerminalPickupLater(record, submittedTurnId);
          logMainProcessWarn(
            '[claude-terminal] Failed to read the input a prompt names:',
            error,
          );
        }
        if (
          this.records.get(
            runtimeKey(record.projectId, record.worktreeId, record.chatId),
          ) !== record
        )
          return;
        if (!unreadable && !retainedInput?.automationRun)
          delete record.automationTurnInputId;
      }
      const startsTurn =
        !record.turnCalls ||
        record.turnCalls.signal.aborted ||
        record.state.turnState !== 'running';
      await this.observeTerminalPromptOrigin(
        record,
        randomUUID(),
        startsTurn,
        submittedTurnId === undefined
          ? 'typed'
          : unreadable
            ? 'unreadable'
            : retainedInput
              ? { retained: retainedInput }
              : 'injected',
        budget,
        input.origin,
        input.promptOrder ?? terminalPromptOrderOf(record, input.hookPayload),
      );
      await recordPlanStart();
      if (submittedTurnId && retainedInput?.automationRun) {
        record.automationTurnInputId = submittedTurnId;
        if (retainedInput.nativeAutomation) {
          try {
            await recordTerminalPickupOnDaemon(record, submittedTurnId);
          } catch (error: unknown) {
            logMainProcessWarn(
              '[claude-terminal] Failed to record scheduled prompt pickup:',
              error,
            );
          }
        }
      }
      if (
        this.records.get(
          runtimeKey(record.projectId, record.worktreeId, record.chatId),
        ) !== record
      )
        return;
      const turn = acceptTerminalPresentationTurn(
        presentationChatKey(origin),
        submittedTurnId ?? randomUUID(),
        submittedTurnId && !retainedInput?.agentSender ? 'automation' : 'user',
      );
      if (unreadable && turn.source !== 'automation')
        delete record.automationTurnInputId;
      record.presentationTurnId = turn.turnId;
      record.presentationTurnSource = retainedInput
        ? retainedInput.turnSource
        : 'person';

      if (
        !record.deferredToolsReloadContinuation &&
        (turn.source === 'user' || turn.source === 'portal')
      ) {
        for (const id of handoffsAtSend) browserHandoffs.release(id);
      }
      if (
        !record.turnCalls ||
        record.turnCalls.signal.aborted ||
        record.state.turnState !== 'running'
      ) {
        record.turnCalls?.abort();
        record.turnCalls = new AbortController();
      }
      record.codeGraphAvailableThisTurn = Boolean(
        buildCodeGraphAvailabilityPrompt(record.projectId, record.worktreeId, {
          liveAvailable: record.codeGraphToolsAdvertised === true,
          toolsAdvertised: record.codeGraphToolsAdvertised === true,
        }),
      );
      record.codeGraphOrientationTurn = {};
      record.codeGraphCustomSourceExtensionsThisTurn = undefined;
    }
    const transcriptPath = TRANSCRIPT_PATH_HOOK_EVENTS.has(input.hookEventName)
      ? getStringField(input.hookPayload, 'transcript_path')
      : undefined;
    if (transcriptPath) {
      if (
        isAllowedClaudeTerminalTranscriptPath(transcriptPath, record.runtimeDir)
      ) {
        record.transcriptPath = path.resolve(transcriptPath);
      } else {
        this.recordDiagnostic(record, 'terminal_transcript_sync_failure', {
          transcriptPath,
          eventType: input.hookEventName,
          error:
            'Rejected Claude terminal transcript path outside allowed roots.',
        });
      }
    }
    if (
      input.hookEventName === 'UserPromptSubmit' &&
      !record.deferredToolsReloadContinuation
    ) {
      await this.acceptWatcherInput(record, occurredAt);
    }
    if (['Stop', 'StopFailure', 'SessionEnd'].includes(input.hookEventName)) {
      await this.observeWatcherTerminal(
        record,
        input.hookEventName === 'StopFailure' ? 'error' : 'completed',
        input.hookEventName === 'Stop',
        occurredAt,
      );
    }
    if (input.hookEventName === 'UserPromptSubmit' && record.transcriptPath)
      this.scheduleTrailingTranscriptSync(record, input);
    const previousTurnState = record.state.turnState;
    const deferStopIdle = input.hookEventName === 'Stop';
    const hookAt = occurredAt;
    let projection = await this.advanceTurnState(
      record,
      {
        kind: 'hook',
        name: input.hookEventName,
        at: hookAt,
      },
      getStringField(input.hookPayload, 'prompt'),
    );
    if (projection === 'detached') return;
    const next = record.state.turnState;
    if (projection === 'updated') this.emitState(record);
    if (previousTurnState !== next) {
      if (next === 'running') {
        this.recordDiagnostic(record, 'terminal_turn_active', {
          turnActive: true,
          eventType: input.hookEventName,
        });
      } else if (next === 'idle') {
        this.recordDiagnostic(record, 'terminal_turn_idle', {
          turnActive: false,
          eventType: input.hookEventName,
        });
      }
    }
    if (
      !record.auditTurnOpen &&
      (input.hookEventName === 'UserPromptSubmit' ||
        input.hookEventName === 'PreToolUse' ||
        input.hookEventName === 'PostToolUse')
    ) {
      this.beginPlanTurn(record);
      if (record.deferredToolsReloadContinuation) {
        record.auditTurnOpen = true;
        record.auditUserMessageId =
          record.deferredToolsReloadContinuation.turnUserMessageId ??
          `msg-terminal-${randomUUID()}`;
        record.turnUsage = emptyTurnUsage();
        getExecutionObservabilityIngest().recordInjectedPromptForOpenChatTurn(
          record.projectId,
          record.worktreeId,
          record.chatId,
          {
            kind: 'system_prompt_append',
            provider: 'claude',
            applicationCondition: 'deferred_tools_reload_continuation',
            text: record.deferredToolsReloadContinuation.text,
            deferredToolsReload: {
              enabledResources:
                record.deferredToolsReloadContinuation.enabledResources,
            },
          },
        );
        record.deferredToolsReloadContinuation = undefined;
      } else {
        const prompt = getStringField(input.hookPayload, 'prompt');
        this.openAuditTurn(
          record,
          prompt === undefined
            ? undefined
            : stripTerminalPresentationMarker(prompt),
        );
      }
      await this.openTurnDiffCapture(record);
    }
    if (
      input.hookEventName === 'Stop' ||
      input.hookEventName === 'StopFailure' ||
      input.hookEventName === 'SessionEnd' ||
      input.hookEventName === 'PostCompact' ||
      input.hookEventName === 'SubagentStop'
    ) {
      let result: TranscriptSyncResultWithMessages | undefined;
      const endsTurn = shouldCloseTerminalTurnDiff(input.hookEventName);
      const previousEnd = record.previousTurnEnd;
      const turnWindow = endsTurn
        ? endTurn(record, {
            at: occurredAt,
            stopped: false,
            submission:
              record.turnPrompts?.slice(-1)[0]?.submission ??
              previousEnd?.submission,
          })
        : undefined;
      try {
        const turnDiff = endsTurn
          ? await this.closeTurnDiffCapture(record)
          : undefined;
        result = await this.syncTranscriptForHook(
          record,
          input,
          turnDiff,
          input.hookEventName === 'StopFailure' ||
            input.hookEventName === 'SessionEnd'
            ? {
                id: `terminal-hook:${record.state.sessionKey}:${record.state.startedAt}`,
                startedAt: record.state.startedAt,
                completedAt: hookAt,
              }
            : undefined,
          previousEnd?.stopped && turnWindow
            ? {
                turnWindow,
                turnReplaced: (): boolean => previousEnd.replaced === true,
              }
            : undefined,
        );
      } catch (error) {
        if (endsTurn) {
          await this.closeTurnDiffCapture(record).catch(() => undefined);
        }
        this.recordDiagnostic(record, 'terminal_transcript_sync_failure', {
          transcriptPath: record.transcriptPath,
          eventType: input.hookEventName,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (result || deferStopIdle) {
        projection = await this.advanceTurnState(record, {
          kind: 'sync',
          name: input.hookEventName,
          at: Date.now(),
        });
        if (projection === 'detached') return;
        if (projection === 'updated') this.emitState(record);
      }
      if (
        !result ||
        shouldScheduleTrailingTranscriptSync(input.hookEventName, result) ||
        record.watcherObservations?.some(
          (item) => item.terminalAt && !item.terminalDelivered,
        )
      ) {
        this.scheduleTrailingTranscriptSync(record, input);
      }
      if (
        deferStopIdle &&
        (previousTurnState !== 'idle' || record.auditTurnOpen)
      ) {
        this.recordDiagnostic(record, 'terminal_turn_idle', {
          turnActive: false,
          eventType: input.hookEventName,
        });
      }
      this.finalizeAuditTurnForHook(record, input.hookEventName);
    }
    if (
      shouldCloseTerminalTurnDiff(input.hookEventName) ||
      (previousTurnState === 'running' && record.state.turnState !== 'running')
    ) {
      this.endPlanTurn(record);
    }
    if (projection !== 'updated') return;
    this.syncIdleTtl(record);
  }

  private persistWatcherObservations(record: RuntimeRecord): Promise<void> {
    const pending = (record.watcherPersistenceTail ?? Promise.resolve())
      .catch(() => undefined)
      .then(() =>
        writeTerminalWatcherObservations(
          record.runtimeDir,
          record.watcherObservations ?? [],
        ),
      );
    record.watcherPersistenceTail = pending;
    return pending;
  }

  private reconcileAbandonedWatcherObservations(record: RuntimeRecord): void {
    record.watcherRuntimeGeneration ??= record.state.sessionKey ?? randomUUID();
    for (const observation of record.watcherObservations ?? []) {
      if (observation.runtimeGeneration === record.watcherRuntimeGeneration)
        continue;
      if (observation.terminalAt) {
        if (
          !observation.terminalDelivered &&
          observation.waitForDuration !== false
        ) {
          observation.waitForDuration = false;
          record.watcherObservationsDirty = true;
        }
        continue;
      }
      observation.terminalAt = new Date().toISOString();
      observation.disposition = 'interrupted';
      observation.waitForDuration = false;
      record.watcherObservationsDirty = true;
    }
  }

  private async flushDirtyWatcherObservations(
    record: RuntimeRecord,
  ): Promise<void> {
    if (!record.watcherObservationsDirty) return;
    record.watcherObservationsDirty = false;
    try {
      await this.persistWatcherObservations(record);
    } catch (error) {
      record.watcherObservationsDirty = true;
      throw error;
    }
  }

  private acceptWatcherInput(
    record: RuntimeRecord,
    acceptedAt: number,
  ): Promise<void> {
    const pending = (record.watcherAcceptTail ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.acceptWatcherInputOrdered(record, acceptedAt));
    record.watcherAcceptTail = pending;
    return pending.catch((error: unknown) => {
      logMainProcessWarn(
        '[claude-terminal] Watcher input acceptance failed:',
        error,
      );
    });
  }

  private async readWatcherChat(record: RuntimeRecord): Promise<{
    rootCount: number;
    lastRootId?: string;
    startedPending: boolean;
    startedFired: boolean;
  }> {
    const chat = await readClaudeTerminalChatOnDaemon(record, {
      includeRoots: true,
    });
    return {
      rootCount: chat?.roots?.count ?? 0,
      lastRootId: chat?.roots?.lastId,
      startedPending: chat?.chatStartedPending === true,
      startedFired: chat?.chatStartedFired === true,
    };
  }

  private async acceptWatcherInputOrdered(
    record: RuntimeRecord,
    acceptedAt: number,
  ): Promise<void> {
    if (
      record.projectId === CODE_REVIEW_CHAT_PROJECT_ID ||
      record.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID
    )
      return;
    const chat = await this.readWatcherChat(record);
    record.watcherObservations ??= await readTerminalWatcherObservations(
      record.runtimeDir,
    );
    this.reconcileAbandonedWatcherObservations(record);
    await this.flushDirtyWatcherObservations(record);
    if (record.watcherObservations.some((item) => !item.terminalAt)) return;
    const stopped = record.stoppedObservation;
    delete record.stoppedObservation;
    const previousRootId = stopped
      ? (stopped.sourceInputId ?? stopped.previousRootId)
      : chat.lastRootId;
    const address = await resolveCanonicalChatAddress(record).catch(
      (error: unknown) => {
        logMainProcessWarn(
          '[claude-terminal] Watcher scope resolution unavailable:',
          error,
        );
        return null;
      },
    );
    if (!address) {
      logMainProcessWarn('[claude-terminal] No watcher scope resolved.', {
        projectId: record.projectId,
        worktreeId: record.worktreeId,
        chatId: record.chatId,
      });
      return;
    }
    const evidence = await captureChatWatcherEvidence(address).catch(
      (error: unknown) => {
        logMainProcessWarn(
          '[claude-terminal] Watcher evidence resolution unavailable:',
          error,
        );
        return null;
      },
    );
    if (!evidence) return;
    const observation: TerminalObservation = {
      id: randomUUID(),
      address,
      evidence,
      acceptedAt: new Date(acceptedAt).toISOString(),
      runtimeGeneration: record.watcherRuntimeGeneration,
      ...(previousRootId ? { previousRootId } : {}),
      ...(record.transcriptPath
        ? { transcriptPath: record.transcriptPath }
        : {}),
      startsChat:
        !chat.startedFired &&
        !record.watcherObservations.some((item) => item.startsChat) &&
        (chat.startedPending || chat.rootCount === 0),
    };
    record.watcherObservations.push(observation);
    await this.persistWatcherObservations(record);
    await this.publishWatcherObservations(record);
  }

  private async observeWatcherTerminal(
    record: RuntimeRecord,
    disposition: ChatTerminalDisposition,
    waitForDuration = false,
    occurredAt = Date.now(),
  ): Promise<void> {
    if (deferredToolsReloadCoordinator.shouldSuppressProviderTerminal(record))
      return;
    const observation = record.watcherObservations
      ?.slice()
      .reverse()
      .find((item) => !item.terminalAt);
    if (!observation) return;
    observation.terminalAt = new Date(occurredAt).toISOString();
    observation.disposition = disposition;
    observation.waitForDuration = waitForDuration;
    observation.transcriptPath = record.transcriptPath;
    if (disposition === 'interrupted') record.stoppedObservation = observation;
    await this.persistWatcherObservations(record).catch((error: unknown) => {
      record.watcherObservationsDirty = true;
      logMainProcessWarn(
        '[claude-terminal] Watcher terminal persistence failed:',
        error,
      );
    });
  }

  private publishWatcherObservations(
    record: RuntimeRecord,
    result?: TranscriptSyncResultWithMessages,
  ): Promise<void> {
    const pending = (record.watcherPublishTail ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.publishWatcherObservationsOrdered(record, result));
    record.watcherPublishTail = pending;
    return pending;
  }

  private async publishWatcherObservationsOrdered(
    record: RuntimeRecord,
    result?: TranscriptSyncResultWithMessages,
  ): Promise<void> {
    const key = runtimeKey(record.projectId, record.worktreeId, record.chatId);
    const wasRecovering = this.recoveringWatchers.has(key);
    this.recoveringWatchers.add(key);
    try {
      await this.deliverWatcherObservations(record, result);
    } finally {
      if (!wasRecovering) this.recoveringWatchers.delete(key);
    }
  }

  private async deliverWatcherObservations(
    record: RuntimeRecord,
    result?: TranscriptSyncResultWithMessages,
  ): Promise<void> {
    const observations = record.watcherObservations ?? [];
    const roots =
      result?.rootTurns ??
      terminalRootTurns(
        result?.lifecycleMessages ?? result?.importedMessages ?? [],
      );
    const assigned = new Set(
      observations.flatMap((item) =>
        item.sourceInputId ? [item.sourceInputId] : [],
      ),
    );
    try {
      for (const observation of observations) {
        if (!observation.transcriptPath && result?.transcriptPath) {
          observation.transcriptPath = result.transcriptPath;
          record.watcherObservationsDirty = true;
        }
        if (!observation.sourceInputId) {
          const boundaryIndex = observation.previousRootId
            ? roots.findIndex((root) => root.id === observation.previousRootId)
            : -1;
          if (observation.previousRootId && boundaryIndex < 0) continue;
          const root = roots.find(
            (candidate, index) =>
              !(observation.previousRootIds ?? []).includes(candidate.id) &&
              index > boundaryIndex &&
              (!observation.terminalAt ||
                candidate.timestamp <= Date.parse(observation.terminalAt)) &&
              !assigned.has(candidate.id),
          );
          if (root) {
            observation.sourceInputId = root.id;
            observation.sourceInputAcceptedAt = new Date(
              root.timestamp,
            ).toISOString();
            assigned.add(root.id);
            for (const other of observations)
              if (!other.sourceInputId)
                other.previousRootIds = [
                  ...(other.previousRootIds ?? []),
                  root.id,
                ];
            record.watcherObservationsDirty = true;
          }
        }
        const sourceInputId = observation.sourceInputId;
        if (!sourceInputId) continue;
        const common = {
          address: observation.address,
          evidence: observation.evidence,
          sourceInputId,
          observedAt: new Date().toISOString(),
        };
        if (observation.startsChat && !observation.startedDelivered) {
          await getAppAdvisorWatcherService().handleCanonicalChatStartedEvent({
            ...common,
            kind: 'started',
            eventId: `${observation.id}:started`,
            occurredAt: observation.acceptedAt,
          });
          observation.startedDelivered = true;
          record.watcherObservationsDirty = true;
          await recordChatStartedOnDaemon(record, observation.acceptedAt);
        }
        if (
          !observation.terminalAt ||
          observation.terminalDelivered ||
          !result ||
          result.errors?.length ||
          result.transcriptReadComplete === false
        )
          continue;
        const sourceTurn = roots.find((root) => root.id === sourceInputId);
        if (!sourceTurn) continue;
        if (!sourceTurn.turnCompleted && observation.waitForDuration !== false)
          continue;
        const visibleOutput = sourceTurn.visibleOutput;
        const disposition =
          observation.disposition === 'completed' && !visibleOutput
            ? 'no_output'
            : (observation.disposition ?? 'completed');
        await getAppAdvisorWatcherService().handleCanonicalChatTerminalEvent({
          ...common,
          kind: 'terminal',
          eventId: `${observation.id}:terminal`,
          occurredAt: observation.terminalAt,
          sourceInputAcceptedAt:
            observation.sourceInputAcceptedAt ?? observation.acceptedAt,
          disposition,
        });
        observation.terminalDelivered = true;
        record.watcherObservationsDirty = true;
      }
    } finally {
      const pending = observations.filter(
        (item) =>
          !item.terminalDelivered ||
          (item.startsChat && !item.startedDelivered),
      );
      if (pending.length !== observations.length) {
        observations.splice(0, observations.length, ...pending);
        record.watcherObservationsDirty = true;
      }
      await this.flushDirtyWatcherObservations(record);
    }
  }

  private openAuditTurn(
    record: RuntimeRecord,
    promptText: string | undefined,
  ): void {
    if (record.auditTurnOpen) {
      return;
    }
    record.auditTurnOpen = true;
    record.turnUsage = emptyTurnUsage();
    record.auditUserMessageId = `msg-terminal-${randomUUID()}`;
    getExecutionObservabilityIngest().startChatTurn({
      projectId: record.projectId,
      worktreeId: record.worktreeId,
      chatId: record.chatId,
      provider: 'claude',
      modelSource: 'claude-managed',
      executionHarness: CLAUDE_TERMINAL_EXECUTION_HARNESS,
      sdkSessionId: record.state.sdkSessionId,
      originalUserText: promptText ?? '',
      submittedText: promptText ?? '',
      planMode: false,
      isStandalone: record.projectId === STANDALONE_CHAT_PROJECT_ID,
      assistantMode: record.assistantMode,
      initiationSource: 'user',
      turnSource: record.presentationTurnSource ?? 'person',
      chatMode: 'terminal',
      model: record.model,
      userMessageId: record.auditUserMessageId,
    });
  }

  private async openTurnDiffCapture(record: RuntimeRecord): Promise<void> {
    if (
      record.turnDiffCaptureActive ||
      !record.state.sessionKey ||
      !shouldCaptureTerminalTurnDiff(record)
    ) {
      return;
    }
    record.turnDiffCaptureActive = true;
    try {
      record.turnDiffCaptureStart = captureTurnStart(
        record.state.sessionKey,
        record.projectId,
        record.worktreeId,
      );
      await record.turnDiffCaptureStart;
    } catch (error) {
      record.turnDiffCaptureActive = false;
      this.recordDiagnostic(record, 'terminal_turn_diff_capture_open_failure', {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      delete record.turnDiffCaptureStart;
    }
  }

  private async closeTurnDiffCapture(
    record: RuntimeRecord,
  ): Promise<TurnDiffData | undefined> {
    if (record.turnDiffCaptureStart)
      await record.turnDiffCaptureStart.catch(() => undefined);
    if (!record.turnDiffCaptureActive || !record.state.sessionKey) {
      return undefined;
    }
    record.turnDiffCaptureActive = false;
    const turnDiff =
      (await captureTurnEndAndDiff(record.state.sessionKey)) ?? undefined;
    if (turnDiff !== undefined && turnDiff.files.length > 0) {
      const target = resolveWorktreeTargetIds(
        record.projectId,
        record.worktreeId,
      );
      if (target) {
        scheduleCodeGraphBuild({
          ...target,
          reason: 'refresh',
          source: 'turn-diff',
        });
      }
    }
    return turnDiff;
  }

  private beginPlanTurn(record: RuntimeRecord): void {
    if (record.planTurnLease) {
      return;
    }
    const inherited = record.inheritedPlanTurnLease;
    record.inheritedPlanTurnLease = undefined;
    const scope = resolvePlanTurnScope(record.projectId, record.worktreeId);
    if (scope) {
      record.planTurnLease = getPlanFileSyncService().beginTurn(
        planChatTurnKey(record.projectId, record.worktreeId, record.chatId),
        scope,
      );
    }
    inherited?.end();
  }

  private endPlanTurn(record: RuntimeRecord): void {
    delete record.automationTurnInputId;
    if (record.presentationTurnId) {
      clearPresentationTurn(
        presentationChatKey({
          projectId: record.projectId,
          worktreeId: record.worktreeId,
          chatTabId: record.chatId,
        }),
        record.presentationTurnId,
      );
      record.presentationTurnId = undefined;
    }
    const leases = [record.planTurnLease, record.inheritedPlanTurnLease];
    record.planTurnLease = undefined;
    record.inheritedPlanTurnLease = undefined;
    for (const lease of leases) {
      lease?.end();
    }
  }

  private takePlanTurnLease(record: RuntimeRecord): PlanTurnLease | undefined {
    const lease = record.planTurnLease ?? record.inheritedPlanTurnLease;
    record.planTurnLease = undefined;
    record.inheritedPlanTurnLease = undefined;
    return lease;
  }

  private async settleDaemonPlanImplementationCancelled(
    record: RuntimeRecord,
  ): Promise<void> {
    const userMessageId =
      record.planImplementationUserMessageId ??
      record.pendingPlanImplementationUserMessageId;
    const sessionKey = record.state.sessionKey;
    if (userMessageId && sessionKey) {
      await (reportSavedPlan(record, userMessageId, 'cancelled') ??
        settleClaudeTerminalLaunchOnDaemon({
          scope: {
            workspaceId: record.projectId,
            worktreeId: record.worktreeId,
          },
          chatId: record.chatId,
          sessionKey,
          outcome: {
            kind: 'exited',
            planImplementationUserMessageId: userMessageId,
          },
        }));
    }
    if (record.planImplementationUserMessageId === userMessageId)
      delete record.planImplementationUserMessageId;
    if (record.pendingPlanImplementationUserMessageId === userMessageId)
      delete record.pendingPlanImplementationUserMessageId;
  }

  private async settleDaemonExitState(record: RuntimeRecord): Promise<void> {
    const sessionKey = record.state.sessionKey;
    if (!sessionKey) return;
    await settleClaudeTerminalLaunchOnDaemon({
      scope: { workspaceId: record.projectId, worktreeId: record.worktreeId },
      chatId: record.chatId,
      sessionKey,
      outcome: {
        kind: 'exited',
        exitState: toPortableClaudeTerminalState(record.state),
      },
    });
  }

  private async recordPlanImplementationPhase(
    record: RuntimeRecord,
    userMessageId: string,
    phase: 'started' | 'completed' | 'failed' | 'cancelled',
  ): Promise<boolean> {
    const saved = reportSavedPlan(record, userMessageId, phase);
    if (saved) return saved;
    const sessionKey = record.state.sessionKey;
    if (!sessionKey) return false;
    const settled = await settleClaudeTerminalLaunchOnDaemon({
      scope: { workspaceId: record.projectId, worktreeId: record.worktreeId },
      chatId: record.chatId,
      sessionKey,
      outcome: {
        kind: 'plan',
        phase,
        planImplementationUserMessageId: userMessageId,
      },
    });
    return settled?.planMatched === true;
  }

  private async settleDaemonTerminalExit(
    record: RuntimeRecord,
    exitCode: number | null,
  ): Promise<void> {
    const sessionKey = record.state.sessionKey;
    if (!sessionKey) return;
    await (this.hookTails.get(sessionKey) ?? Promise.resolve()).catch(
      () => undefined,
    );
    const exitState = toPortableClaudeTerminalState(record.state);
    const userMessageId =
      record.planImplementationUserMessageId ??
      record.pendingPlanImplementationUserMessageId;
    const planOutcome = exitCode === 0 ? 'cancelled' : 'failed';
    const savedPlanEnd =
      userMessageId === undefined
        ? undefined
        : reportSavedPlan(record, userMessageId, planOutcome);
    await Promise.all([
      savedPlanEnd,
      settleClaudeTerminalLaunchOnDaemon({
        scope: { workspaceId: record.projectId, worktreeId: record.worktreeId },
        chatId: record.chatId,
        sessionKey,
        outcome: {
          kind: 'exited',
          exitState,
          ...(userMessageId !== undefined && !savedPlanEnd
            ? { planImplementationUserMessageId: userMessageId, planOutcome }
            : {}),
        },
      }),
    ]);
    if (record.planImplementationUserMessageId === userMessageId)
      delete record.planImplementationUserMessageId;
    if (record.pendingPlanImplementationUserMessageId === userMessageId)
      delete record.pendingPlanImplementationUserMessageId;
  }

  private async settlePlanImplementation(
    record: RuntimeRecord,
    outcome: 'completed' | 'failed' | 'cancelled',
  ): Promise<void> {
    const userMessageId =
      record.planImplementationUserMessageId ??
      (outcome === 'completed'
        ? undefined
        : record.pendingPlanImplementationUserMessageId);
    if (!userMessageId) return;
    await this.recordPlanImplementationPhase(record, userMessageId, outcome);
    if (record.planImplementationUserMessageId === userMessageId)
      delete record.planImplementationUserMessageId;
    if (record.pendingPlanImplementationUserMessageId === userMessageId)
      delete record.pendingPlanImplementationUserMessageId;
  }

  private closeAuditTurn(
    record: RuntimeRecord,
    status: AgentAuditStatus,
    error?: string,
  ): void {
    record.hookTurnCeiling = undefined;
    if (!record.auditTurnOpen) {
      return;
    }
    record.auditTurnOpen = false;
    record.auditUserMessageId = undefined;
    const observability = getExecutionObservabilityIngest();
    observability.observeChatEvent(
      record.projectId,
      record.worktreeId,
      record.chatId,
      {
        type: 'result',
        usage: {
          input_tokens: record.turnUsage.inputTokens,
          output_tokens: record.turnUsage.outputTokens,
          cache_read_input_tokens: record.turnUsage.cacheReadInputTokens,
          cache_creation_input_tokens:
            record.turnUsage.cacheCreationInputTokens,
        },
      },
    );
    observability.completeChatTurn(
      record.projectId,
      record.worktreeId,
      record.chatId,
      status,
      error,
    );
    record.turnUsage = emptyTurnUsage();
  }

  private finalizeAuditTurnForHook(
    record: RuntimeRecord,
    hookEventName: ClaudeTerminalHookEventName,
  ): void {
    if (hookEventName === 'Stop') {
      this.closeAuditTurn(record, 'success');
    } else if (hookEventName === 'StopFailure') {
      this.closeAuditTurn(record, 'failure', 'Claude Code turn failed.');
    } else if (hookEventName === 'SessionEnd') {
      this.closeAuditTurn(record, 'interrupted', 'Claude Code session ended.');
    }
  }

  private scheduleIdleTtl(record: RuntimeRecord): void {
    if (record.interfaceMode !== 'auto') {
      return;
    }
    if (record.state.turnState !== 'idle') {
      return;
    }
    const key = runtimeKey(record.projectId, record.worktreeId, record.chatId);
    this.clearIdleTtl(key);
    const relaunch = record.relaunchWhenIdle === true;
    const timer = setTimeout(
      () => {
        this.idleTtlTimers.delete(key);
        const current = this.records.get(key);
        if (current !== record || current.state.turnState !== 'idle') {
          return;
        }
        void this.cleanupRecord(
          current,
          relaunch ? 'settings-change' : 'auto-idle-ttl',
        ).catch(() => undefined);
      },
      relaunch ? 0 : CLAUDE_TERMINAL_AUTO_IDLE_TTL_MS,
    );
    if (process.env.NODE_ENV !== 'test') {
      timer.unref?.();
    }
    this.idleTtlTimers.set(key, timer);
  }

  private clearIdleTtl(key: string): void {
    const timer = this.idleTtlTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.idleTtlTimers.delete(key);
    }
  }

  public relaunchForModAdmissionChange(scope: 'skipped' | 'all'): void {
    for (const record of Array.from(this.records.values())) {
      if (record.interfaceMode !== 'auto') continue;
      const { sessionKey } = record.state;
      if (
        scope === 'skipped' &&
        (sessionKey === undefined ||
          !shouldReloadForClaudeModChange(sessionKey, 'skipped'))
      ) {
        continue;
      }
      record.relaunchWhenIdle = true;
      this.syncIdleTtl(record);
    }
  }

  private syncIdleTtl(record: RuntimeRecord): void {
    if (record.state.turnState === 'idle') {
      this.scheduleIdleTtl(record);
    } else {
      this.clearIdleTtl(
        runtimeKey(record.projectId, record.worktreeId, record.chatId),
      );
    }
  }

  public async syncTranscript(
    input: TranscriptSyncRequest,
  ): Promise<TranscriptSyncResultWithMessages> {
    return syncClaudeTerminalTranscript(input);
  }

  private async syncTranscriptForHook(
    record: RuntimeRecord,
    input: HookStateUpdate,
    turnDiff?: TurnDiffData,
    fallbackTurnTimer?: TranscriptSyncRequest['fallbackTurnTimer'],
    turn?: Pick<TranscriptSyncRequest, 'turnWindow' | 'turnReplaced'>,
  ): Promise<TranscriptSyncResultWithMessages> {
    this.recordDiagnostic(record, 'terminal_transcript_sync_start', {
      transcriptPath: record.transcriptPath,
      eventType: input.hookEventName,
    });
    const { result } = await this.syncTranscriptForRecord(record, {
      projectId: record.projectId,
      worktreeId: record.worktreeId,
      chatId: record.chatId,
      sessionKey: input.sessionKey,
      sdkSessionId: record.state.sdkSessionId ?? '',
      transcriptPath: record.transcriptPath,
      hookEventName: input.hookEventName,
      hookPayload: input.hookPayload,
      ...(record.suppressDeferredToolsReloadContinuation
        ? { suppressDeferredToolsReloadContinuation: true }
        : {}),
      ...(turnDiff ? { turnDiff } : {}),
      ...(fallbackTurnTimer ? { fallbackTurnTimer } : {}),
      ...turn,
    });
    this.recordDiagnostic(record, 'terminal_transcript_sync_end', {
      transcriptPath: result.transcriptPath,
      importedEventCount: result.importedEventCount,
      compactionAppended: result.compactionAppended,
      eventType: input.hookEventName,
      error: result.errors?.join('\n'),
    });
    if (result.errors && result.errors.length > 0) {
      this.recordDiagnostic(record, 'terminal_transcript_sync_failure', {
        transcriptPath: result.transcriptPath,
        importedEventCount: result.importedEventCount,
        compactionAppended: result.compactionAppended,
        eventType: input.hookEventName,
        error: result.errors.join('\n'),
      });
    }
    if (result.compactionAppended) {
      this.recordDiagnostic(record, 'terminal_compaction_appended', {
        transcriptPath: result.transcriptPath,
        importedEventCount: result.importedEventCount,
        compactionAppended: true,
        eventType: input.hookEventName,
      });
    }
    return result;
  }

  private async syncTranscriptForRecord(
    record: RuntimeRecord,
    input: TranscriptSyncRequest,
  ): Promise<ProcessedTranscriptSyncResult> {
    const key = runtimeKey(record.projectId, record.worktreeId, record.chatId);
    for (
      let existing = this.inflightTranscriptSyncs.get(key);
      existing;
      existing = this.inflightTranscriptSyncs.get(key)
    ) {
      if (!input.turnDiff && !input.fallbackTurnTimer) return existing;
      await existing.catch(() => undefined);
    }
    const wasRecovering = this.recoveringWatchers.has(key);
    this.recoveringWatchers.add(key);
    const pending = this.syncTranscript(input)
      .then(async (result) => {
        const event = await this.processTranscriptSyncResult(record, result);
        return {
          result,
          ...(event ? { event } : {}),
        };
      })
      .finally(() => {
        if (this.inflightTranscriptSyncs.get(key) === pending) {
          this.inflightTranscriptSyncs.delete(key);
        }
        if (!wasRecovering) this.recoveringWatchers.delete(key);
      });
    this.inflightTranscriptSyncs.set(key, pending);
    return pending;
  }

  private async processTranscriptSyncResult(
    record: RuntimeRecord,
    result: TranscriptSyncResultWithMessages,
  ): Promise<ClaudeTerminalTranscriptSyncEventData | undefined> {
    this.feedAuditTranscriptEvents(record, result);
    const event = await this.emitTranscriptSyncResult(record, result);
    this.maybeScheduleChatSummary(record, result);
    await this.publishWatcherObservations(record, result);
    return event;
  }

  private feedAuditTranscriptEvents(
    record: RuntimeRecord,
    result: TranscriptSyncResultWithMessages,
  ): void {
    if (!record.auditTurnOpen) {
      return;
    }
    const observability = getExecutionObservabilityIngest();
    let importedEvents: unknown[] = Array.isArray(result.importedEvents)
      ? result.importedEvents
      : [];
    if (result.replayedFromStart === true) {
      const newMessageIds = new Set(
        result.importedMessages.map((message) => message.id),
      );
      importedEvents = importedEvents.filter((event) => {
        const eventId =
          getStringField(event, 'uuid') ??
          getStringField(event, 'id') ??
          getStringField(event, 'message_id');
        return eventId !== undefined && newMessageIds.has(eventId);
      });
    }
    for (const event of importedEvents) {
      accumulateTurnUsage(record.turnUsage, event);
      observability.observeChatEvent(
        record.projectId,
        record.worktreeId,
        record.chatId,
        event,
      );
    }
  }

  private maybeScheduleChatSummary(
    record: RuntimeRecord,
    result: TranscriptSyncResultWithMessages,
  ): void {
    if (
      !result.importedMessages.some(
        (message) => message.role === 'user' && message.hidden !== true,
      )
    )
      return;
    if (routesTerminalTranscriptToDaemon()) {
      this.chatSummaryScheduler({
        projectId: record.projectId,
        worktreeId: record.worktreeId,
        chatId: record.chatId,
        workOwner: resolveSessionWorkOwner(record),
        daemonStored: true,
      });
      return;
    }
    void getChatStateService()
      .getInitialChatTitlePrompt(
        { projectId: record.projectId, worktreeId: record.worktreeId },
        record.chatId,
      )
      .then((prompt) => {
        if (prompt === null) return;
        this.chatSummaryScheduler({
          projectId: record.projectId,
          worktreeId: record.worktreeId,
          chatId: record.chatId,
          workOwner: resolveSessionWorkOwner(record),
        });
      })
      .catch((error: unknown) => {
        // eslint-disable-next-line no-console
        console.warn('[chat-summary] Terminal naming check failed', error);
      });
  }

  private async emitTranscriptSyncResult(
    record: RuntimeRecord,
    result: TranscriptSyncResultWithMessages,
  ): Promise<ClaudeTerminalTranscriptSyncEventData | undefined> {
    const {
      importedMessages,
      importedEvents: _importedEvents,
      lifecycleMessages: _lifecycleMessages,
      rootTurns: _rootTurns,
      transcriptReadComplete: _transcriptReadComplete,
      ...publicResult
    } = result;
    void _importedEvents;
    void _lifecycleMessages;
    void _rootTurns;
    void _transcriptReadComplete;
    let eventData: ClaudeTerminalTranscriptSyncEventData | undefined;
    if (
      importedMessages.length > 0 ||
      result.settingsSync !== undefined ||
      result.turnDiffs !== undefined
    ) {
      eventData = {
        type: 'claude_terminal_transcript_sync',
        messages: importedMessages,
        importedEventCount: result.importedEventCount,
        ...(result.transcriptPath
          ? { transcriptPath: result.transcriptPath }
          : {}),
        ...(typeof result.replayedFromStart === 'boolean'
          ? { replayedFromStart: result.replayedFromStart }
          : {}),
        ...(typeof result.compactionAppended === 'boolean'
          ? { compactionAppended: result.compactionAppended }
          : {}),
        ...(result.settingsSync ? { settingsSync: result.settingsSync } : {}),
        ...(result.turnDiffs ? { turnDiffs: result.turnDiffs } : {}),
        ...(result.errors ? { errors: result.errors } : {}),
      };
      if (!routesTerminalTranscriptToDaemon()) {
        await getChatStateService().ingestProviderEvent({
          projectId: record.projectId,
          worktreeId: record.worktreeId,
          chatId: record.chatId,
          data: eventData,
          source: 'terminal',
        });
        this.eventSender(IPC_CHANNELS.chatEvent, {
          projectId: record.projectId,
          worktreeId: record.worktreeId,
          chatId: record.chatId,
          data: eventData,
        });
      }
    }
    this.eventSender(IPC_CHANNELS.claudeTerminalSyncCompleted, publicResult);
    return eventData;
  }

  private clearTrailingSync(key: string): void {
    clearTimeout(this.trailingSyncTimers.get(key));
    this.trailingSyncTimers.delete(key);
  }

  private scheduleTrailingTranscriptSync(
    record: RuntimeRecord,
    input: HookStateUpdate,
    attempt = 1,
  ): void {
    if (this.watcherRecoveryStopped) return;
    const key = runtimeKey(record.projectId, record.worktreeId, record.chatId);
    const existingTimer = this.trailingSyncTimers.get(key);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }
    const timer = setTimeout(() => {
      this.trailingSyncTimers.delete(key);
      const current = this.records.get(key);
      if (!current && record.state.turnState === 'exited') {
        void this.resumePendingObservations(record)
          .then(() => readTerminalWatcherObservations(record.runtimeDir))
          .then((observations) => {
            if (
              attempt < MAX_TRAILING_TRANSCRIPT_SYNC_ATTEMPTS &&
              observations.some(
                (item) => item.terminalAt && !item.terminalDelivered,
              )
            )
              this.scheduleTrailingTranscriptSync(record, input, attempt + 1);
          })
          .catch((error: unknown) => {
            this.recordDiagnostic(record, 'terminal_transcript_sync_failure', {
              error: error instanceof Error ? error.message : String(error),
            });
            if (attempt < MAX_TRAILING_TRANSCRIPT_SYNC_ATTEMPTS)
              this.scheduleTrailingTranscriptSync(record, input, attempt + 1);
          });
        return;
      }
      if (!current || current.state.sessionKey !== input.sessionKey) return;
      void this.syncTranscriptForHook(current, input)
        .then((result) => {
          current.state = {
            ...current.state,
            lastSyncAt: Date.now(),
          };
          this.emitState(current);
          if (
            attempt < MAX_TRAILING_TRANSCRIPT_SYNC_ATTEMPTS &&
            (!importedTurnCompletionMessage(result) ||
              current.watcherObservations?.some(
                (item) => item.terminalAt && !item.terminalDelivered,
              ))
          ) {
            this.scheduleTrailingTranscriptSync(current, input, attempt + 1);
          }
        })
        .catch((error: unknown) => {
          if (attempt < MAX_TRAILING_TRANSCRIPT_SYNC_ATTEMPTS)
            this.scheduleTrailingTranscriptSync(current, input, attempt + 1);
          this.recordDiagnostic(current, 'terminal_transcript_sync_failure', {
            transcriptPath: current.transcriptPath,
            eventType: input.hookEventName,
            error: error instanceof Error ? error.message : String(error),
          });
        });
    }, TRAILING_TRANSCRIPT_SYNC_DELAY_MS);
    if (process.env.NODE_ENV !== 'test') {
      timer.unref?.();
    }
    this.trailingSyncTimers.set(key, timer);
  }

  public async shutdown(
    options: { recordInterrupted?: boolean } = {},
  ): Promise<void> {
    this.watcherRecoveryStopped = true;
    stopTerminalWatcherRecovery();
    for (const timer of Array.from(this.trailingSyncTimers.values()))
      clearTimeout(timer);
    this.trailingSyncTimers.clear();
    const failures: unknown[] = [];
    if (options.recordInterrupted) {
      this.shutdownStarted = true;
      await Promise.allSettled(this.inflightLaunches.values());
      const records = Array.from(this.records.values());
      const interrupted = records.filter((record) =>
        ['running', 'starting'].includes(record.state.turnState),
      );
      const { recordInterruptedChats } =
        await import('../lib/usage-limited-chats-registry');
      const { isRealWorkspaceTarget } =
        await import('@canopy/desktop-shared/node/lib/chat-targets');
      try {
        await recordInterruptedChats(
          interrupted
            .map((record) => ({
              projectId: record.projectId,
              worktreeId: record.worktreeId,
              chatId: record.chatId,
              provider: 'claude' as const,
              detectedAt: Date.now(),
              resumeReason: 'app_shutdown' as const,
              workspaceName: '',
              chatTitle: '',
            }))
            .filter(isRealWorkspaceTarget),
        );
      } catch (error) {
        failures.push(error);
      }
      const interruptedStops = await Promise.allSettled(
        interrupted.map(async (record) => {
          if (record.state.turnState === 'running' && record.state.terminalId) {
            workerTerminal.write(record.state.terminalId, '\u001b');
            const deadline = Date.now() + 10_000;
            while (
              record.state.turnState === 'running' ||
              record.interruptSettling
            ) {
              if (Date.now() >= deadline)
                throw new Error(
                  'Claude terminal did not acknowledge shutdown interruption',
                );
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
          }
          const key = runtimeKey(
            record.projectId,
            record.worktreeId,
            record.chatId,
          );
          await this.inflightTranscriptSyncs.get(key);
          const result = await this.syncTranscriptForChat(record);
          if (result.errors?.length) throw new Error(result.errors.join('\n'));
        }),
      );
      for (const result of interruptedStops) {
        if (result.status === 'rejected') failures.push(result.reason);
      }
    }
    const cleanupResults = await Promise.allSettled(
      Array.from(this.records.values()).map((record) =>
        this.cleanup({
          projectId: record.projectId,
          worktreeId: record.worktreeId,
          chatId: record.chatId,
          reason: 'app-shutdown',
        }),
      ),
    );
    for (const result of cleanupResults) {
      if (result.status === 'rejected') failures.push(result.reason);
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      throw new Error(
        `Claude terminal shutdown failed: ${failures.map((failure) => String(failure)).join('; ')}`,
      );
    }
  }

  private handleTerminalEvent(event: WorkerTerminalEvent): void {
    if (event.type === 'firstOutput') {
      this.noteFirstTerminalOutput(event.payload.terminalId);
      return;
    }
    if (event.type === 'interruptHint') {
      this.handleTerminalInterruptHint(event.payload);
      return;
    }
    if (event.type === 'runningChanged') {
      this.handleTerminalRunningChanged(event.payload);
      return;
    }
    if (event.type !== 'exit') return;
    const payload = event.payload;
    this.pendingFirstOutputTerminalIds.delete(payload.terminalId);
    const record = this.recordsByTerminalId.get(payload.terminalId);
    if (!record) return;
    const key = runtimeKey(record.projectId, record.worktreeId, record.chatId);
    this.recordsByTerminalId.delete(payload.terminalId);
    this.disposeSessionResources(record);
    this.closeAuditTurn(
      record,
      'interrupted',
      'Claude Code terminal process exited mid-turn.',
    );
    this.endPlanTurn(record);
    if (this.records.get(key) === record) {
      this.endBotTerminalTurn(record);
      forgetBotTerminalInput(record);
      forgetTerminalInput(record);
    }
    void this.advance(record, { kind: 'exit' }).catch((error: unknown) => {
      logMainProcessWarn(
        '[claude-terminal] Could not release exited session:',
        error,
      );
    });
    record.state = { ...record.state, turnState: 'exited' };
    this.recordDiagnostic(record, 'claude_terminal_process_exit', {
      turnActive: false,
      exitCode: payload.exitCode,
      signal: toNodeSignal(payload.signal),
    });
    if (record.state.sessionKey) {
      const server = getDesktopIntegrationServer();
      server.unregisterCanopyWorktreeSessionRoute(record.state.sessionKey);
      server.unregisterMcpProxyRoutesForSession(record.state.sessionKey);
    }
    record.ledgerTools?.dispose();
    record.ledgerTools = undefined;
    this.closeDaemonHooks(record);
    record.turnCalls?.abort();
    if (this.records.get(key) !== record) return;
    this.clearIdleTtl(key);
    if (this.keepsWatcherNotes(record)) this.clearTrailingSync(key);
    void this.removeRuntimeArtifacts(record, 'manual').catch((error) => {
      this.recordDiagnostic(record, 'claude_terminal_process_error', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
    const exitedAt = Date.now();
    const { sessionKey, terminalId } = record.state;
    const noted = this.closeExitedWatcherNote(
      record,
      payload.exitCode,
      exitedAt,
    );
    const settled = this.settleDaemonTerminalExit(
      record,
      payload.exitCode,
    ).catch((error: unknown) => {
      this.recordDiagnostic(record, 'claude_terminal_process_error', {
        error: error instanceof Error ? error.message : String(error),
      });
      if (sessionKey)
        oweClaudeTerminalExit(
          {
            projectId: record.projectId,
            worktreeId: record.worktreeId,
            chatId: record.chatId,
            sessionKey,
            ...(terminalId !== undefined && { terminalId }),
            exitedAt,
          },
          error,
        );
    });
    void Promise.all([noted, settled]).then(([hadOpenTurn]) =>
      this.tellExitedWatcherTurn(
        record,
        payload.exitCode,
        exitedAt,
        hadOpenTurn,
      ),
    );
    if (this.records.get(key) === record) this.records.delete(key);
    this.emitState(record);
  }

  private keepsWatcherNotes(record: RuntimeRecord): boolean {
    const key = runtimeKey(record.projectId, record.worktreeId, record.chatId);
    const current = this.records.get(key);
    return (
      (current === undefined || current === record) &&
      !this.inflightLaunches.has(key)
    );
  }

  private async closeExitedWatcherNote(
    record: RuntimeRecord,
    exitCode: number | null,
    exitedAt: number,
  ): Promise<boolean> {
    const hooks = this.hookTails.get(record.state.sessionKey ?? '');
    if (hooks) await hooks.catch(() => undefined);
    if (!this.keepsWatcherNotes(record)) return false;
    this.clearTrailingSync(
      runtimeKey(record.projectId, record.worktreeId, record.chatId),
    );
    if (!record.watcherObservations?.some((item) => !item.terminalAt))
      return false;
    await this.observeWatcherTerminal(
      record,
      exitCode === 0 ? 'interrupted' : 'error',
      false,
      exitedAt,
    );
    return true;
  }

  private async tellExitedWatcherTurn(
    record: RuntimeRecord,
    exitCode: number | null,
    exitedAt: number,
    hadOpenTurn: boolean,
  ): Promise<void> {
    if (hadOpenTurn && this.keepsWatcherNotes(record))
      await this.settleExitedWatcherTurn(record, exitCode, exitedAt).catch(
        (error: unknown) => {
          logMainProcessWarn(
            '[claude-terminal] Could not import a turn its terminal cut off:',
            error,
          );
        },
      );
    recoverTerminalWatchers(record);
  }

  private async settleExitedWatcherTurn(
    record: RuntimeRecord,
    exitCode: number | null,
    exitedAt: number,
  ): Promise<void> {
    await this.observeWatcherTerminal(
      record,
      exitCode === 0 ? 'interrupted' : 'error',
      false,
      exitedAt,
    );
    if (!record.transcriptPath && record.state.sdkSessionId && record.cwd) {
      record.transcriptPath = await resolveClaudeCodeSessionTranscriptPath(
        record.state.sdkSessionId,
        record.cwd,
      );
    }
    await this.syncTranscriptForHook(
      record,
      {
        sessionKey: record.state.sessionKey ?? '',
        hookEventName: 'SessionEnd',
        hookPayload: { exitCode },
      },
      undefined,
      {
        id: `terminal-exit:${record.state.sessionKey}:${record.state.startedAt}`,
        startedAt: record.state.startedAt,
        completedAt: Date.now(),
      },
    );
  }

  private reconcilePlacedTerminalEvents(
    record: RuntimeRecord,
    terminalId: string,
  ): void {
    if (!workerTerminal.get(terminalId)) {
      this.handleTerminalEvent({
        type: 'exit',
        payload: {
          projectId: record.projectId,
          worktreeId: record.worktreeId,
          terminalId,
          kind: 'claude-code',
          exitCode: null,
          signal: WORKER_TERMINAL_LOST_SIGNAL,
        },
      });
      return;
    }
    if (workerTerminal.hasOutput(terminalId))
      this.noteFirstTerminalOutput(terminalId);
  }

  private noteFirstTerminalOutput(terminalId: string): void {
    if (!this.pendingFirstOutputTerminalIds.has(terminalId)) {
      return;
    }
    this.pendingFirstOutputTerminalIds.delete(terminalId);
    const record = this.currentTerminalRecord(terminalId);
    if (!record || record.state.firstOutputAt !== undefined) {
      return;
    }
    const now = Date.now();
    void this.publishFirstOutput(record, now).catch((error: unknown) => {
      logMainProcessWarn(
        '[claude-terminal] Could not record first output:',
        error,
      );
    });
  }

  private async publishFirstOutput(
    record: RuntimeRecord,
    now: number,
  ): Promise<void> {
    if (!(await this.advance(record, { kind: 'firstOutput', at: now }))) return;
    this.emitState(record);
    this.recordDiagnostic(record, 'claude_terminal_first_output', {
      ...(record.spawnedAt !== undefined
        ? { elapsedMs: now - record.spawnedAt }
        : {}),
    });
  }

  private handleTerminalRunningChanged(
    payload: TerminalRunningChangedEvent,
  ): void {
    if (payload.running || payload.interruptedByUser !== true) {
      return;
    }
    this.settleObservedInterrupt(
      payload.terminalId,
      'terminal-running-changed',
    );
  }

  private handleTerminalInterruptHint(payload: TerminalInterruptHint): void {
    const record = this.currentTerminalRecord(payload.terminalId);
    if (
      payload.repeated &&
      record &&
      (record.unacknowledgedPrompt !== undefined ||
        terminalPromptUnseen(record))
    )
      return;
    this.settleObservedInterrupt(payload.terminalId, 'terminal-output');
  }

  private settleObservedInterrupt(
    terminalId: string,
    source: Exclude<InterruptSource, 'renderer-escape'>,
  ): void {
    const record = this.currentTerminalRecord(terminalId);
    const target = record && interruptTarget(record);
    if (!record || !target || record.interruptSettling) return;
    void this.settleUserInterruptedTurn(
      record,
      source,
      target,
      this.settleInterruptOnDaemon(
        record,
        target,
        admitObservedClaudeTerminalInterrupt,
      ),
    ).catch((error: unknown) => {
      this.recordDiagnostic(record, 'claude_terminal_process_error', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  private separateNextPromptCalls(record: RuntimeRecord): void {
    const stopped = record.askedInterrupt;
    if (
      !stopped?.turnCalls ||
      stopped.turnCalls.signal.aborted ||
      record.turnCalls !== stopped.turnCalls ||
      !promptReplacedInterruptTarget(record, stopped)
    )
      return;
    record.turnCalls?.abort();
    record.turnCalls = new AbortController();
  }

  private releaseInterruptedPlan(record: RuntimeRecord): void {
    const userMessageId =
      record.planImplementationUserMessageId ??
      record.pendingPlanImplementationUserMessageId;
    if (!userMessageId) return;
    if (record.planImplementationUserMessageId === userMessageId)
      delete record.planImplementationUserMessageId;
    if (record.pendingPlanImplementationUserMessageId === userMessageId)
      delete record.pendingPlanImplementationUserMessageId;
    refuseSavedPlan(record, userMessageId);
  }

  private cancelStoppedPlan(record: RuntimeRecord, planId: string): void {
    if (record.planImplementationUserMessageId !== planId) return;
    delete record.planImplementationUserMessageId;
    void this.recordPlanImplementationPhase(record, planId, 'cancelled').catch(
      (error: unknown) => {
        logMainProcessWarn(
          '[claude-terminal] Could not record a stopped plan as cancelled:',
          error,
        );
      },
    );
  }

  private async settleUserInterruptedTurn(
    record: RuntimeRecord,
    source: InterruptSource,
    target: InterruptTarget,
    settled: Promise<boolean> = Promise.resolve(true),
  ): Promise<void> {
    const previous = record.interruptSettling;
    if (
      previous &&
      (source !== 'renderer-escape' ||
        isSameInterruptTarget(previous.target, target))
    )
      return;
    const {
      sessionKey,
      startedAt,
      interruptedAt,
      auditUserMessageId,
      planUserMessageId: stoppedPlanId,
    } = target;
    const key = runtimeKey(record.projectId, record.worktreeId, record.chatId);
    const settling: NonNullable<RuntimeRecord['interruptSettling']> = {
      target,
      successor: projectedSuccessor(record, target),
    };
    const isHosted = (): boolean =>
      this.records.get(key) === record &&
      record.state.sessionKey === sessionKey;
    const ownsSettlement = (): boolean =>
      isHosted() && record.interruptSettling === settling;
    const turnReplaced = (): boolean =>
      currentSubmission(record, sessionKey) !== target.submission;
    record.interruptSettling = settling;
    if (!promptReplacedInterruptTarget(record, target)) {
      record.turnCalls?.abort();
      this.endBotTerminalTurn(record);
    }
    try {
      const taken = await settled;
      if (!ownsSettlement()) return;
      if (
        !taken &&
        !settling.successor &&
        !promptReplacedInterruptTarget(record, target)
      )
        return;
      const end: TurnEnd = {
        at: interruptedAt,
        stopped: true,
        submission: target.submission,
        replaced: true,
      };
      const turnWindow = endTurn(record, end);
      const closing = this.closeTurnDiffCapture(record).catch(
        (error: unknown) => {
          this.recordDiagnostic(record, 'claude_terminal_process_error', {
            error: error instanceof Error ? error.message : String(error),
          });
          return undefined;
        },
      );
      if (taken) this.releaseInterruptedPlan(record);
      else if (stoppedPlanId !== undefined)
        this.cancelStoppedPlan(record, stoppedPlanId);
      if (ownsSettlement()) {
        await this.observeWatcherTerminal(
          record,
          'interrupted',
          false,
          interruptedAt,
        );
        if (
          promptReplacedInterruptTarget(record, target) &&
          !record.deferredToolsReloadContinuation
        )
          await this.acceptWatcherInput(record, Date.now());
      }
      const turnDiff = await closing;
      if (ownsSettlement() && record.state.turnState !== 'running') return;
      if (INTERRUPT_TRANSCRIPT_SYNC_DELAY_MS > 0) {
        await new Promise((resolve) =>
          setTimeout(resolve, INTERRUPT_TRANSCRIPT_SYNC_DELAY_MS),
        );
      }
      if (!isHosted()) return;
      if (!record.transcriptPath && record.state.sdkSessionId && record.cwd) {
        record.transcriptPath = await resolveClaudeCodeSessionTranscriptPath(
          record.state.sdkSessionId,
          record.cwd,
        );
      }
      if (!isHosted()) return;
      const syncInput: HookStateUpdate = {
        sessionKey,
        hookEventName: 'SessionEnd',
        hookPayload: { source },
      };
      const fallbackTurnTimer = {
        id: `claude-terminal-interrupted-turn:${sessionKey}:${interruptedAt}`,
        startedAt: Math.min(
          Math.max(startedAt, turnWindow.after),
          interruptedAt,
        ),
        completedAt: interruptedAt,
      };
      try {
        const result = await this.syncTranscriptForHook(
          record,
          syncInput,
          turnDiff,
          fallbackTurnTimer,
          { turnWindow, turnReplaced },
        );
        end.replaced = turnReplaced();
        if (
          !importedTurnCompletionMessage(result) ||
          record.watcherObservations?.some(
            (item) => item.terminalAt && !item.terminalDelivered,
          )
        ) {
          this.scheduleTrailingTranscriptSync(record, syncInput);
        }
      } catch (error) {
        this.recordDiagnostic(record, 'terminal_transcript_sync_failure', {
          transcriptPath: record.transcriptPath,
          eventType: source,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (!ownsSettlement()) return;
      if (!matchesInterruptTarget(record, target)) {
        const { successor } = settling;
        if (
          (successor || promptReplacedInterruptTarget(record, target)) &&
          holdsInterruptedAuditTurn(record, target)
        ) {
          this.closeAuditTurn(
            record,
            'interrupted',
            'Claude Code turn interrupted by user.',
          );
          if (!successor) return;
          this.openAuditTurn(
            record,
            successor.text && stripTerminalPresentationMarker(successor.text),
          );
          delete record.interruptSettling;
          await this.openTurnDiffCapture(record);
        }
        return;
      }
      const projection = await this.advanceTurnState(record, {
        kind: 'interrupt',
        startedAt,
        at: Date.now(),
      });
      if (
        projection === 'detached' ||
        !ownsSettlement() ||
        record.state.startedAt !== startedAt ||
        record.auditUserMessageId !== auditUserMessageId
      )
        return;
      this.closeAuditTurn(
        record,
        'interrupted',
        'Claude Code turn interrupted by user.',
      );
      this.endPlanTurn(record);
      if (projection !== 'updated') return;
      this.emitState(record);
      this.recordDiagnostic(record, 'terminal_turn_idle', {
        turnActive: false,
        eventType: source,
      });
      this.syncIdleTtl(record);
    } finally {
      if (record.interruptSettling === settling)
        delete record.interruptSettling;
    }
  }

  private emitState(record: RuntimeRecord): void {
    this.eventSender(IPC_CHANNELS.claudeTerminalStateChanged, {
      ...record.state,
      projectId: record.projectId,
      worktreeId: record.worktreeId,
      chatId: record.chatId,
    });
  }

  private async removeRuntimeArtifacts(
    record: RuntimeRecord,
    reason: ClaudeTerminalCleanupReason,
  ): Promise<void> {
    if (reason === 'chat-closed' || reason === 'worktree-deletion') {
      await rm(terminalWatcherObservationsPath(record.runtimeDir), {
        force: true,
      });
      await rm(record.runtimeDir, { recursive: true, force: true });
      return;
    }
    await rm(path.join(record.runtimeDir, `${BRAND.internalName}-mcp.json`), {
      force: true,
    });
  }

  private async openDaemonHookSession(
    record: RuntimeRecord,
    launch: {
      readonly sessionKey: string;
      readonly authToken: string;
      readonly runtimeDir: string;
      readonly files: readonly ClaudeTerminalRuntimeFile[];
      readonly env: Readonly<Record<string, string>>;
      readonly cwd: string;
      readonly sessionRules: readonly ApprovalRule[];
      readonly codeGraph: boolean;
      readonly cardWindow: () => BrowserWindow | null;
    },
  ): Promise<void> {
    const scope = {
      projectId: record.projectId,
      worktreeId: record.worktreeId,
      chatId: record.chatId,
    };
    if (
      Object.values(launch.env).includes(launch.authToken) ||
      launch.files.some((file) => file.content.includes(launch.authToken))
    )
      throw new Error('The terminal launch carried its route token.');
    const policyWorkspaceId = approvalPolicyWorkspaceId(scope);
    const [fileWrite, writeOnly] = await Promise.all([
      protectedApprovalFileWritePaths(policyWorkspaceId, launch.cwd),
      protectedApprovalWriteOnlyPaths(policyWorkspaceId, launch.cwd),
    ]);
    const launchId = randomUUID();
    const sentMode = record.approvalMode ?? 'ask';
    vouchClaudeTerminalLaunch(launchId, {
      sessionKey: launch.sessionKey,
      scope,
      token: launch.authToken,
    });
    try {
      await openDaemonClaudeTerminalSession({
        scope,
        sessionKey: launch.sessionKey,
        launchId,
        runtimeDir: launch.runtimeDir,
        files: launch.files.map(({ path: name, content, mode }) => ({
          path: name,
          content,
          mode,
        })),
        approval: {
          mode: sentMode,
          planMode: record.planMode,
          sessionRules: toPortableLaunchSessionRules(launch.sessionRules),
          workspaceRoot: launch.cwd,
          protectedPaths: { fileWrite, writeOnly },
        },
        advisories: {
          codeGraph: launch.codeGraph,
          ledger: record.ledgerTools !== undefined,
        },
      });
    } catch (error) {
      void closeDaemonClaudeTerminalSession(scope, launch.sessionKey).catch(
        () => undefined,
      );
      throw error;
    } finally {
      withdrawClaudeTerminalLaunch(launchId);
    }
    record.daemonHooks = {
      scope,
      sessionKey: launch.sessionKey,
      cardWindow: launch.cardWindow,
    };
    if ((record.approvalMode ?? 'ask') !== sentMode)
      await updateDaemonClaudeTerminalSession({
        scope,
        sessionKey: launch.sessionKey,
        approvalMode: record.approvalMode ?? 'ask',
      });
  }

  private closeDaemonHooks(record: RuntimeRecord): void {
    const hooks = record.daemonHooks;
    if (!hooks) return;
    record.daemonHooks = undefined;
    void closeDaemonClaudeTerminalSession(hooks.scope, hooks.sessionKey).catch(
      () => undefined,
    );
  }

  private daemonHookRecord(request: {
    readonly sessionKey: string;
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  }): RuntimeRecord | undefined {
    const record = Array.from(this.records.values()).find(
      (candidate) => candidate.daemonHooks?.sessionKey === request.sessionKey,
    );
    return record &&
      record.projectId === request.projectId &&
      record.worktreeId === request.worktreeId &&
      record.chatId === request.chatId
      ? record
      : undefined;
  }

  public async presentDaemonApprovalCard(
    request: Extract<
      WorkerAgentHostActionRequest,
      { kind: 'claudeTerminal.approval.card' }
    >,
    signal: AbortSignal,
  ): Promise<
    Extract<
      WorkerAgentHostResult,
      { status: 'claudeTerminal.approval.answer' }
    >['decision']
  > {
    const { presentation } = request;
    const record = this.daemonHookRecord({
      sessionKey: request.sessionKey,
      projectId: presentation.projectId,
      worktreeId: presentation.worktreeId,
      chatId: presentation.chatId,
    });
    if (!record?.daemonHooks || signal.aborted) return null;
    let requestId: string | undefined;
    const withdraw = (): void => {
      if (requestId !== undefined)
        cancelApproval(requestId, 'approval_withdrawn');
    };
    signal.addEventListener('abort', withdraw, { once: true });
    try {
      const bridged = await requestApprovalDecision({
        sessionKey: request.sessionKey,
        event: {
          surface: 'chat',
          projectId: presentation.projectId,
          worktreeId: presentation.worktreeId,
          chatId: presentation.chatId,
          provider: 'claude',
          title: presentation.title,
          ...(presentation.description !== undefined && {
            description: presentation.description,
          }),
          details: presentation.details,
          ...(request.suggestedTarget !== undefined && {
            suggestedTarget: request.suggestedTarget,
          }),
          ...(presentation.toolUseId !== undefined && {
            toolUseId: presentation.toolUseId,
          }),
        },
        getWindow: record.daemonHooks.cardWindow,
        revalidate: () => Promise.resolve('prompt'),
        onRegistered: (id) => {
          requestId = id;
          if (signal.aborted) withdraw();
        },
        timeoutMs: CLAUDE_TERMINAL_APPROVAL_PROMPT_TIMEOUT_MS,
      });
      if (bridged.kind !== 'decision') return null;
      const { decision } = bridged;
      const target =
        decision.target !== undefined &&
        decision.target.kind !== 'browser-upload'
          ? decision.target
          : undefined;
      return {
        behavior: decision.behavior,
        scope: target === undefined ? 'once' : decision.scope,
        ...(target !== undefined && { target }),
        ...(decision.message !== undefined && {
          message: decision.message.slice(0, 4_096),
        }),
        ...(decision.stopTurn === true && { stopTurn: true }),
      };
    } catch {
      return null;
    } finally {
      signal.removeEventListener('abort', withdraw);
    }
  }

  public async daemonCodeGraphFacts(
    request: Extract<
      WorkerAgentHostActionRequest,
      { kind: 'claudeTerminal.codeGraph.context' }
    >,
  ): Promise<{
    context: string | null;
    orientationCurrent: boolean;
  }> {
    const record = this.daemonHookRecord(request);
    const none = { context: null, orientationCurrent: true };
    if (!record) return none;
    if (request.hookEventName === 'SubagentStart')
      return record.codeGraphAvailableThisTurn
        ? {
            context: CLAUDE_CODE_GRAPH_STEERING_CONTEXT,
            orientationCurrent: false,
          }
        : none;
    const toolName = request.toolName;
    const toolInput = request.toolInput;
    if (toolName === undefined || !isUnknownRecord(toolInput)) return none;
    if (
      (toolName === 'Read' ||
        toolName === 'Grep' ||
        toolName === 'Glob' ||
        toolName === 'Bash') &&
      record.codeGraphAvailableThisTurn === true &&
      record.codeGraphCustomSourceExtensionsThisTurn === undefined
    ) {
      record.codeGraphCustomSourceExtensionsThisTurn =
        await loadConfiguredClaudeCodeGraphSourceExtensions({
          projectId: record.projectId,
          worktreeId: record.worktreeId,
        });
    }
    const steering = await claudeCodeGraphOrientation.steerToolUse(
      {
        projectId: record.projectId,
        worktreeId: record.worktreeId,
        chatId: record.chatId,
        cwd: record.cwd ?? '',
        turn: record.codeGraphOrientationTurn,
      },
      {
        toolName,
        toolInput,
        cwd: record.cwd ?? '',
        graphAvailable: record.codeGraphAvailableThisTurn === true,
        customSourceExtensions: record.codeGraphCustomSourceExtensionsThisTurn,
        orientationBlocked: false,
      },
    );
    if (!steering) return none;
    return {
      context: steering.context,
      orientationCurrent: steering.decision === 'advise',
    };
  }

  public async daemonPromptFacts(
    request: Extract<
      WorkerAgentHostActionRequest,
      { kind: 'claudeTerminal.prompt.facts' }
    >,
  ): Promise<{ ledgerHint: string | null; botModesGovern: boolean }> {
    const record = this.daemonHookRecord(request);
    const hint = record?.ledgerTools
      ? await record.ledgerTools.assignmentHint().catch(() => undefined)
      : undefined;
    return {
      ledgerHint: hint ? hint.slice(0, 65_536) : null,
      botModesGovern: botModeGovernsTerminalTurns(),
    };
  }

  public async daemonBotModeCheck(
    request: Extract<
      WorkerAgentHostActionRequest,
      { kind: 'claudeTerminal.botMode.check' }
    >,
  ): Promise<string | null> {
    const record = this.daemonHookRecord(request);
    if (!record) return 'Approval session is unavailable.';
    const refusal = await botModeToolRefusal(
      {
        projectId: record.projectId,
        worktreeId: record.worktreeId,
        chatId: record.chatId,
        chatTurn: TERMINAL_CHAT_TURN,
        cwd: record.cwd,
        terminal: true,
        ...(request.toolUseId !== undefined && {
          toolUseId: request.toolUseId,
        }),
      },
      request.toolName,
      request.toolInput,
    );
    return refusal === null ? null : refusal.slice(0, 4_096);
  }

  public async projectDaemonHook(
    request: Extract<
      WorkerAgentHostActionRequest,
      { kind: 'claudeTerminal.hook.observed' }
    >,
  ): Promise<void> {
    const record = this.daemonHookRecord(request);
    if (!record) return;
    const promptOrder = terminalPromptOrderOf(record, request.hookPayload);
    const payload = withoutTerminalPromptSubmission(request.hookPayload);
    const toolName = isUnknownRecord(payload)
      ? getStringField(payload, 'tool_name')
      : undefined;
    const toolUseId = isUnknownRecord(payload)
      ? getStringField(payload, 'tool_use_id')
      : undefined;
    const graphScope = {
      projectId: record.projectId,
      worktreeId: record.worktreeId,
      chatId: record.chatId,
      cwd: record.cwd ?? '',
      turn: record.codeGraphOrientationTurn,
    };
    if (
      request.hookEventName === 'PreToolUse' &&
      toolName !== undefined &&
      toolUseId !== undefined &&
      isClaudeCodeGraphToolName(toolName)
    )
      await claudeCodeGraphOrientation.beginToolCall(
        graphScope,
        toolUseId,
        toolName,
      );
    if (isClaudeCodeGraphPostToolUse(request.hookEventName, toolName)) {
      const answer = readClaudeCodeGraphToolAnswer(
        isUnknownRecord(payload) ? payload.tool_response : undefined,
      );
      if (!answer.failed && toolName !== undefined)
        await claudeCodeGraphOrientation.recordOrientation(graphScope, {
          toolUseId,
          rebuildsGraph: isClaudeCodeGraphBuildToolName(toolName),
          answeredBuildAt: answer.lastBuildAt,
        });
    }
    await this.markHookState({
      sessionKey: request.sessionKey,
      hookEventName: request.hookEventName,
      hookPayload: payload,
      ...(request.origin !== undefined && {
        origin: request.origin,
        promptOrder,
      }),
    });
  }

  private recordDiagnostic(
    record: RuntimeRecord,
    kind:
      | 'terminal_transcript_sync_start'
      | 'terminal_transcript_sync_end'
      | 'terminal_transcript_sync_failure'
      | 'terminal_turn_active'
      | 'terminal_turn_idle'
      | 'terminal_turn_diff_capture_open_failure'
      | 'terminal_compaction_appended'
      | 'claude_terminal_first_output'
      | 'claude_terminal_process_exit'
      | 'claude_terminal_process_error'
      | 'claude_terminal_workspace_trust_error',
    extra: {
      cwd?: string;
      turnActive?: boolean;
      eventType?: string;
      importedEventCount?: number;
      transcriptPath?: string;
      compactionAppended?: boolean;
      exitCode?: number | null;
      signal?: NodeJS.Signals | null;
      error?: string;
      elapsedMs?: number;
    } = {},
  ): void {
    getExecutionObservabilityIngest().recordSessionDiagnostic({
      version: 1,
      timestamp: new Date().toISOString(),
      kind,
      sessionKey: `${record.projectId}/${record.worktreeId}/${record.chatId}`,
      projectId: record.projectId,
      worktreeId: record.worktreeId,
      chatId: record.chatId,
      providerType: 'claude',
      terminal: true,
      turnActive: extra.turnActive ?? record.state.turnState === 'running',
      lastActivityAt: Date.now(),
      ...(extra.eventType ? { eventType: extra.eventType } : {}),
      ...(typeof extra.importedEventCount === 'number'
        ? { importedEventCount: extra.importedEventCount }
        : {}),
      ...(extra.transcriptPath ? { transcriptPath: extra.transcriptPath } : {}),
      ...(extra.cwd ? { cwd: extra.cwd } : {}),
      ...(typeof extra.compactionAppended === 'boolean'
        ? { compactionAppended: extra.compactionAppended }
        : {}),
      ...(extra.exitCode !== undefined ? { exitCode: extra.exitCode } : {}),
      ...(extra.signal !== undefined ? { signal: extra.signal } : {}),
      ...(extra.error ? { error: extra.error } : {}),
      ...(extra.elapsedMs !== undefined ? { elapsedMs: extra.elapsedMs } : {}),
    });
  }
}

let service: ClaudeTerminalSessionService | null = null;

export function getClaudeTerminalSessionService(): ClaudeTerminalSessionService {
  if (!service) {
    const created = new DefaultClaudeTerminalSessionService();
    setTerminalApprovalModeReader((projectId, worktreeId, chatId) =>
      created.runningApprovalMode(projectId, worktreeId, chatId),
    );
    service = created;
  }
  return service;
}
