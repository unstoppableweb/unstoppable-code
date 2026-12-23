import { projectClaudeTerminalState } from '@canopy/core-runtime';
import type {
  CoreClaudeTerminalEvent,
  CoreClaudeTerminalState,
} from '@canopy/protocol/canopy-core';
import {
  admitClaudeTerminalCleanup,
  admitClaudeTerminalInterrupt,
  admitClaudeTerminalTranscriptSync,
  transitionClaudeTerminal,
  type ClaudeTerminalPeerSession,
} from '../canopy-runtime/daemon-claude-terminal-route';
import {
  botModeGovernsTerminalTurns,
  botModeToolRefusal,
} from '../app-advisor/bot-mode-gate';
import type { AgentTurnSource } from '@canopy/protocol/observability';
import { classifyTurnSource } from '@canopy/desktop-shared/lib/input-request-kind';
import { isAutomationRunInput } from '../agent-messaging/automation-run-source';
import { registerChatTurnLivenessProbe } from '@canopy/core-runtime/node/agent/session';
import { retainedTerminalInput } from '../agent-messaging/terminal-input';
import {
  discardTerminalLaunchPrompt,
  forgetTerminalInput,
  noteTerminalPromptCommit,
  recordTerminalLaunchPrompt,
  takeTerminalPromptOrigin,
  type TerminalLaunchPromptOrigin,
} from '../remote-control/host/terminal-input-origin';
import { terminalRootTurns } from '@canopy/core-runtime/node/chat/state/lib/terminal-transcript-merge';
import { chatAddressPrompt } from '@canopy/desktop-shared/lib/chat-address-prompt';
import { isRetiredPlanChatScope } from '@canopy/desktop-shared/lib/retired-chat-scopes';
import { RetiredChatScopeError } from '../lib/retired-chat-scope-guard';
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
import { readLocalMemoryEnabledPreference } from '../lib/preferences-store';
import {
  type ActiveChatInputProvider,
  type ChatTerminalDisposition,
} from '@canopy/desktop-shared/lib/chat-watcher-contracts';
import {
  resolveCanonicalChatAddress,
  captureChatWatcherEvidence,
  checkWatcherDeliveryIngress,
  WatcherDeliveryHeldError,
  type ChatLifecycleTarget,
} from '../services/active-chat-input';
import { hasTerminalWriteReceipt } from '../services/terminal-service';
import { watcherDeliveryAuthorityGeneration } from '../services/watcher-delivery-authority';
import { isInputLedger } from '@canopy/desktop-shared/chat-input-delivery';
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
  closeDaemonClaudeTerminalSession,
  createClaudeTerminalHookForwarder,
  openDaemonClaudeTerminalSession,
  updateDaemonClaudeTerminalSession,
  usesDaemonClaudeTerminalHooks,
  vouchClaudeTerminalLaunch,
  withdrawClaudeTerminalLaunch,
} from '../terminal/daemon-claude-terminal-hook-route';
import { toPortableLaunchSessionRules } from '../terminal/daemon-claude-terminal-launch-route';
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
  getProviderForModel,
  getModelSource,
  type AgentAuditStatus,
  type ApprovalMode,
  type ApprovalRule,
  type ChatEvent,
  type ChatInterfaceMode,
  type ChatModel,
  type ChatSendMessageRequest,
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
  type PersistedChatBlock,
  type PersistedChatMessage,
  type ThinkingLevel,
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
import type {
  ClaudeTerminalHookCallbackBody,
  ClaudeTerminalHookEventName,
} from '@canopy/desktop-shared/lib/desktop-integration-transport';
import { readChatTabsFile } from '../lib/chat-tabs-reader';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { writeChatTabsFile } from '../lib/chat-tabs';
import { enqueueChatTabMutation } from '../lib/chat-tab-mutation-queue';
import { resolveClaudeCodeSessionTranscriptPath } from '@canopy/execution-engine/node/claude/claude-project-paths';
import { isClaudeTuiChatsEnabled } from '../lib/claude-tui-chats';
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
import { isCodeGraphAvailableForWorkspace } from '../lib/code-graph-availability';
import { buildCodeGraphAvailabilityPrompt } from '../lib/code-graph-availability-prompt';
import {
  CLAUDE_CODE_GRAPH_STEERING_CONTEXT,
  buildClaudeCodeGraphPreToolUseContext,
  isClaudeCodeGraphBuildToolName,
  isClaudeCodeGraphPostToolUse,
  isClaudeCodeGraphToolName,
  loadConfiguredClaudeCodeGraphSourceExtensions,
} from '../lib/claude-code-graph-steering';
import {
  beginClaudeCodeGraphToolCall,
  isClaudeCodeGraphOrientationCurrent,
  readClaudeCodeGraphToolAnswer,
  recordClaudeCodeGraphOrientation,
} from '../lib/claude-code-graph-orientation';
import {
  spawnDaemonOwnedClaudeTerminal,
  spawnPlacedManagedTerminal,
} from '../services/terminal-service';
import type { ClaudeTerminalRuntimeFile } from '@canopy/desktop-shared/node/claude/claude-worker/claude-terminal-launch-config';
import type {
  TerminalStatusTarget,
  WorkerTerminalEvent,
} from '@canopy/core-runtime/node/terminal';
import { workerTerminal } from '../terminal/worker-terminal';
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
  readApprovalPreferencesForSurface,
  resolveApprovalMode,
  surfaceForChat,
} from '../lib/approval-mode-resolution';
import { readWorkspaceApprovals } from '../lib/approvals-persistence';
import { readWorkspaceApprovalsManifest } from '../lib/workspace-approvals-manifest';
import {
  createApprovalSession,
  type ApprovalOutcome,
  type ApprovalSessionHandle,
} from '../approvals/approval-service';
import {
  approvalCheckForClaudeTool,
  CLAUDE_PLAN_MODE_BOOKKEEPING_CONTEXT,
  isClaudePlanModeBookkeepingTool,
} from '@canopy/desktop-shared/node/claude/claude-approval-adapter';
import { APP_ADVISOR_TOOL_REGISTRY } from '@canopy/desktop-shared/lib/app-advisor-tools';
import { assertUntrustedChatInput } from '../agent-messaging/untrusted-input';
import { waitForWorktreeGitSetup } from '../lib/worktree-git-setup';

/**
 * Every terminal session serves a chat tab's turns (CAN-10162 C4): the one
 * declaration its route, approval session and hook checks share.
 */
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
  watcherRuntimeGeneration?: string;
  watcherPublishTail?: Promise<void>;
  watcherPersistenceTail?: Promise<void>;
  watcherAcceptTail?: Promise<void>;
  presentationTurnId?: string;
  /** Who started the accepted prompt, for its audit entry. */
  presentationTurnSource?: AgentTurnSource;
  projectId: string;
  worktreeId: string;
  chatId: string;
  runtimeDir: string;
  authToken: string;
  /** Last daemon reply for synchronous hook, approval and watcher consumers. */
  state: ClaudeTerminalRuntimeState;
  sequence?: number;
  /**
   * Includes each observation through sequence until the daemon replies.
   * Null means the observations cannot form a safe recovery snapshot.
   */
  pendingState?: CoreClaudeTerminalState | null;
  /** Teardown can wait on hooks before publishing cleaning_up. */
  closing?: boolean;
  transcriptPath?: string;
  cwd?: string;
  /** Interface mode of the owning tab at launch time. */
  interfaceMode: ChatInterfaceMode;
  /** Model configured on the owning tab at launch time, for audit entries. */
  model?: ChatModel;
  /** Assistant runtime that owns this terminal. */
  assistantMode: 'default' | 'app-advisor';
  /** Native planning posture, independent of the session's tool approval policy. */
  planMode: boolean;
  /** True while an audit chat-turn entry is open for this terminal. */
  auditTurnOpen: boolean;
  /**
   * Synthetic per-turn message id for the currently open audit turn. Terminal
   * turns have no renderer-minted `userMessageId`, so one is minted here to
   * give turn-level feedback (CAN-1521) a stable correlation key. Cleared
   * whenever the audit turn closes so it is never reused across turns.
   */
  auditUserMessageId?: string;
  /** ID of the scheduler input bound to this terminal turn at prompt submit. */
  automationTurnInputId?: string;
  /** Exact admitted plan input carried by the managed terminal prompt marker. */
  planImplementationUserMessageId?: string;
  suspendedPlanImplementationUserMessageId?: string;
  /** Admitted delivery not yet acknowledged by its matching hook. */
  pendingPlanImplementationUserMessageId?: string;
  /** Unix-ms when the PTY spawned, anchoring first-output latency metrics. */
  spawnedAt?: number;
  /** Token usage accumulated from assistant events during the open turn. */
  turnUsage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadInputTokens: number;
    cacheCreationInputTokens: number;
  };
  /** True while a git checkpoint snapshot is open for the active terminal turn. */
  turnDiffCaptureActive: boolean;
  /** True while an explicit user interrupt is settling this running turn. */
  interruptSettling?: boolean;
  /** Blocks late approval hooks until the next user turn starts. */
  approvalTurnCancelled?: boolean;
  /** Ends the turn's tool calls on interrupt, until the next turn (CAN-4169). */
  turnCalls?: AbortController;
  resumeHandlerUnsubscribe?: () => void;
  appAdvisorRuntime?: AppAdvisorToolRuntime;
  deferredToolsReloadContinuation?: {
    planImplementationUserMessageId?: string;
    text: string;
    enabledResources: DeferredResourceSummary[];
    /** The interrupted turn's id; the relaunch continues the same turn. */
    turnUserMessageId?: string;
  };
  suppressDeferredToolsReloadContinuation?: boolean;
  approvalSession?: ApprovalSessionHandle;
  /**
   * CAN-9905: core-daemon owns this terminal's hooks, approvals and CLI start;
   * main's listener only forwards (daemon-claude-terminal-hook-route.ts).
   */
  daemonHooks?: {
    readonly scope: CoreTerminalClaudeHookScope;
    readonly sessionKey: string;
    /** The window the session's approval cards show in. */
    readonly cardWindow: () => BrowserWindow | null;
  };
  /** Approval posture materialized into the running CLI process. */
  approvalMode?: ApprovalMode;
  /** Latest mode selected while launch is still creating the approval session. */
  pendingApprovalMode?: ApprovalMode;
  /** Whether this terminal owns a live code-graph tool surface. */
  codeGraphToolsAdvertised?: boolean;
  /** Snapshot of graph availability at the start of the current user turn. */
  codeGraphAvailableThisTurn?: boolean;
  /** Identifies the current user turn for chat-scoped orientation fallback. */
  codeGraphOrientationTurn: object;
  /** True when graph orientation was blocked during the current user turn. */
  codeGraphOrientationBlockedThisTurn?: boolean;
  /** Lazily loaded custom source extensions for the current user turn. */
  codeGraphCustomSourceExtensionsThisTurn?: readonly string[];
  /**
   * The chat's Ledger tools when this terminal process passed the Ledger
   * exposure gate at launch. Its worktree route carries them, so the binding
   * comes from the route's session key and never from tool arguments. They
   * are disposed wherever that route is released.
   */
  ledgerTools?: LedgerChatToolsSession;
  /**
   * Plan-file turn lease held while a turn runs, so edits to the plan files
   * in the chat's real worktree sync back only after the turn ends.
   */
  planTurnLease?: PlanTurnLease;
  /**
   * The running turn's lease carried across a deferred-tools reload. It keeps
   * the scope active until the relaunched CLI's first turn supersedes it, or
   * the relaunched terminal exits or is cleaned up first.
   */
  inheritedPlanTurnLease?: PlanTurnLease;
  /** A Mod admission change waits for the turn to end, then relaunches. */
  relaunchWhenIdle?: boolean;
  /**
   * The Bot memory block for the prompt just submitted, handed to the CLI by
   * that prompt's UserPromptSubmit hook answer (CAN-7385).
   */
  botMemoryContext?: string;
}

type InterruptSource =
  | 'renderer-escape'
  | 'terminal-running-changed'
  | 'terminal-output';

export interface ClaudeTerminalLaunchRuntimeOptions {
  appAdvisorRuntime?: AppAdvisorToolRuntime;
  getWindow?: () => BrowserWindow | null;
  pluginSelections?: ChatTabPluginSelections;
  /** Trusted persisted context for an automation or hook-owned launch. */
  executionContext?: string;
  /** The launch came from the Remote Control bridge; its terminal stays in process (CAN-5097). */
  fromRemoteBridge?: boolean;
  /**
   * Who wrote the initial prompt (CAN-8491). Required, with no default, so
   * a new launch caller can't silently claim this computer's or another's.
   */
  initialPromptOrigin: TerminalLaunchPromptOrigin;
  /**
   * The launch came from this computer's own app window (the main window or
   * the Orchestrator window), so its initial prompt is input the person at
   * this computer typed (Bot memory, CAN-7385). Absent means it is not.
   */
  fromLocalPersonWindow?: boolean;
  /** Preserved only for an in-process deferred-reload continuation. */
  watcherRuntimeGeneration?: string;
  deferredToolsReloadContinuation?: {
    planImplementationUserMessageId?: string;
    text: string;
    enabledResources: DeferredResourceSummary[];
    /** The interrupted turn's id; the relaunch continues the same turn. */
    turnUserMessageId?: string;
  };
}

export interface HookStateUpdate {
  sessionKey: string;
  hookEventName: ClaudeTerminalHookEventName;
  hookPayload: unknown;
  /**
   * Who wrote a submitted prompt, as main's listener read it when it
   * forwarded the hook to core-daemon (CAN-9905). Absent, it is read here.
   */
  origin?: CoreTerminalClaudePromptOrigin;
}

/**
 * Request emitted when a terminal-mode chat imports its first user message
 * and is eligible for its initial title. The registered scheduler runs the
 * same chat-summary helper used by Canopy-native sends.
 */
export interface ClaudeTerminalChatSummaryRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  /** Owner bound when the terminal session launched, including omission. */
  workOwner: Promise<WorkOwner | undefined>;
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
  /**
   * Whether the chat's Claude terminal, visible or auto-mode, has a live
   * process (CAN-8142).
   */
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
  /**
   * Tears down a chat's idle live terminal after a settings change made
   * without a window (CAN-5097 D13), as the renderer's
   * restartClaudeTerminalForSettingsChange does; the next send relaunches
   * it with the new arguments. A running, stopping, exited or failed
   * terminal is left alone, so the change applies at its next launch.
   */
  restartForSettingsChange(target: ChatLifecycleTarget): Promise<void>;
  setApprovalMode(
    projectId: string,
    worktreeId: string,
    chatId: string,
    mode: ApprovalMode,
  ): Promise<void>;
  /** Ends auto-mode terminals after a Mod admission change; see the class. */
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
  /** A window's sync, admitted by core-daemon before main reads anything. */
  syncTranscriptForWindow(
    request: ClaudeTerminalSyncTranscriptRequest,
  ): Promise<ClaudeTerminalSyncTranscriptResponse>;
  markHookState(input: HookStateUpdate): Promise<void>;
  /** CAN-9905: owner answers for a daemon-owned session (see the class). */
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
  /** The id of the terminal turn the chat is running, if any. */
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
  // Only portable lifecycle facts can cross the admission boundary.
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

/** What this PTY host reports to the daemon for an admission. */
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
  // Claude appends the `turn_duration` line (the turn timer) only after every
  // Stop hook — including the Canopy callback that drives this very sync —
  // has returned, so the Stop-time sync reliably misses it. Keep syncing
  // briefly until the completed turn timer lands.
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
/**
 * The execution harness of every session this service runs: it launches the
 * Claude Code CLI, and launchSession refuses any model whose source is not
 * claude-managed before a session starts.
 */
const CLAUDE_TERMINAL_EXECUTION_HARNESS = 'claude';
const WORKTREE_SETUP_FAILED = 'The worktree could not be set up.';
const WORKTREE_SETUP_CANCELLED = 'Setup for this worktree was cancelled.';
const CLAUDE_TERMINAL_HANDOFF_CHAR_LIMIT = 16_000;
const TRAILING_TRANSCRIPT_SYNC_DELAY_MS = 750;
// Post-Stop hooks (the user's own Stop hooks run alongside Canopy's) can
// delay the `turn_duration` transcript line by several seconds; retry the
// trailing sync a few times before giving up on the turn timer.
const MAX_TRAILING_TRANSCRIPT_SYNC_ATTEMPTS = 4;
const INTERRUPT_TRANSCRIPT_SYNC_DELAY_MS =
  process.env.NODE_ENV === 'test' ? 0 : TRAILING_TRANSCRIPT_SYNC_DELAY_MS;
// Auto-mode terminals are hidden between turns, so an idle process is pure
// background cost. After this much idle time the process is reaped; the next
// send relaunches with the prompt as the CLI's initial argument and resumes
// the same Claude session.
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

function blockToHandoffText(block: PersistedChatBlock): string | null {
  switch (block.type) {
    case 'text':
      return block.text;
    case 'thinking':
      return `[thinking]\n${block.text}`;
    case 'file_references':
      return `[file references]\n${block.references
        .map((reference) => reference.displayPath || reference.absolutePath)
        .join('\n')}`;
    case 'tool_use':
      return `[tool use: ${block.toolName}]\n${block.input}`;
    case 'tool_result':
      return `[tool result: ${block.toolName}${
        block.isError ? ' error' : ''
      }]\n${block.output}`;
    case 'compaction_info':
      return `[context compacted]\n${block.summary ?? block.reason ?? ''}`;
    default:
      return null;
  }
}

function messageToHandoffText(message: PersistedChatMessage): string | null {
  const body = message.blocks
    .map(blockToHandoffText)
    .filter((part): part is string => Boolean(part?.trim()))
    .join('\n\n')
    .trim();
  if (!body) {
    return null;
  }
  return `${message.role.toUpperCase()}:\n${body}`;
}

/** The runtime state in the bounded portable shape the daemon settle accepts. */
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

function buildClaudeTerminalHandoffPrompt(
  messages: PersistedChatMessage[],
  sdkSessionId: string,
): string | undefined {
  const transcriptText = messages
    .map(messageToHandoffText)
    .filter((part): part is string => Boolean(part))
    .join('\n\n---\n\n')
    .trim();
  if (!transcriptText) {
    return undefined;
  }
  const clippedText =
    transcriptText.length > CLAUDE_TERMINAL_HANDOFF_CHAR_LIMIT
      ? transcriptText.slice(-CLAUDE_TERMINAL_HANDOFF_CHAR_LIMIT)
      : transcriptText;
  return wrapClaudeTerminalHandoffPrompt(clippedText, sdkSessionId);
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

// App Advisor is a global assistant: it operates the app through tools and
// actions, not through its process cwd. The managed terminal always runs from
// the dedicated App Advisor home directory, never the worktree selected in
// the main window — pointing it at a worktree leaked that checkout's
// files/CLAUDE.md/git context into every global session. The directory is
// created on demand since no workspace machinery owns it. A custom Bot runs
// from its own home (BOTS-03) after the same checks as its chat turn, so it
// reads its own AGENTS.md / CLAUDE.md.
async function resolveAppAdvisorTerminalCwd(projectId: string): Promise<{
  cwd: string;
  trustCwds: string[];
}> {
  if (isCustomBotProject(projectId)) {
    // Lazy: the Bot home module loads the registry and the Labs gate.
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

/**
 * Accumulate token usage from a raw Claude transcript assistant event.
 * Output and cache-creation tokens add up across API calls; input and
 * cache-read tokens reflect the final context, so the latest value wins.
 */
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
  /** Terminal ids spawned by this service that have not produced output yet. */
  private pendingFirstOutputTerminalIds = new Set<string>();
  private eventSender: EventSender = () => {};
  private chatSummaryScheduler: ClaudeTerminalChatSummaryScheduler = () => {};

  public constructor() {
    // A queued prompt delivered to the terminal is still running while its
    // terminal lives; the queue must not settle it as dead (CAN-9948).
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

  /** Called only after main verifies the canonical admitted implementation. */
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

  /** A refused transport write cannot leave its admitted input active. */
  public recordPlanImplementationWriteFailure(
    terminalId: string,
    idempotencyKey?: string,
  ): Promise<void> | undefined {
    const record = this.recordsByTerminalId.get(terminalId);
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

  /** Core policy for delayed managed-terminal input; ordinary writes keep their synchronous path. */
  public authorizeAgentInputTerminalWrite(
    terminalId: string,
    idempotencyKey?: string,
  ): Promise<void> | undefined {
    if (
      typeof idempotencyKey !== 'string' ||
      hasTerminalWriteReceipt(terminalId, idempotencyKey)
    )
      return;
    const target = this.getChatForTerminal(terminalId);
    if (!target) return;
    if (idempotencyKey.endsWith('-paste'))
      return this.authorizeRetainedPaste(
        target,
        idempotencyKey.slice(0, -'-paste'.length),
      );
    // The delayed Enter rechecks the retained input: a cancel between the
    // paste and the submit must not send the withdrawn text.
    if (idempotencyKey.endsWith('-submit'))
      return getChatStateService().authorizeRetainedTerminalAgentInputWrite(
        target,
        idempotencyKey.slice(0, -'-submit'.length),
      );
    return;
  }

  private async authorizeRetainedPaste(
    target: ChatLifecycleTarget,
    inputId: string,
  ): Promise<void> {
    // Access can change during the awaited checks; re-run them so the paste
    // never relies on a stale decision. The caller writes in this continuation.
    let watcherDeliveryId: string | undefined;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const authority = watcherDeliveryAuthorityGeneration();
      watcherDeliveryId = await this.checkRetainedPaste(target, inputId);
      if (watcherDeliveryAuthorityGeneration() !== authority) continue;
      if (watcherDeliveryId) {
        // Terminal pastes never reach the chat queue, which releases queued
        // deliveries. A refused write still releases through delivery failure.
        // Detached: no await may separate the ingress decision from the paste.
        void getAppAdvisorWatcherService()
          .releaseChatDeliveryAuthority(watcherDeliveryId)
          .catch((error: unknown) => {
            logMainProcessWarn(
              '[claude-terminal] Watcher delivery release failed:',
              error,
            );
          });
      }
      return;
    }
    if (watcherDeliveryId)
      throw new WatcherDeliveryHeldError('runtime_unavailable');
    throw new Error('Chat access changed while this input was authorized.');
  }

  /** Returns the watcher delivery ID to release when the paste may proceed. */
  private async checkRetainedPaste(
    target: ChatLifecycleTarget,
    inputId: string,
  ): Promise<string | undefined> {
    const tabs = await readChatTabsFile(target.projectId, target.worktreeId);
    const tab = tabs.tabs.find((candidate) => candidate.id === target.chatId);
    const row =
      tab && isInputLedger(tab.inputDelivery)
        ? tab.inputDelivery.rows.find((candidate) => candidate.id === inputId)
        : undefined;
    await getChatStateService().authorizeRetainedTerminalAgentInputWrite(
      target,
      inputId,
    );
    const watcherDeliveryId =
      row?.payload.watcherDeliveryId ??
      (inputId.startsWith('watcher-')
        ? inputId.slice('watcher-'.length)
        : undefined);
    if (watcherDeliveryId) {
      const access = await checkWatcherDeliveryIngress({
        ...row?.payload,
        ...target,
        watcherDeliveryId,
        watcherFired: row?.payload.watcherFired || true,
      });
      if (!access.allowed) throw new WatcherDeliveryHeldError(access.reason);
    }
    return watcherDeliveryId;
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

  public async resumePendingObservations(
    target: ChatLifecycleTarget,
  ): Promise<void> {
    const key = runtimeKey(target.projectId, target.worktreeId, target.chatId);
    // Watcher matching may enrich through getState, which re-enters recovery.
    // Never await our own publish/import promise on that recursive read.
    if (this.recoveringWatchers.has(key)) return;
    this.recoveringWatchers.add(key);
    try {
      const record = this.records.get(
        runtimeKey(target.projectId, target.worktreeId, target.chatId),
      );
      if (record) {
        // BOTS-49: a custom Bot's transcript sync needs an active Bot.
        await guardBotEntry(target.projectId);
        await this.syncTranscriptForChat(target);
        return;
      }
      const tabs = await readChatTabsFile(target.projectId, target.worktreeId);
      const tab = tabs.tabs.find((candidate) => candidate.id === target.chatId);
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
        // No live record means this is recovery, never the old CLI generation.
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
      // A saved transcript path skips lookup but still requires a safe home.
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

  public getChatForTerminal(
    terminalId: string,
  ): { projectId: string; worktreeId: string; chatId: string } | undefined {
    const record = this.recordsByTerminalId.get(terminalId);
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

  /**
   * The id of the terminal turn the chat is running: minted when the turn
   * opens and cleared when it closes, and kept across a deferred-tools
   * relaunch, which continues the same turn.
   */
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
  ): Promise<boolean> {
    const key = runtimeKey(record.projectId, record.worktreeId, record.chatId);
    if (
      this.records.get(key) !== record ||
      !record.state.sessionKey ||
      record.sequence === undefined
    )
      return false;
    // Pair every reserved sequence with its projection before delivery.
    // A lost reply must not publish that projection or lose it on restart.
    const previous = hostedState(record);
    const sequence = ++record.sequence;
    record.pendingState = previous
      ? (projectClaudeTerminalState(previous, event) ?? null)
      : null;
    const state = await transitionClaudeTerminal(
      record,
      record.state.sessionKey,
      sequence,
      event,
    );
    if (this.records.get(key) !== record) return false;
    if (!state) {
      // A stale release means this generation has already gone away.
      if (event.kind === 'exit')
        record.state = { ...record.state, turnState: 'exited' };
      return false;
    }
    if (record.sequence === sequence) delete record.pendingState;
    // A partial daemon reply cannot detach the PTY this host must kill.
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
    const leavingFullAccess =
      record.approvalMode === 'full-access' && mode !== 'full-access';
    const changed = record.approvalMode !== mode;
    record.approvalMode = mode;
    if (changed) {
      // The renderer persists the tab separately. Retain the accepted runtime
      // transition so a deferred-tools relaunch cannot reconstruct a stale,
      // more-permissive mode before that persistence finishes.
      this.pendingApprovalModes.set(key, mode);
    }
    if (leavingFullAccess) {
      await this.cleanupRecord(record, 'settings-change');
      return;
    }
    if (record.approvalSession) {
      record.approvalSession.setMode(mode);
      return;
    }
    if (record.daemonHooks) {
      // core-daemon evaluates the session's tool calls under this mode.
      await updateDaemonClaudeTerminalSession({
        scope: record.daemonHooks.scope,
        sessionKey: record.daemonHooks.sessionKey,
        approvalMode: mode,
      }).catch((error: unknown) => {
        logMainProcessWarn(
          '[claude-terminal] Failed to update the daemon session mode; relaunching:',
          error instanceof Error ? error.name : 'error',
        );
        return this.cleanupRecord(record, 'settings-change');
      });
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
    // Preserve canonical history on renderer snapshots. The snapshot is not
    // trusted, but it is only an input when no main-owned tab exists; the
    // fallback path checks it immediately before persisting it.
    const requestFields = { ...request };
    delete requestFields.tabSnapshot;
    assertUntrustedChatInput(requestFields);
    if (this.shutdownStarted)
      throw new Error(
        'Application is stopping. Resume this chat after restart.',
      );
    // A legacy plan chat borrows no worktree to launch in; refuse before any
    // tab, session id or plan-implementation outcome is saved.
    if (isRetiredPlanChatScope(request.projectId))
      throw new RetiredChatScopeError();
    const key = runtimeKey(
      request.projectId,
      request.worktreeId,
      request.chatId,
    );
    const launchRoute = resolveClaudeTerminalLaunchRoute()();
    const pending = this.inflightLaunches.get(key);
    if (pending) {
      return pending;
    }
    const settledFailure: {
      planSettled: boolean;
      sessionKey?: string;
      planImplementationUserMessageId?: string;
    } = { planSettled: false };
    const launchPromise = this.launchInternal(
      request,
      key,
      options,
      launchRoute,
      settledFailure,
    )
      .catch(async (error: unknown) => {
        const userMessageId =
          settledFailure.planImplementationUserMessageId ??
          terminalPresentationTurnId(request.initialPrompt);
        if (launchRoute === 'daemon') {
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
        } else if (userMessageId && !settledFailure.planSettled) {
          await getChatStateService().recordTerminalPlanImplementation(
            {
              projectId: request.projectId,
              worktreeId: request.worktreeId,
              chatId: request.chatId,
              userMessageId,
            },
            'failed',
          );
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
    launchRoute: 'daemon' | 'in_process',
    settledFailure: {
      planSettled: boolean;
      sessionKey?: string;
      planImplementationUserMessageId?: string;
    },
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

    // A custom Bot launch is refused (Labs off, a deleted Bot, a link in its
    // folder) before any tab or session state is written.
    // The default Bot keeps its scaffold at the spawn below.
    const customBotLaunchContext = isCustomBotProject(request.projectId)
      ? await resolveAppAdvisorTerminalCwd(request.projectId)
      : undefined;

    // A worktree still getting its Git checkout has no cwd to launch in.
    // Wait without claiming the setup, so the chat send that follows still
    // sees a failed or cancelled outcome.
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

    const initialPromptId = terminalPresentationTurnId(request.initialPrompt);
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

    let initialPlanImplementationId: string | undefined;
    let tabModel: ChatModel | undefined;
    let tabThinkingLevel: ThinkingLevel | undefined;
    let tabPlanMode = false;
    let tabApprovalMode: ApprovalMode | undefined;
    let tabSessionApprovalRules:
      | NonNullable<Parameters<typeof createApprovalSession>[0]['sessionRules']>
      | undefined;
    let pluginSelections: ChatTabPluginSelections | undefined;
    let deferredToolsAllowed = true;
    let existingSdkSessionId: string | undefined;
    let sdkSessionId: string;
    let persistForkHandoffAfterSpawn: boolean;
    let interfaceMode: ChatInterfaceMode;
    let sessionKey: string;
    let startedAt: number | undefined;
    let isNativeAutomationInput = false;
    let daemonHandoffTranscriptText: string | undefined;
    let legacyTab:
      | Awaited<ReturnType<typeof readChatTabsFile>>['tabs'][number]
      | undefined;
    let requiresPointInTimeForkHandoff = false;

    if (launchRoute === 'daemon') {
      sessionKey = randomUUID();
      // Run the Claude auth check before committing starting state so an auth
      // refusal writes nothing to chat storage while still preserving provider
      // and chat-not-found error precedence inside core-daemon.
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
      // Send without the fallback snapshot first; only validate and project
      // `tabSnapshot` when the canonical tab is absent.
      // Owned before the first send: once core-daemon may have committed this
      // key's starting state (including an unknown outcome or a later cleanup
      // failure), any failure settles it to error. A key it never committed
      // settles as a guarded no-op.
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
      settledFailure.planImplementationUserMessageId =
        prepared.initialPlanImplementationId;
      initialPlanImplementationId = prepared.initialPlanImplementationId;
      tabModel = prepared.tab.model;
      tabThinkingLevel = prepared.tab.thinkingLevel;
      tabPlanMode = prepared.tab.planMode;
      tabApprovalMode = prepared.tab.approvalMode;
      tabSessionApprovalRules = fromPortableLaunchSessionRules(
        prepared.tab.sessionApprovalRules,
      );
      pluginSelections =
        options.pluginSelections ?? prepared.tab.pluginSelections;
      deferredToolsAllowed = prepared.tab.deferredToolsAllowed;
      existingSdkSessionId = prepared.existingSdkSessionId;
      sdkSessionId = prepared.sdkSessionId;
      persistForkHandoffAfterSpawn = prepared.persistForkHandoffAfterSpawn;
      interfaceMode = prepared.interfaceMode;
      startedAt = prepared.state.startedAt;
      isNativeAutomationInput = prepared.isNativeAutomationInput;
      daemonHandoffTranscriptText = prepared.handoffTranscriptText;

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
    } else {
      const tab = await enqueueChatTabMutation(
        request.projectId,
        request.worktreeId,
        async () => {
          let currentTabsFile = await readChatTabsFile(
            request.projectId,
            request.worktreeId,
            { chatIds: [request.chatId] },
          );
          let currentTab = currentTabsFile.tabs.find(
            (candidate) => candidate.id === request.chatId,
          );
          // Only main's existing admitted link can bind this pending delivery;
          // a renderer fallback snapshot is not admission evidence.
          const link = currentTab?.trackedPlanImplementation;
          if (link && !link.outcome && link.userMessageId === initialPromptId) {
            initialPlanImplementationId = initialPromptId;
          }
          if (!currentTab && request.tabSnapshot?.id === request.chatId) {
            assertUntrustedChatInput(request.tabSnapshot);
            currentTab = request.tabSnapshot;
            currentTabsFile = {
              version: currentTabsFile.version,
              tabs: [...currentTabsFile.tabs, request.tabSnapshot],
              activeTabId: request.chatId,
            };
            await writeChatTabsFile(
              request.projectId,
              request.worktreeId,
              currentTabsFile,
            );
          }
          return currentTab;
        },
      );
      if (!tab) {
        throw new ClaudeTerminalLaunchError(
          'chat_not_found',
          'Claude Code terminal chat not found.',
        );
      }
      legacyTab = tab;
      // core.chat.update commits thinking to modelConfig; the renderer keeps both.
      tabModel = tab.model;
      tabThinkingLevel = tab.modelConfig?.thinkingLevel ?? tab.thinkingLevel;
      tabPlanMode = tab.planMode === true;
      tabApprovalMode = tab.approvalMode;
      tabSessionApprovalRules = tab.sessionApprovalRules;
      if (
        request.initialPromptIdempotencyKey &&
        isInputLedger(tab.inputDelivery) &&
        tab.inputDelivery.rows.some(
          (row) =>
            row.id === request.initialPromptIdempotencyKey &&
            row.attempts.some(
              (attempt) => attempt.generation === 'managed-terminal',
            ),
        )
      ) {
        await this.authorizeRetainedPaste(
          {
            projectId: request.projectId,
            worktreeId: request.worktreeId,
            chatId: request.chatId,
          },
          request.initialPromptIdempotencyKey,
        );
      }
      if (existing) {
        await this.cleanupRecord(existing, 'manual');
      }
      captureSessionWorkOwner({
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
        ...(options.executionContext !== undefined
          ? { executionContext: options.executionContext }
          : {}),
      });
      const provider =
        tab.providerType ??
        (tab.model ? getProviderForModel(tab.model) : 'claude');
      const source =
        (tab.model ? getModelSource(tab.model) : undefined) ??
        (provider === 'codex'
          ? 'codex-managed'
          : provider === 'ollama'
            ? 'ollama'
            : 'claude-managed');
      if (source !== 'claude-managed') {
        throw new ClaudeTerminalLaunchError(
          'unsupported_provider',
          'Claude Code terminal mode is only available for Claude chats.',
        );
      }
      pluginSelections = options.pluginSelections ?? tab.pluginSelections;
      deferredToolsAllowed = tab.deferredToolsAllowed !== false;
      if (options.appAdvisorRuntime?.deferredToolsRuntime) {
        options.appAdvisorRuntime.deferredToolsRuntime.providerType = provider;
        options.appAdvisorRuntime.deferredToolsRuntime.pluginSelections =
          pluginSelections;
        options.appAdvisorRuntime.deferredToolsRuntime.allowed =
          deferredToolsAllowed;
      }
      const authStatus = await getCachedClaudeAuthStatusObserved(
        'claude-terminal-launch',
        { forceRefresh: true },
      );
      const authRefusal = claudeTerminalAuthRefusal(authStatus);
      if (authRefusal) throw authRefusal;

      // Interactive Claude Code supports only whole-session `--resume`; it
      // cannot honor the point-in-time anchor required by a truncated fork.
      // Move such a fork to a new terminal session and seed it from the kept
      // transcript instead of exposing the discarded source-session tail.
      requiresPointInTimeForkHandoff =
        tab.forkedFrom?.resumePointRequired === true &&
        tab.claudeForkSessionOnNextSend === true;
      existingSdkSessionId = requiresPointInTimeForkHandoff
        ? undefined
        : tab.sdkSessionId;
      sdkSessionId = existingSdkSessionId ?? randomUUID();
      persistForkHandoffAfterSpawn =
        !existingSdkSessionId && requiresPointInTimeForkHandoff;
      if (!existingSdkSessionId && !persistForkHandoffAfterSpawn) {
        await this.persistTabState(
          request.projectId,
          request.worktreeId,
          request.chatId,
          {
            sdkSessionId,
          },
        );
      }
      // Preserve the tab's auto mode instead of forcing `'claude-code'` —
      // the renderer derives the rendered surface from this value.
      interfaceMode = request.interfaceMode === 'auto' ? 'auto' : 'claude-code';
      sessionKey = randomUUID();
      const initialAutomationInput =
        initialPromptId &&
        initialPromptId === request.initialPromptIdempotencyKey
          ? retainedTerminalInput(tab, initialPromptId)
          : undefined;
      isNativeAutomationInput =
        initialAutomationInput !== undefined &&
        isAutomationRunInput(initialAutomationInput);
    }

    const state = await transitionClaudeTerminal(request, sessionKey, 1, {
      kind: 'open',
      sdkSessionId,
      at: startedAt ?? Date.now(),
    });
    if (!state) throw new Error('Missing terminal state after launch.');
    const pendingPlanMode = this.pendingPlanModes.get(key);
    const pendingApprovalMode = this.pendingApprovalModes.get(key);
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
      ...(pendingApprovalMode !== undefined ? { pendingApprovalMode } : {}),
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
      // A watcher store failure is no watcher, never a failed launch. Leave
      // the sidecar untouched; acceptance rereads it and skips on failure.
      record.watcherObservations = undefined;
      record.watcherObservationsDirty = false;
      logMainProcessWarn(
        '[claude-terminal] Watcher observations unavailable at launch:',
        error,
      );
    }
    this.records.set(key, record);
    this.pendingPlanModes.delete(key);
    this.pendingApprovalModes.delete(key);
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
          // The relaunched CLI continues the running turn, so its plan-file
          // lease stays live across the reload: detach it before cleanup and
          // carry it to the relaunched record, or release it when the
          // relaunch does not happen.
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
          try {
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
            await this.launch(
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
                ...(options.fromRemoteBridge ? { fromRemoteBridge: true } : {}),
                // Main's own continuation of the running turn.
                initialPromptOrigin: 'main',
                watcherRuntimeGeneration:
                  current?.watcherRuntimeGeneration ??
                  record.watcherRuntimeGeneration,
                deferredToolsReloadContinuation: {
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
                },
                ...(reloadRequest.pluginSelections
                  ? { pluginSelections: reloadRequest.pluginSelections }
                  : {}),
              },
            );
          } catch (error) {
            reloadPlanTurnLease?.end();
            if (current)
              await this.settlePlanImplementation(
                current,
                reloadRequest.signal.aborted ? 'cancelled' : 'failed',
              );
            throw error;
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
              // A no-op when the relaunched turn already superseded it.
              reloadPlanTurnLease.end();
            }
          }
          if (reloadRequest.signal.aborted) {
            const interrupted = this.records.get(key);
            if (interrupted)
              await this.settlePlanImplementation(interrupted, 'cancelled');
            await this.cleanup({
              projectId: request.projectId,
              worktreeId: request.worktreeId,
              chatId: request.chatId,
              reason: 'deferred-tools-reload',
            });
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
        const userMessageId = record.suspendedPlanImplementationUserMessageId;
        if (
          !userMessageId ||
          (record.planImplementationUserMessageId !== userMessageId &&
            record.pendingPlanImplementationUserMessageId !== userMessageId)
        )
          return;
        // A later unrelated Stop must not complete this abandoned attempt,
        // including while its durable failure settlement is still pending.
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
    if (launchRoute === 'in_process') {
      try {
        await this.persistTabState(
          request.projectId,
          request.worktreeId,
          request.chatId,
          {
            claudeTerminal: state,
            interfaceMode,
            ...(persistForkHandoffAfterSpawn ? {} : { sdkSessionId }),
          },
        );
      } catch (error) {
        record.resumeHandlerUnsubscribe?.();
        await this.advance(record, { kind: 'exit' }).catch(() => undefined);
        if (this.records.get(key) === record) this.records.delete(key);
        this.recordDiagnostic(record, 'claude_terminal_process_error', {
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    }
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
      // CAN-9905: an ordinary worktree chat under the daemon agent host route
      // is core-daemon's: it answers the hooks (main's listener forwards
      // them), decides tool approvals and starts the CLI with the route token.
      // A standalone or code review chat joins it only when its policy
      // target resolves here too; core-daemon verifies the same binding.
      const daemonHooks =
        approvalTarget !== null &&
        usesDaemonClaudeTerminalHooks(request, launchRoute);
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
      const approvalMode = approvalTarget
        ? resolveApprovalMode({
            tabMode: tabApprovalMode,
            workspaceDefault: workspaceApprovals?.defaultMode,
            canopyJsonDefault: manifestApprovals?.defaultMode,
            surface: surfaceForChat(approvalTarget.projectId),
            defaults: approvalPreferences.defaults,
          })
        : 'ask';
      const effectiveApprovalMode = approvalTarget
        ? (record.pendingApprovalMode ?? approvalMode)
        : 'ask';
      const preferences = approvalPreferences.preferences;
      record.approvalMode = effectiveApprovalMode;
      // A daemon-owned session's approvals are core-daemon's; main only shows
      // the cards it asks for (presentDaemonApprovalCard).
      if (!daemonHooks)
        record.approvalSession = createApprovalSession({
          sessionKey,
          getTurnUserMessageId: () => record.auditUserMessageId,
          // Policy reads use the resolved target above, while renderer events
          // retain the owning sentinel identity subscribed by the approval dock.
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          chatId: request.chatId,
          chatTurn: TERMINAL_CHAT_TURN,
          provider: 'claude',
          workspaceRoot: cwd,
          mode: effectiveApprovalMode,
          sessionRules: tabSessionApprovalRules ?? [],
          getWindow: options.getWindow ?? ((): BrowserWindow | null => null),
          promptTimeoutMs: CLAUDE_TERMINAL_APPROVAL_PROMPT_TIMEOUT_MS,
        });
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
      record.codeGraphOrientationBlockedThisTurn = false;
      record.codeGraphCustomSourceExtensionsThisTurn = undefined;
      // The Ledger exposure gate runs once per terminal process: the CLI
      // lists its MCP tools when it starts, and each call re-checks the flag
      // and the "Agents add to the Feed" setting. App Advisor terminals carry
      // the App Advisor tool registry instead of this surface.
      const ledgerTarget: LedgerChatTarget = {
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
        ...(request.assistantMode
          ? { assistantMode: request.assistantMode }
          : {}),
      };
      // The effort the CLI runs at (see buildClaudeTerminalLaunchConfig).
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
      // BOTS-25 phase 02c in terminal mode (CAN-7385): a Bot chat's session
      // keeps the memory tools and prompt it started with. A new CLI session
      // captures the `bots` experiment now; a resumed one keeps its record,
      // and one resumed after an app restart has none (fail closed).
      const botMemoryExperimentOn =
        isBotProjectId(request.projectId) && isBotsExperimentEnabled();
      const botMemorySession = captureBotChatMemorySession({
        projectId: request.projectId,
        chatId: request.chatId,
        startsNewSession: !canResumeExistingSession,
        experimentOn: botMemoryExperimentOn,
        memoryOn: botMemoryExperimentOn
          ? await readLocalMemoryEnabledPreference()
          : false,
        // The CLI this terminal runs. A session record captured on another
        // harness (a managed Codex session, say) turns memory off when the
        // chat continues here (fail closed).
        executionHarness: CLAUDE_TERMINAL_EXECUTION_HARNESS,
      });
      const botMemoryPrompt = botMemoryPromptFor(botMemorySession);
      // Bot work rides on the Bot chat session's tools and its switch, as
      // RecordDecision does.
      const botWorkTools = botMemorySession.tools && isBotWorkEnabled();
      await server.ensureStarted(preferences?.mcpProxyPort);
      await server.registerCanopyWorktreeSessionRoute({
        get turnSignal(): AbortSignal | undefined {
          return record.turnCalls?.signal;
        },
        sessionKey,
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
        // A chat tab's own turns: the Bot mode gate reads them (CAN-10162 C4).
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
        // A daemon-owned session's listener only forwards: each hook is one
        // core.terminal.claude.hook, and this service is not called.
        hookHandler: daemonHooks
          ? createClaudeTerminalHookForwarder(
              {
                projectId: request.projectId,
                worktreeId: request.worktreeId,
                chatId: request.chatId,
              },
              sessionKey,
            )
          : (body): Promise<unknown> =>
              this.handleHookCallback(sessionKey, body),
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
      let terminalHandoffPrompt: string | undefined;
      if (launchRoute === 'daemon') {
        terminalHandoffPrompt =
          !canResumeExistingSession && daemonHandoffTranscriptText !== undefined
            ? wrapClaudeTerminalHandoffPrompt(
                daemonHandoffTranscriptText,
                sdkSessionId,
              )
            : undefined;
      } else if (legacyTab) {
        // Another computer's prompt reaches Claude only once its turn was
        // accepted; one still in flight or refused at delivery never ran, so
        // it stays out (fail closed, CAN-8775). Local prompts are unchanged.
        const acceptedRemotely = (id: string): boolean =>
          legacyTab.lastAcceptedUserMessageId === id ||
          (legacyTab.turnEnds?.[id] !== undefined &&
            legacyTab.unacceptedTurnEnds?.[id] === undefined);
        const tabMessages = (
          Array.isArray(legacyTab.messages) ? legacyTab.messages : []
        ).filter(
          (message) =>
            message.role !== 'user' ||
            message.remoteInput !== true ||
            acceptedRemotely(message.id),
        );
        terminalHandoffPrompt =
          !canResumeExistingSession &&
          (requiresPointInTimeForkHandoff || !request.initialPrompt)
            ? buildClaudeTerminalHandoffPrompt(tabMessages, sdkSessionId)
            : undefined;
      }
      // A daemon-owned launch's files go to core-daemon, which writes them;
      // none of them, nor the env main sends, carries the route token.
      let daemonFiles: readonly ClaudeTerminalRuntimeFile[] = [];
      const buildLaunchConfig = (
        approvalModeForLaunch: ApprovalMode,
      ): ReturnType<typeof buildClaudeTerminalLaunchConfig> =>
        buildClaudeTerminalLaunchConfig({
          ...(daemonHooks && {
            authTokenByReference: true,
            writeRuntimeFiles: (files): Promise<void> => {
              daemonFiles = files;
              return Promise.resolve();
            },
          }),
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
            // Only while this process's route carries the Ledger tools.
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

      // Settings generation performs async filesystem/plugin work. If the user
      // changes the mode while it is in flight, never spawn with the earlier
      // privilege snapshot. Rebuild once for an in-place change; a second
      // change or teardown aborts the launch and lets the next launch start
      // from authoritative state.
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

      if (launchRoute === 'in_process' && request.initialPromptIdempotencyKey) {
        await this.authorizeRetainedPaste(
          record,
          request.initialPromptIdempotencyKey,
        );
      }
      // The initial prompt is this launch's input; whether the person typed
      // it decides its turn's Bot memory (CAN-7385). A deferred-tools reload
      // continuation is main's own prompt for the running turn: it writes
      // nobody's input, and the input record from before the reload carries
      // on unchanged to the person's next prompt.
      // Who wrote the initial prompt decides its turn's remote-turn latch
      // (CAN-8335), recorded here so a launch that never starts records
      // nothing and an earlier session's cleanup can't erase it (CAN-8491).
      if (request.initialPrompt && !options.deferredToolsReloadContinuation) {
        recordTerminalLaunchPrompt(request.chatId, options.initialPromptOrigin);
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
      const placement = { fromRemoteBridge: options.fromRemoteBridge === true };
      if (daemonHooks) {
        await this.openDaemonHookSession(record, {
          sessionKey,
          authToken,
          runtimeDir,
          files: daemonFiles,
          env: config.env,
          cwd,
          sessionRules: tabSessionApprovalRules ?? [],
          codeGraph: codeGraphToolsAdvertised,
          cardWindow: options.getWindow ?? ((): BrowserWindow | null => null),
        });
      }
      // Bot, App Advisor and app-scope terminals: main stages and places the
      // CLI with the token in its env and answers its hooks itself.
      const placedTerminal = daemonHooks
        ? await spawnDaemonOwnedClaudeTerminal(spawnRequest, placement)
        : await spawnPlacedManagedTerminal(spawnRequest, placement);
      // The terminal starts asynchronously in the daemon; a cleanup or a
      // newer launch in the meantime owns the chat now (CAN-5097).
      if (
        this.records.get(key) !== record ||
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
      // Emit only once the terminal has started and still owns the chat.
      const terminal = spawnWithClaudeModsSkippedEvent(
        sessionKey,
        () => placedTerminal,
        // CAN-9909 Z-P0: never throws into this synchronous callback, and
        // drops the notice with a warning once the daemon hosts chats.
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
      try {
        if (
          !(await this.advance(record, {
            kind: 'spawn',
            terminalId,
            at: Date.now(),
          }))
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
    } catch (error) {
      // The terminal never started, so its initial prompt was never sent.
      if (request.initialPrompt && !options.deferredToolsReloadContinuation)
        discardTerminalLaunchPrompt(
          request.chatId,
          options.initialPromptOrigin,
        );
      if (routeRegistered) {
        server.unregisterCanopyWorktreeSessionRoute(sessionKey);
        server.unregisterMcpProxyRoutesForSession(sessionKey);
      }
      clearClaudeModAdmissionSessionRecords(sessionKey);
      record.ledgerTools?.dispose();
      record.ledgerTools = undefined;
      record.approvalSession?.dispose();
      record.approvalSession = undefined;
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
      if (launchRoute === 'daemon') {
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
                    planImplementationUserMessageId:
                      initialPlanImplementationId,
                  }
                : {}),
            },
          });
          settledFailure.planSettled = true;
          settledFailure.sessionKey = undefined;
        } catch {
          // Leave planSettled=false and sessionKey intact so the outer catch
          // can retry settlement once.
        }
      } else {
        await this.persistTabState(
          request.projectId,
          request.worktreeId,
          request.chatId,
          {
            claudeTerminal: record.state,
          },
        );
      }
      this.emitState(record);
      this.recordDiagnostic(record, 'claude_terminal_process_error', {
        error: record.state.lastError,
      });
      throw error;
    }
    record.spawnedAt = Date.now();
    this.pendingFirstOutputTerminalIds.add(terminalId);
    this.recordsByTerminalId.set(terminalId, record);
    this.reconcilePlacedTerminalEvents(record, terminalId);
    try {
      if (launchRoute === 'daemon') {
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
      } else {
        await this.persistTabState(
          request.projectId,
          request.worktreeId,
          request.chatId,
          {
            claudeTerminal: record.state,
            ...(persistForkHandoffAfterSpawn
              ? {
                  sdkSessionId,
                  claudeForkSessionOnNextSend: undefined,
                  forkedFrom: {
                    ...legacyTab?.forkedFrom,
                    resumePointRequired: undefined,
                    modelContext: 'fresh',
                  },
                }
              : {}),
          },
        );
      }
    } catch (error) {
      await this.cleanupRecord(record, 'chat-closed').catch(() => undefined);
      throw error;
    }
    this.emitState(record);
    if (
      launchRoute === 'in_process' &&
      request.initialPrompt &&
      !options.deferredToolsReloadContinuation
    ) {
      if (initialPromptId && isNativeAutomationInput) {
        await getChatStateService()
          .observeNativeAutomationTerminalInput(
            record,
            initialPromptId,
            'picked-up',
          )
          .catch((error: unknown) => {
            logMainProcessWarn(
              '[claude-terminal] Failed to record scheduled initial prompt pickup:',
              error,
            );
          });
      }
      await this.acceptWatcherInput(
        record,
        request.initialPromptIdempotencyKey,
      );
    }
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
    // The daemon admits the request against the live session; this host
    // performs only what it admitted, on the generation it reported.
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
    if (!record || record.state.turnState !== 'running') {
      return;
    }
    let hosted: RuntimeRecord | undefined;
    let startedAt: number | undefined;
    const decision = await admitClaudeTerminalInterrupt(request, () => {
      hosted = this.records.get(key);
      startedAt = hosted?.state.startedAt;
      return peerSession(hosted);
    });
    // Stop only the turn the daemon admitted, never a newer one.
    if (
      decision !== 'interrupt' ||
      !hosted ||
      this.records.get(key) !== hosted ||
      hosted.state.startedAt !== startedAt
    )
      return;
    await this.settleUserInterruptedTurn(hosted, 'renderer-escape');
  }

  /**
   * Stops one running turn from main, as the shutdown interrupt does: only
   * while it is still that exact turn, so a stale request never stops a
   * newer one (CAN-4169 Deny and stop).
   */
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
    workerTerminal.write(record.state.terminalId, '\u001b');
    await this.settleUserInterruptedTurn(record, 'renderer-escape');
  }

  /**
   * CAN-9909: core-daemon owns a window's transcript sync. It admits the
   * request only for the launching desktop's live session generation, at or
   * after the last observation it committed (adopting main's sequence when
   * it refused or lost one); anything else is dropped before main reads the
   * transcript. Main stays the terminal's host: it reads the JSONL and
   * imports it as before. An unreachable daemon fails the sync.
   */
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
    // The same record and generation must still be current. A hook that
    // lands after admission is not a reason to drop the sync: the import
    // reads the transcript as it then stands.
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
      // Only a daemon reply can update the public projection.
      record.state = {
        ...admitted,
        terminalId: admitted.terminalId ?? record.state.terminalId,
      };
      delete record.pendingState;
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

  private async cleanupRecord(
    record: RuntimeRecord,
    reason: ClaudeTerminalCleanupReason,
  ): Promise<void> {
    record.closing = true;
    const key = runtimeKey(record.projectId, record.worktreeId, record.chatId);
    const isDaemonRoute = resolveClaudeTerminalLaunchRoute()() === 'daemon';
    const trailingSyncTimer = this.trailingSyncTimers.get(key);
    if (trailingSyncTimer) {
      clearTimeout(trailingSyncTimer);
      this.trailingSyncTimers.delete(key);
    }
    this.clearIdleTtl(key);
    record.resumeHandlerUnsubscribe?.();
    record.resumeHandlerUnsubscribe = undefined;
    record.approvalSession?.dispose();
    record.approvalSession = undefined;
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
          if (!isDaemonRoute) {
            await this.settlePlanImplementation(record, 'cancelled');
          } else {
            await this.settleDaemonPlanImplementationCancelled(record);
          }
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
      // A deferred-tools reload detaches the running turn's lease before this
      // cleanup, so whatever lease the record still holds ends with it.
      this.endPlanTurn(record);
      // A reload continues the same turn and its Bot memory admission.
      if (reason !== 'deferred-tools-reload') {
        this.endBotTerminalTurn(record);
        forgetBotTerminalInput(record);
        forgetTerminalInput(record.chatId);
      }
      // Never leave a PTY or its integration routes alive on connection loss.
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
        clearClaudeModAdmissionSessionRecords(record.state.sessionKey);
      }
      // The Ledger binding lives exactly as long as the route that carried it.
      record.ledgerTools?.dispose();
      record.ledgerTools = undefined;
      // A file removal error must not strand the daemon in cleaning_up.
      try {
        await this.removeRuntimeArtifacts(record, reason);
      } catch (error) {
        settlementFailure ??= { error };
      }
      try {
        await this.advance(record, { kind: 'exit' });
        released = true;
      } catch (error) {
        // The PTY and host bindings have already gone. Never persist a live
        // tab projection just because the release acknowledgement was lost.
        record.state = { ...record.state, turnState: 'exited' };
        settlementFailure ??= { error };
      }
      if (CLEANUP_REASONS_THAT_PERSIST_EXIT_STATE.has(reason)) {
        if (isDaemonRoute) {
          await this.settleDaemonExitState(record);
        } else {
          await this.persistTabState(
            record.projectId,
            record.worktreeId,
            record.chatId,
            {
              claudeTerminal: record.state,
            },
          );
        }
      }
    } finally {
      if (released && this.records.get(key) === record)
        this.records.delete(key);
      this.emitState(record);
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
    const suppressPlanTerminal =
      terminalHook &&
      record !== undefined &&
      deferredToolsReloadCoordinator.shouldSuppressProviderTerminal(record);
    if (suppressPlanTerminal) {
      record.suspendedPlanImplementationUserMessageId =
        record.planImplementationUserMessageId ??
        record.pendingPlanImplementationUserMessageId;
    }
    const previous = this.hookTails.get(input.sessionKey) ?? Promise.resolve();
    const pending = previous
      .catch(() => undefined)
      .then(async () => {
        // Keep the received plan hooks ordered even if exit removes this record
        // before their asynchronous transcript work can run.
        if (record && input.hookEventName === 'UserPromptSubmit') {
          const submittedTurnId = terminalPresentationTurnId(
            getStringField(input.hookPayload, 'prompt'),
          );
          if (submittedTurnId) {
            const target = {
              projectId: record.projectId,
              worktreeId: record.worktreeId,
              chatId: record.chatId,
              userMessageId: submittedTurnId,
            };
            if (
              await this.recordPlanImplementationPhase(
                record,
                target.userMessageId,
                'started',
              )
            ) {
              record.planImplementationUserMessageId = submittedTurnId;
              if (
                record.pendingPlanImplementationUserMessageId ===
                submittedTurnId
              )
                delete record.pendingPlanImplementationUserMessageId;
            }
          }
        }
        try {
          await this.markHookStateOrdered(input, occurredAt);
        } finally {
          if (record && terminalHook && !suppressPlanTerminal) {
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

  /**
   * Bot memory for a prompt the terminal just submitted (BOTS-25 phase 02c in
   * terminal mode, R8-D02). A prompt that starts a turn records its origin;
   * one typed while a turn runs joins it and can only withdraw the turn's
   * memory. Returns the memory block for a turn the person at this computer
   * started in a session that has the memory tools; a deferred-tools reload
   * continues the same turn and keeps its origin.
   */
  private async admitBotTerminalPrompt(
    record: RuntimeRecord,
    prompt: string | undefined,
    carriesInputMarker: boolean,
    startsTurn: boolean,
  ): Promise<string | undefined> {
    if (!isBotProjectId(record.projectId)) return undefined;
    // The reload continuation neither takes nor changes the turn's origin or
    // the input record that carries over to the next prompt.
    if (record.deferredToolsReloadContinuation) return undefined;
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

  /**
   * Whose prompt the terminal just submitted decides the chat's remote-turn
   * latch (CAN-8335), before the hook answers and so before the model can
   * call a tool. A typed prompt is another computer's when any of its input
   * was; a main-retained input keeps its own mark. A reload continuation
   * carries on its turn, and an input main injected without retained
   * evidence (a watcher's or a hook's) leaves the latch.
   */
  private async observeTerminalPromptOrigin(
    record: RuntimeRecord,
    promptId: string,
    startsTurn: boolean,
    input: 'typed' | 'injected' | { retained: ChatSendMessageRequest },
    /** The origin main's listener already took when it forwarded the hook. */
    forwarded?: CoreTerminalClaudePromptOrigin,
  ): Promise<void> {
    // Every submitted prompt consults who typed: a marker in the prompt's
    // text never decides by itself, so a forged one can't hide another
    // computer's typing.
    const reload = record.deferredToolsReloadContinuation !== undefined;
    const typed = input === 'typed' && !reload;
    const writes = forwarded ?? takeTerminalPromptOrigin(record.chatId, typed);
    // A typed prompt with none recorded fails closed; a retained input also
    // keeps its A1 mark.
    const remote =
      writes === 'remote' ||
      (typed && writes === 'none') ||
      (typeof input === 'object' && input.retained.remoteInput === true);
    // A reload continuation, an injected input or a launch prompt main
    // wrote decides only when another computer typed; otherwise it carries
    // no decision of its own.
    if (!remote && (reload || input === 'injected' || writes === 'main'))
      return;
    let committed = false;
    try {
      await getChatStateService().observeTerminalPrompt(
        {
          projectId: record.projectId,
          worktreeId: record.worktreeId,
          chatId: record.chatId,
        },
        { promptId, remote, startsTurn },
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
    // A remote decision that failed to commit still reads remote.
    // A result that settles after this terminal exited or was replaced
    // belongs to no running turn.
    if (
      this.records.get(
        runtimeKey(record.projectId, record.worktreeId, record.chatId),
      ) !== record
    )
      return;
    noteTerminalPromptCommit(record.chatId, { remote, startsTurn }, committed);
  }

  /** The chat's Bot memory admission ends with its turn (R8-D02). */
  private endBotTerminalTurn(record: RuntimeRecord): void {
    record.botMemoryContext = undefined;
    endBotChatTurn({ projectId: record.projectId, chatId: record.chatId });
  }

  // The daemon owns the state projection. A rejected observation must not
  // cancel local transcript, watcher, audit or plan work in main.
  private async advanceTurnState(
    record: RuntimeRecord,
    event: Extract<
      CoreClaudeTerminalEvent,
      { kind: 'hook' | 'sync' | 'interrupt' }
    >,
  ): Promise<'updated' | 'unavailable' | 'detached'> {
    try {
      return (await this.advance(record, event)) ? 'updated' : 'detached';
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
      delete record.automationTurnInputId;
      let retainedInput: ChatSendMessageRequest | undefined;
      if (submittedTurnId) {
        // The marker only correlates the provider's hook to a main-retained
        // input. Its text and presentation source confer no authority.
        const tabs = await readChatTabsFile(
          record.projectId,
          record.worktreeId,
          { chatIds: [record.chatId] },
        );
        if (
          this.records.get(
            runtimeKey(record.projectId, record.worktreeId, record.chatId),
          ) !== record
        )
          return;
        const tab = tabs.tabs.find(
          (candidate) => candidate.id === record.chatId,
        );
        retainedInput = tab
          ? retainedTerminalInput(tab, submittedTurnId)
          : undefined;
        if (retainedInput && isAutomationRunInput(retainedInput)) {
          record.automationTurnInputId = submittedTurnId;
          if (retainedInput.nativeAutomationRunInputId === submittedTurnId) {
            await getChatStateService()
              .observeNativeAutomationTerminalInput(
                record,
                submittedTurnId,
                'picked-up',
              )
              .catch((error: unknown) => {
                logMainProcessWarn(
                  '[claude-terminal] Failed to record scheduled prompt pickup:',
                  error,
                );
              });
          }
        }
      }
      const turn = acceptTerminalPresentationTurn(
        presentationChatKey(origin),
        submittedTurnId ?? randomUUID(),
        submittedTurnId && !retainedInput?.agentSenderProvenance
          ? 'automation'
          : 'user',
      );
      record.presentationTurnId = turn.turnId;
      // Without the retained input there is nothing to tell an agent's send
      // from a person's, so fail toward notifying.
      record.presentationTurnSource = retainedInput
        ? classifyTurnSource(retainedInput)
        : 'person';

      if (
        !record.deferredToolsReloadContinuation &&
        (turn.source === 'user' || turn.source === 'portal')
      ) {
        for (const id of handoffsAtSend) browserHandoffs.release(id);
      }
      const startsTurn =
        !record.turnCalls ||
        record.turnCalls.signal.aborted ||
        record.state.turnState !== 'running';
      // Bot memory admission follows this prompt (CAN-7385), decided before
      // the hook answers and so before the model can call a memory tool.
      record.botMemoryContext = await this.admitBotTerminalPrompt(
        record,
        getStringField(input.hookPayload, 'prompt'),
        submittedTurnId !== undefined,
        startsTurn,
      );
      // A host-generated id names the decision and its commit: the
      // presentation id comes from the prompt's text, which a typist controls.
      await this.observeTerminalPromptOrigin(
        record,
        randomUUID(),
        startsTurn,
        submittedTurnId === undefined
          ? 'typed'
          : retainedInput
            ? { retained: retainedInput }
            : 'injected',
        input.origin,
      );
      record.approvalTurnCancelled = false;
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
      record.codeGraphOrientationBlockedThisTurn = false;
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
      await this.acceptWatcherInput(record, undefined, occurredAt);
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
    let projection = await this.advanceTurnState(record, {
      kind: 'hook',
      name: input.hookEventName,
      at: hookAt,
    });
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
      try {
        const turnDiff = shouldCloseTerminalTurnDiff(input.hookEventName)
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
        );
      } catch (error) {
        if (shouldCloseTerminalTurnDiff(input.hookEventName)) {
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
    // The turn left `running` (Stop once its transcript synced, StopFailure,
    // SessionEnd): its plan-file edits may now sync back.
    if (
      shouldCloseTerminalTurnDiff(input.hookEventName) ||
      (previousTurnState === 'running' && record.state.turnState !== 'running')
    ) {
      this.endPlanTurn(record);
    }
    if (projection !== 'updated') return;
    this.syncIdleTtl(record);
    await this.persistTabState(
      record.projectId,
      record.worktreeId,
      record.chatId,
      {
        claudeTerminal: record.state,
      },
    );
  }

  private persistWatcherObservations(record: RuntimeRecord): Promise<void> {
    // Hooks and trailing import may overlap. Serialize snapshots so an older
    // write can never replace evidence accepted while that write was syncing.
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
        // The prior process can no longer write the duration record a Stop
        // was waiting for, so publish with what was imported.
        if (
          !observation.terminalDelivered &&
          observation.waitForDuration !== false
        ) {
          observation.waitForDuration = false;
          record.watcherObservationsDirty = true;
        }
        continue;
      }
      // A new CLI launch cannot acknowledge a prior process's accepted turn.
      // Legacy observations have no generation and are abandoned too.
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
    retainedId?: string,
    acceptedAt = Date.now(),
  ): Promise<void> {
    // Launch and the first UserPromptSubmit can overlap. Serialize so the
    // second sees the first's open observation instead of appending another.
    const pending = (record.watcherAcceptTail ?? Promise.resolve())
      .catch(() => undefined)
      .then(() =>
        this.acceptWatcherInputOrdered(record, retainedId, acceptedAt),
      );
    record.watcherAcceptTail = pending;
    // A watcher store or delivery failure means no watcher. It never fails
    // the terminal launch or hook that accepted the input.
    return pending.catch((error: unknown) => {
      logMainProcessWarn(
        '[claude-terminal] Watcher input acceptance failed:',
        error,
      );
    });
  }

  private async acceptWatcherInputOrdered(
    record: RuntimeRecord,
    retainedId: string | undefined,
    acceptedAt: number,
  ): Promise<void> {
    // These registry-backed scopes borrow a checkout but are not discoverable
    // projects and cannot have chat watchers. Do not alias them to the owner.
    if (
      record.projectId === CODE_REVIEW_CHAT_PROJECT_ID ||
      record.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID
    )
      return;
    const tabs = await readChatTabsFile(record.projectId, record.worktreeId, {
      chatIds: [record.chatId],
      fullTranscript: true,
    });
    const tab = tabs.tabs.find((candidate) => candidate.id === record.chatId);
    record.watcherObservations ??= await readTerminalWatcherObservations(
      record.runtimeDir,
    );
    this.reconcileAbandonedWatcherObservations(record);
    await this.flushDirtyWatcherObservations(record);
    const roots = (tab?.messages ?? []).filter(
      (message) => message.role === 'user' && !message.parentToolUseId,
    );
    const retainedRow =
      tab && isInputLedger(tab.inputDelivery)
        ? tab.inputDelivery.rows.find((row) => row.id === retainedId)
        : undefined;
    const retainedAttempt = retainedRow?.attempts.find(
      (attempt) => attempt.id === retainedRow.currentAttemptId,
    );
    const retained =
      roots.find((message) => message.id === retainedId)?.id ??
      retainedAttempt?.rootUserMessageId ??
      retainedRow?.payload.userMessageId ??
      retainedId;
    const retainedAcceptedAt = (): string =>
      new Date(
        roots.find((message) => message.id === retained)?.timestamp ??
          retainedRow?.createdAt ??
          Date.now(),
      ).toISOString();
    const startsChat = (): boolean =>
      !tab?.newChatStartedWatcherFiredAt &&
      !record.watcherObservations?.some((item) => item.startsChat) &&
      (tab?.newChatStartedWatcherPending === true ||
        roots.length === 0 ||
        (roots.length === 1 && roots[0]?.id === retained));
    // The first UserPromptSubmit acknowledges the launch input, not a new turn.
    const open = record.watcherObservations.find((item) => !item.terminalAt);
    if (open) {
      // That hook can be accepted before launch acceptance. Bind the launch's
      // retained input to its still-unpublished observation.
      if (retained && !open.sourceInputId) {
        open.sourceInputId = retained;
        open.sourceInputAcceptedAt = retainedAcceptedAt();
        open.startsChat = open.startsChat || startsChat();
        await this.persistWatcherObservations(record);
        await this.publishWatcherObservations(record);
      }
      return;
    }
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
      ...(roots.length ? { previousRootId: roots[roots.length - 1].id } : {}),
      ...(retained
        ? {
            sourceInputId: retained,
            sourceInputAcceptedAt: retainedAcceptedAt(),
          }
        : {}),
      ...(record.transcriptPath
        ? { transcriptPath: record.transcriptPath }
        : {}),
      startsChat: startsChat(),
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
    await this.persistWatcherObservations(record).catch((error: unknown) => {
      // The next flush retries; a watcher store failure never fails the hook.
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
    // The chat's root turns: core-daemon answers them under the daemon route
    // (CAN-6995); otherwise they come from the sync's lifecycle messages.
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
          // The root turns are the chat's full ordered root history. One
          // stable last-root marker excludes that history without copying it.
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
            record.watcherObservationsDirty = true;
          }
        }
        const sourceInputId = observation.sourceInputId;
        if (!sourceInputId) continue;
        // Acceptance evidence and a deterministic root boundary are already durable.
        // Stable event IDs make a crash before the batched delivery checkpoint replay-safe.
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
          await this.persistTabState(
            record.projectId,
            record.worktreeId,
            record.chatId,
            {
              newChatStartedWatcherPending: undefined,
              newChatStartedWatcherFiredAt: observation.acceptedAt,
            },
          );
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
        // Stop precedes Claude's duration write; SessionEnd, failure and explicit
        // interrupt are independently terminal once their root imports successfully.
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
        // Keep the same array identity: recovery also holds a reference to it.
        observations.splice(0, observations.length, ...pending);
        record.watcherObservationsDirty = true;
      }
      await this.flushDirtyWatcherObservations(record);
    }
  }

  /**
   * Open an audit-trail chat-turn entry for a terminal-driven turn. Mirrors
   * the Canopy-native `startChatTurn` wiring with `chatMode: 'terminal'` so
   * the Audit Trail records every executed turn regardless of surface.
   */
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
      await captureTurnStart(
        record.state.sessionKey,
        record.projectId,
        record.worktreeId,
      );
    } catch (error) {
      record.turnDiffCaptureActive = false;
      this.recordDiagnostic(record, 'terminal_turn_diff_capture_open_failure', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async closeTurnDiffCapture(
    record: RuntimeRecord,
  ): Promise<TurnDiffData | undefined> {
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

  /**
   * Begin the plan-file turn lease for a turn that just started running, in
   * the real worktree scope whose plan files it exposes (a plan-explore
   * sentinel resolves to its registered target). Idempotent while the
   * record's lease is live; supersedes a lease carried across a
   * deferred-tools reload.
   */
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
    // A no-op once the same-key turn above superseded it.
    inherited?.end();
  }

  /** End the record's plan-file turn leases, if any. Idempotent. */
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

  /** Detach the record's live plan-file turn lease without ending it. */
  private takePlanTurnLease(record: RuntimeRecord): PlanTurnLease | undefined {
    const lease = record.planTurnLease ?? record.inheritedPlanTurnLease;
    record.planTurnLease = undefined;
    record.inheritedPlanTurnLease = undefined;
    return lease;
  }

  /**
   * Daemon route: cancels the tracked plan implementation turn on core-daemon,
   * the same commit main's `settlePlanImplementation(record, 'cancelled')`
   * makes in process. A record without a session key never launched there.
   */
  private async settleDaemonPlanImplementationCancelled(
    record: RuntimeRecord,
  ): Promise<void> {
    const userMessageId =
      record.planImplementationUserMessageId ??
      record.pendingPlanImplementationUserMessageId;
    const sessionKey = record.state.sessionKey;
    if (userMessageId && sessionKey) {
      await settleClaudeTerminalLaunchOnDaemon({
        scope: { workspaceId: record.projectId, worktreeId: record.worktreeId },
        chatId: record.chatId,
        sessionKey,
        outcome: {
          kind: 'exited',
          planImplementationUserMessageId: userMessageId,
        },
      });
    }
    if (record.planImplementationUserMessageId === userMessageId)
      delete record.planImplementationUserMessageId;
    if (record.pendingPlanImplementationUserMessageId === userMessageId)
      delete record.pendingPlanImplementationUserMessageId;
  }

  /**
   * Daemon route: records the exited terminal state on core-daemon while this
   * launch's session key still owns the tab (in process: `persistTabState`).
   */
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

  /**
   * Records one tracked plan implementation phase with the chat authority:
   * core-daemon on the daemon route (`core.terminal.claude.launch.settle`
   * with a `plan` outcome, fenced to this launch's session key), else the
   * in-process `ChatStateService`. Resolves whether the tab still tracks that
   * turn unsettled.
   */
  private async recordPlanImplementationPhase(
    record: RuntimeRecord,
    userMessageId: string,
    phase: 'started' | 'completed' | 'failed' | 'cancelled',
  ): Promise<boolean> {
    if (resolveClaudeTerminalLaunchRoute()() !== 'daemon') {
      return getChatStateService().recordTerminalPlanImplementation(
        {
          projectId: record.projectId,
          worktreeId: record.worktreeId,
          chatId: record.chatId,
          userMessageId,
        },
        phase,
      );
    }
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

  /**
   * Daemon route: the terminal process exited on its own. One settle ends the
   * tracked plan implementation turn (cancelled on a clean exit, failed
   * otherwise) and records the exited state while this launch's session key
   * still owns the tab, as the in-process exit path does with
   * `settlePlanImplementation` and `persistTabState`. It waits for the hooks
   * already received, so a plan that completed is not reported as ended here.
   */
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
    await settleClaudeTerminalLaunchOnDaemon({
      scope: { workspaceId: record.projectId, worktreeId: record.worktreeId },
      chatId: record.chatId,
      sessionKey,
      outcome: {
        kind: 'exited',
        exitState,
        ...(userMessageId !== undefined
          ? {
              planImplementationUserMessageId: userMessageId,
              planOutcome: exitCode === 0 ? 'cancelled' : 'failed',
            }
          : {}),
      },
    });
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
    if (!record.auditTurnOpen) {
      return;
    }
    record.auditTurnOpen = false;
    record.auditUserMessageId = undefined;
    const observability = getExecutionObservabilityIngest();
    // Synthesize the turn-final result event Canopy-native Claude turns get
    // from the SDK stream so token totals land on the audit entry.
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

  /**
   * Reap idle auto-mode terminals: the surface is hidden between turns, so
   * an idle process is invisible background cost. Visible `'claude-code'`
   * terminals are never reaped.
   */
  private scheduleIdleTtl(record: RuntimeRecord): void {
    if (record.interfaceMode !== 'auto') {
      return;
    }
    if (record.state.turnState !== 'idle') {
      return;
    }
    const key = runtimeKey(record.projectId, record.worktreeId, record.chatId);
    this.clearIdleTtl(key);
    // A pending Mod admission relaunch reaps at once instead of after the TTL.
    const relaunch = record.relaunchWhenIdle === true;
    const timer = setTimeout(
      () => {
        this.idleTtlTimers.delete(key);
        const current = this.records.get(key);
        if (!current || current.state.turnState !== 'idle') {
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

  /**
   * After a Mod admission change, end auto-mode terminals so the next send
   * relaunches and decides admission again. A busy one ends when its turn
   * does. A terminal the person types into keeps running until it next
   * launches. `skipped` reaches only launches that skipped a Mod.
   */
  public relaunchForModAdmissionChange(scope: 'skipped' | 'all'): void {
    for (const record of Array.from(this.records.values())) {
      if (record.interfaceMode !== 'auto') continue;
      // A record that never launched has no skipped Mods. One still deciding
      // admission is flagged too: the reap waits until it is idle.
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
    const existing = this.inflightTranscriptSyncs.get(key);
    if (existing) {
      return existing;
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

  /**
   * Forward newly-imported raw transcript events into the open audit-trail
   * entry so terminal turns get the same transcript sidecars, message
   * counts, and tool counts as Canopy-native turns.
   *
   * Replays re-read the transcript from byte 0, so a lost cursor could feed
   * the session's entire history into the open turn. Instead of skipping
   * replays outright (which would finalize the turn with zero usage), feed
   * only the events whose ids match the genuinely-new imported messages —
   * mid-turn usage still accrues while the flood risk stays contained.
   */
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

  /**
   * Terminal turns bypass the Canopy-native send path that schedules the
   * chat-summary helper, so generated tab descriptions never populate for
   * terminal/auto chats without this hook. Canonical naming eligibility and
   * the shared scheduler coalesce attempts; failed writes remain retryable.
   */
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
    // CAN-6995: under the daemon agent host route main holds no chat state to
    // read the naming check from; the transcript import is the daemon's.
    if (routesTerminalTranscriptToDaemon()) return;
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
        // A failed eligibility read only skips this attempt; a later
        // transcript sync or send retries naming.
        // eslint-disable-next-line no-console
        console.warn('[chat-summary] Terminal naming check failed', error);
      });
  }

  private async emitTranscriptSyncResult(
    record: RuntimeRecord,
    result: TranscriptSyncResultWithMessages,
  ): Promise<ClaudeTerminalTranscriptSyncEventData | undefined> {
    // Raw provider transcript events stay in the main-process audit path; do
    // not include them (or the private imported message list) in the renderer
    // completion event.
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
      // CAN-6995: under the daemon agent host route the daemon committed the
      // import and publishes its chat events; main holds no chat state.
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
        .then(async (result) => {
          current.state = {
            ...current.state,
            lastSyncAt: Date.now(),
          };
          this.emitState(current);
          await this.persistTabState(
            current.projectId,
            current.worktreeId,
            current.chatId,
            { claudeTerminal: current.state },
          );
          // The turn timer may still be missing when slow Stop hooks delay
          // the `turn_duration` line — keep retrying within the cap.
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
      // Keep these lazy to avoid pulling registry and target-resolution
      // modules into the terminal session service's initialization cycle.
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
            // Escape uses Claude Code's own turn interruption. Keep hook and output
            // routes alive until it acknowledges the stop and finishes syncing.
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

  async handleHookCallback(
    sessionKey: string,
    body: ClaudeTerminalHookCallbackBody,
  ): Promise<unknown> {
    const record = Array.from(this.records.values()).find(
      (candidate) => candidate.state.sessionKey === sessionKey,
    );
    if (
      body.hookEventName === 'PreToolUse' &&
      record &&
      (record.interruptSettling || record.approvalTurnCancelled)
    ) {
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'The owning turn was cancelled.',
        },
      };
    }
    // A submitted prompt starts a turn: it carries a bounded hint when Ledger
    // entries assigned to this chat changed since it last looked. Computed
    // alongside the hook state work so both fit inside the hook's timeout.
    const ledgerHint =
      body.hookEventName === 'UserPromptSubmit' && record?.ledgerTools
        ? record.ledgerTools.assignmentHint()
        : undefined;
    await this.markHookState({
      sessionKey,
      hookEventName: body.hookEventName,
      hookPayload: body.hookPayload,
    });
    // A Bot chat's memory block for the prompt just submitted (CAN-7385).
    // Bot chats run App Advisor terminals, which never carry the Ledger hint.
    const botMemoryContext =
      body.hookEventName === 'UserPromptSubmit'
        ? record?.botMemoryContext
        : undefined;
    if (record && botMemoryContext !== undefined) {
      record.botMemoryContext = undefined;
      return {
        hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit',
          additionalContext: botMemoryContext,
        },
      };
    }
    if (ledgerHint) {
      const hint = await ledgerHint;
      return hint
        ? {
            hookSpecificOutput: {
              hookEventName: 'UserPromptSubmit',
              additionalContext: hint,
            },
          }
        : undefined;
    }
    if (body.hookEventName === 'SubagentStart') {
      return record?.codeGraphAvailableThisTurn
        ? {
            hookSpecificOutput: {
              hookEventName: 'SubagentStart',
              additionalContext: CLAUDE_CODE_GRAPH_STEERING_CONTEXT,
            },
          }
        : undefined;
    }
    if (
      isClaudeCodeGraphPostToolUse(
        body.hookEventName,
        isUnknownRecord(body.hookPayload)
          ? getStringField(body.hookPayload, 'tool_name')
          : undefined,
      )
    ) {
      const answer = readClaudeCodeGraphToolAnswer(
        isUnknownRecord(body.hookPayload)
          ? body.hookPayload.tool_response
          : undefined,
      );
      if (record && !answer.failed) {
        record.codeGraphOrientationBlockedThisTurn = false;
        const toolName = getStringField(body.hookPayload, 'tool_name');
        await recordClaudeCodeGraphOrientation(
          {
            projectId: record.projectId,
            worktreeId: record.worktreeId,
            chatId: record.chatId,
            cwd: record.cwd ?? '',
            turn: record.codeGraphOrientationTurn,
          },
          {
            toolUseId: getStringField(body.hookPayload, 'tool_use_id'),
            rebuildsGraph:
              toolName !== undefined &&
              isClaudeCodeGraphBuildToolName(toolName),
            answeredBuildAt: answer.lastBuildAt,
          },
        );
      }
      return undefined;
    }
    if (body.hookEventName !== 'PreToolUse') {
      return undefined;
    }
    if (!isUnknownRecord(body.hookPayload)) {
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Malformed approval hook payload.',
        },
      };
    }
    const toolName = getStringField(body.hookPayload, 'tool_name');
    const toolInput = body.hookPayload.tool_input;
    if (!toolName || !isUnknownRecord(toolInput)) {
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Invalid tool name or input.',
        },
      };
    }
    if (!record) {
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Approval session is unavailable.',
        },
      };
    }
    // Bot modes (CAN-10155): before the pass-through and any approval mode.
    const modeChat = {
      projectId: record.projectId,
      worktreeId: record.worktreeId,
      chatId: record.chatId,
      chatTurn: TERMINAL_CHAT_TURN,
      cwd: record.cwd,
      terminal: true,
      // A held call becomes an approval request (CAN-10415).
      toolUseId: getStringField(body.hookPayload, 'tool_use_id'),
    };
    const modeDenial = await botModeToolRefusal(modeChat, toolName, toolInput);
    if (modeDenial !== null) {
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: modeDenial,
        },
      };
    }
    if (
      record.assistantMode === 'app-advisor' &&
      toolName === APP_ADVISOR_TOOL_REGISTRY.watch_command.claudeToolName
    ) {
      // The App Advisor runtime resolves the selected worktree and owns the
      // sole command approval. The terminal cwd is intentionally unrelated.
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
        },
      };
    }
    if (!record.approvalSession) {
      if (isClaudeCodeGraphToolName(toolName)) {
        record.codeGraphOrientationBlockedThisTurn = true;
      }
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Approval session is unavailable.',
        },
      };
    }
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
    const graphScope = {
      projectId: record.projectId,
      worktreeId: record.worktreeId,
      chatId: record.chatId,
      cwd: record.cwd ?? '',
      turn: record.codeGraphOrientationTurn,
    };
    const graphCallId = getStringField(body.hookPayload, 'tool_use_id');
    // Also before a first build, which must orient later turns.
    if (graphCallId !== undefined && isClaudeCodeGraphToolName(toolName)) {
      await beginClaudeCodeGraphToolCall(graphScope, graphCallId, toolName);
    }
    const steeringContext = buildClaudeCodeGraphPreToolUseContext({
      toolName,
      toolInput,
      cwd: record.cwd ?? '',
      graphAvailable: record.codeGraphAvailableThisTurn === true,
      customSourceExtensions: record.codeGraphCustomSourceExtensionsThisTurn,
    });
    const additionalContext =
      steeringContext &&
      !(await isClaudeCodeGraphOrientationCurrent(graphScope))
        ? steeringContext
        : undefined;
    const advisoryContext =
      additionalContext && record.codeGraphOrientationBlockedThisTurn === true
        ? additionalContext
        : undefined;
    if (additionalContext && !advisoryContext) {
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: additionalContext,
          additionalContext,
        },
      };
    }
    // Plan mode's explicit bookkeeping exception, as in native Claude chats:
    // Ledger calls follow the ordinary approval policy, never a Plan mode
    // denial, and an allowed call carries a reminder that it grants no edits
    // or execution.
    const bookkeepingContext =
      record.planMode && isClaudePlanModeBookkeepingTool(toolName)
        ? CLAUDE_PLAN_MODE_BOOKKEEPING_CONTEXT
        : undefined;
    if (record.approvalMode === 'full-access') {
      const fullAccessContext = advisoryContext ?? bookkeepingContext;
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
          ...(fullAccessContext
            ? { additionalContext: fullAccessContext }
            : {}),
        },
      };
    }
    const approval = approvalCheckForClaudeTool(
      toolName,
      toolInput,
      record.cwd,
    );
    if (approval.failClosedReason) {
      if (isClaudeCodeGraphToolName(toolName)) {
        record.codeGraphOrientationBlockedThisTurn = true;
      }
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: approval.failClosedReason,
        },
      };
    }
    let outcome: ApprovalOutcome = { decision: 'allow' };
    for (const requirement of [
      approval,
      ...(approval.additionalRequirements ?? []),
    ]) {
      outcome = await record.approvalSession.check(requirement.check, {
        title: `Claude Code wants to use ${requirement.titleTool ?? toolName}`,
        details: requirement.details,
        suggestedTarget: requirement.suggestedTarget,
        toolUseId: getStringField(body.hookPayload, 'tool_use_id'),
      });
      if (outcome.decision !== 'allow') {
        break;
      }
    }
    if (outcome.decision !== 'allow') {
      outcome = {
        decision: 'deny',
        message: outcome.message ?? 'Approval check failed; denied by default.',
        ...(outcome.stopTurn ? { stopTurn: true } : {}),
      };
    } else {
      // The mode may have been lowered while the card was open.
      const afterCard = await botModeToolRefusal(modeChat, toolName, toolInput);
      if (afterCard !== null)
        outcome = { decision: 'deny', message: afterCard };
    }
    if (outcome.decision === 'deny' && isClaudeCodeGraphToolName(toolName)) {
      record.codeGraphOrientationBlockedThisTurn = true;
    }
    const modelContext =
      advisoryContext ??
      (outcome.decision === 'allow' ? bookkeepingContext : undefined);
    return {
      ...(outcome.stopTurn
        ? {
            continue: false,
            stopReason: outcome.message ?? 'Tool use denied and turn stopped.',
          }
        : {}),
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: outcome.decision,
        ...(outcome.message
          ? { permissionDecisionReason: outcome.message }
          : {}),
        ...(modelContext ? { additionalContext: modelContext } : {}),
      },
    };
  }

  /**
   * Status arrives byte-free (CAN-8071): the terminal port reports first
   * output and the interrupt line, from the daemon's events stream or from
   * an in-process terminal's own output, so no output reaches this service.
   */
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
    const isDaemonRoute = resolveClaudeTerminalLaunchRoute()() === 'daemon';
    if (
      !isDaemonRoute &&
      (record.planImplementationUserMessageId ||
        record.pendingPlanImplementationUserMessageId ||
        record.watcherObservations?.some((item) => !item.terminalAt))
    ) {
      const receivedHooks = record.state.sessionKey
        ? this.hookTails.get(record.state.sessionKey)
        : undefined;
      void (receivedHooks ?? Promise.resolve())
        .catch(() => undefined)
        .then(() =>
          this.settlePlanImplementation(
            record,
            payload.exitCode === 0 ? 'cancelled' : 'failed',
          ),
        )
        .then(() => this.settleExitedWatcherTurn(record, payload.exitCode))
        .catch((error: unknown) => {
          this.recordDiagnostic(record, 'terminal_transcript_sync_failure', {
            error: error instanceof Error ? error.message : String(error),
          });
        })
        .then(() => {
          if (
            record.watcherObservations?.some(
              (item) => item.terminalAt && !item.terminalDelivered,
            )
          )
            this.scheduleTrailingTranscriptSync(record, {
              sessionKey: record.state.sessionKey ?? '',
              hookEventName: 'SessionEnd',
              hookPayload: { source: 'exit-recovery' },
            });
        });
    }
    this.recordsByTerminalId.delete(payload.terminalId);
    this.closeAuditTurn(
      record,
      'interrupted',
      'Claude Code terminal process exited mid-turn.',
    );
    this.endPlanTurn(record);
    this.endBotTerminalTurn(record);
    forgetBotTerminalInput(record);
    forgetTerminalInput(record.chatId);
    // Detach synchronously. A later launch queues behind the generation's
    // release even when exit arrived during a hook.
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
    record.approvalSession?.dispose();
    record.approvalSession = undefined;
    this.closeDaemonHooks(record);
    record.turnCalls?.abort();
    const key = runtimeKey(record.projectId, record.worktreeId, record.chatId);
    this.clearIdleTtl(key);
    void this.removeRuntimeArtifacts(record, 'manual').catch((error) => {
      this.recordDiagnostic(record, 'claude_terminal_process_error', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
    // Daemon route: core-daemon owns the chat, so the exit (and the plan turn
    // it ends) settles there; stored watcher input never launches on it.
    void (
      isDaemonRoute
        ? this.settleDaemonTerminalExit(record, payload.exitCode)
        : this.persistTabState(
            record.projectId,
            record.worktreeId,
            record.chatId,
            {
              claudeTerminal: record.state,
            },
          )
    ).catch((error: unknown) => {
      this.recordDiagnostic(record, 'claude_terminal_process_error', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
    if (this.records.get(key) === record) this.records.delete(key);
    this.emitState(record);
  }

  private async settleExitedWatcherTurn(
    record: RuntimeRecord,
    exitCode: number | null,
  ): Promise<void> {
    await this.observeWatcherTerminal(
      record,
      exitCode === 0 ? 'interrupted' : 'error',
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

  /**
   * Stamp `firstOutputAt` when a freshly spawned CLI produces its first PTY
   * output. The renderer keeps a "starting" overlay over the terminal pane
   * until this lands, and the recorded spawn→output latency makes slow cold
   * starts attributable from session diagnostics.
   */
  /** A daemon terminal can report output or its exit before its launch resumes (CAN-5097 D16). */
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
    const record = this.recordsByTerminalId.get(terminalId);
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
    void this.persistTabState(
      record.projectId,
      record.worktreeId,
      record.chatId,
      {
        claudeTerminal: record.state,
      },
    ).catch(() => undefined);
  }

  private handleTerminalRunningChanged(
    payload: TerminalRunningChangedEvent,
  ): void {
    if (payload.running || payload.interruptedByUser !== true) {
      return;
    }
    const record = this.recordsByTerminalId.get(payload.terminalId);
    if (!record || record.state.turnState !== 'running') {
      return;
    }
    void this.settleUserInterruptedTurn(
      record,
      'terminal-running-changed',
    ).catch((error: unknown) => {
      this.recordDiagnostic(record, 'claude_terminal_process_error', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  /**
   * The CLI printed its user-interrupted status line (Q-D). A hint fires
   * once per match whatever the turn's state, so only a running turn
   * settles.
   */
  private handleTerminalInterruptHint(payload: TerminalStatusTarget): void {
    const record = this.recordsByTerminalId.get(payload.terminalId);
    if (!record || record.state.turnState !== 'running') {
      return;
    }
    void this.settleUserInterruptedTurn(record, 'terminal-output').catch(
      (error: unknown) => {
        this.recordDiagnostic(record, 'claude_terminal_process_error', {
          error: error instanceof Error ? error.message : String(error),
        });
      },
    );
  }

  private async settleUserInterruptedTurn(
    record: RuntimeRecord,
    source: InterruptSource,
  ): Promise<void> {
    if (record.state.turnState !== 'running' || record.interruptSettling) {
      return;
    }
    const startedAt = record.state.startedAt;
    if (startedAt === undefined) return;
    record.interruptSettling = true;
    record.approvalTurnCancelled = true;
    record.approvalSession?.invalidatePending?.();
    if (record.daemonHooks)
      // core-daemon denies the turn's later tool calls and withdraws its cards.
      void updateDaemonClaudeTerminalSession({
        scope: record.daemonHooks.scope,
        sessionKey: record.daemonHooks.sessionKey,
        turnCancelled: true,
      }).catch(() => undefined);
    record.turnCalls?.abort();
    this.endBotTerminalTurn(record);
    try {
      const interruptedAt = Date.now();
      await this.settlePlanImplementation(record, 'cancelled');
      await this.observeWatcherTerminal(
        record,
        'interrupted',
        false,
        interruptedAt,
      );
      let turnDiff: TurnDiffData | undefined;
      try {
        turnDiff = await this.closeTurnDiffCapture(record);
      } catch (error) {
        this.recordDiagnostic(record, 'claude_terminal_process_error', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (record.state.turnState !== 'running') {
        return;
      }
      if (INTERRUPT_TRANSCRIPT_SYNC_DELAY_MS > 0) {
        await new Promise((resolve) =>
          setTimeout(resolve, INTERRUPT_TRANSCRIPT_SYNC_DELAY_MS),
        );
      }
      if (!record.transcriptPath && record.state.sdkSessionId && record.cwd) {
        record.transcriptPath = await resolveClaudeCodeSessionTranscriptPath(
          record.state.sdkSessionId,
          record.cwd,
        );
      }
      const syncInput: HookStateUpdate = {
        sessionKey: record.state.sessionKey ?? '',
        hookEventName: 'SessionEnd',
        hookPayload: { source },
      };
      const fallbackTurnTimerKey =
        typeof record.state.startedAt === 'number'
          ? record.state.startedAt
          : interruptedAt;
      const fallbackTurnTimer = {
        id: `claude-terminal-interrupted-turn:${record.state.sessionKey ?? record.chatId}:${fallbackTurnTimerKey}`,
        ...(typeof record.state.startedAt === 'number'
          ? { startedAt: record.state.startedAt }
          : {}),
        completedAt: interruptedAt,
      };
      try {
        const result = await this.syncTranscriptForHook(
          record,
          syncInput,
          turnDiff,
          fallbackTurnTimer,
        );
        if (!importedTurnCompletionMessage(result)) {
          this.scheduleTrailingTranscriptSync(record, syncInput);
        }
      } catch (error) {
        this.recordDiagnostic(record, 'terminal_transcript_sync_failure', {
          transcriptPath: record.transcriptPath,
          eventType: source,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      const projection = await this.advanceTurnState(record, {
        kind: 'interrupt',
        startedAt,
        at: Date.now(),
      });
      if (projection === 'detached' || record.state.startedAt !== startedAt)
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
      await this.persistTabState(
        record.projectId,
        record.worktreeId,
        record.chatId,
        {
          claudeTerminal: record.state,
        },
      );
    } finally {
      record.interruptSettling = false;
    }
  }

  private emitState(record: RuntimeRecord): void {
    // The runtime-state shape itself does not embed routing ids, but the
    // IPC event router needs projectId/worktreeId to fan App Advisor events
    // out to the advisor window — without them, state changes (turn state,
    // readyForInput, firstOutputAt) only ever reach the main window and the
    // advisor surface goes stale.
    this.eventSender(IPC_CHANNELS.claudeTerminalStateChanged, {
      ...record.state,
      projectId: record.projectId,
      worktreeId: record.worktreeId,
      chatId: record.chatId,
    });
  }

  private async persistTabState(
    projectId: string,
    worktreeId: string,
    chatId: string,
    patch: Record<string, unknown>,
  ): Promise<void> {
    await enqueueChatTabMutation(projectId, worktreeId, async () => {
      const tabsFile = await readChatTabsFile(projectId, worktreeId);
      await writeChatTabsFile(projectId, worktreeId, {
        ...tabsFile,
        tabs: tabsFile.tabs.map((tab) =>
          tab.id === chatId ? { ...tab, ...patch } : tab,
        ),
      });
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

  /**
   * CAN-9905: opens core-daemon's session for a launch it starts. Main vouches
   * for the launch once; the daemon redeems the token, writes the staged
   * files and puts the token into the CLI's environment at its start.
   */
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
    // The token reaches the CLI through core-daemon only.
    if (
      Object.values(launch.env).includes(launch.authToken) ||
      launch.files.some((file) => file.content.includes(launch.authToken))
    )
      throw new Error('The terminal launch carried its route token.');
    // core-daemon checks only the paths sent here: name the files of the
    // workspace whose policy governs the chat, never a sentinel's.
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
    } finally {
      // Redeemed once or never: a voucher never outlives its launch.
      withdrawClaudeTerminalLaunch(launchId);
    }
    record.daemonHooks = {
      scope,
      sessionKey: launch.sessionKey,
      cardWindow: launch.cardWindow,
    };
    // A mode chosen while the session opened reached no session: send it now.
    // Later changes find `daemonHooks` and are sent as they happen.
    if ((record.approvalMode ?? 'ask') !== sentMode)
      await updateDaemonClaudeTerminalSession({
        scope,
        sessionKey: launch.sessionKey,
        approvalMode: record.approvalMode ?? 'ask',
      });
  }

  /** Ends core-daemon's session: its token and open cards go with it. */
  private closeDaemonHooks(record: RuntimeRecord): void {
    const hooks = record.daemonHooks;
    if (!hooks) return;
    record.daemonHooks = undefined;
    void closeDaemonClaudeTerminalSession(hooks.scope, hooks.sessionKey).catch(
      () => undefined,
    );
  }

  /** The daemon-owned record a request names, when every field matches. */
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

  /**
   * Shows the card core-daemon asked for and returns the click (CAN-9905).
   * Main's approval policy is not consulted: the daemon decided to ask.
   * Null when the card ended unanswered, which the daemon takes as a deny.
   */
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
        // Policy is core-daemon's: a card stays a card until clicked.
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

  /** Code Graph steering text for a daemon-owned session's hook: data only. */
  public async daemonCodeGraphFacts(
    request: Extract<
      WorkerAgentHostActionRequest,
      { kind: 'claudeTerminal.codeGraph.context' }
    >,
  ): Promise<{ context: string | null; orientationCurrent: boolean }> {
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
    const steering = buildClaudeCodeGraphPreToolUseContext({
      toolName,
      toolInput,
      cwd: record.cwd ?? '',
      graphAvailable: record.codeGraphAvailableThisTurn === true,
      customSourceExtensions: record.codeGraphCustomSourceExtensionsThisTurn,
    });
    if (!steering) return none;
    return {
      context: steering,
      orientationCurrent: await isClaudeCodeGraphOrientationCurrent({
        projectId: record.projectId,
        worktreeId: record.worktreeId,
        chatId: record.chatId,
        cwd: record.cwd ?? '',
        turn: record.codeGraphOrientationTurn,
      }),
    };
  }

  /**
   * A submitted prompt's facts for a daemon-owned session: the Ledger hint,
   * and whether Bot modes check the turn's tool calls. Data only.
   */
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

  /**
   * Main's Bot mode gate for a governed turn's tool call (CAN-10155): Bot
   * modes stay main's. Its refusal text, or null to proceed.
   */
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

  /**
   * Presents a hook core-daemon already answered (CAN-9905): the window's
   * terminal state, transcript import, turn diffs, plan file sync, watchers,
   * audit and Code Graph orientation records. It decides nothing.
   */
  public async projectDaemonHook(
    request: Extract<
      WorkerAgentHostActionRequest,
      { kind: 'claudeTerminal.hook.observed' }
    >,
  ): Promise<void> {
    const record = this.daemonHookRecord(request);
    if (!record) return;
    const payload = request.hookPayload;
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
      await beginClaudeCodeGraphToolCall(graphScope, toolUseId, toolName);
    if (isClaudeCodeGraphPostToolUse(request.hookEventName, toolName)) {
      const answer = readClaudeCodeGraphToolAnswer(
        isUnknownRecord(payload) ? payload.tool_response : undefined,
      );
      if (!answer.failed && toolName !== undefined)
        await recordClaudeCodeGraphOrientation(graphScope, {
          toolUseId,
          rebuildsGraph: isClaudeCodeGraphBuildToolName(toolName),
          answeredBuildAt: answer.lastBuildAt,
        });
    }
    await this.markHookState({
      sessionKey: request.sessionKey,
      hookEventName: request.hookEventName,
      hookPayload: payload,
      ...(request.origin !== undefined && { origin: request.origin }),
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
    service = new DefaultClaudeTerminalSessionService();
  }
  return service;
}
