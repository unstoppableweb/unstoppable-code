import type {
  CodeGraphBuildState,
  CodeGraphReadFailure,
  CodeGraphSnapshotState,
} from '@canopy/protocol/code-graph-state';
import type { AgentArtifactCarryByTurn } from '@canopy/protocol/agent-artifacts';
import type {
  BotModeOrigins,
  StoredBotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import type { AgentModelConfig } from '@canopy/protocol/agent-model-config';
import type {
  AgentProviderType,
  ChatInterfaceMode,
} from '@canopy/protocol/agent-providers';
import type {
  ApprovalMode,
  ApprovalRule,
} from '@canopy/protocol/approval-policy';
import type {
  ApprovalRequestDetails,
  ApprovalRuleTarget,
  SecretInputApprovalPrompt,
} from '@canopy/protocol/approvals';
import type { CodexSpeed } from '@canopy/protocol/automations';
import type {
  CardStateV2,
  OperationOrigin,
  TranscriptContentField,
  TranscriptTarget,
} from '@canopy/protocol/canopy-core';
import type { PersistedToolOutputReference } from '@canopy/protocol/canopy-core/core';
import type { DataSharingOptInFeature } from '@canopy/protocol/canopy-server';
import type { ChatModel } from '@canopy/protocol/chat-models';
import type { ManagedDelegationMode } from '@canopy/protocol/delegation/discovery';
import type { InstalledItemStatus } from '@canopy/protocol/installed-items';
import type { McpActivationRecord } from '@canopy/protocol/mcp-servers';
import type { MemorySearchFact } from '@canopy/protocol/memory';
import type { ModelRoutingAttributionV1 } from '@canopy/protocol/model-routing';
import type { AgentExecutionHarness } from '@canopy/protocol/models';
import type {
  AgentTranscriptInjectedPrompt,
  AgentTurnSource,
  UsageInitiationSource,
} from '@canopy/protocol/observability';
import type { OrgProjectMoveErrorCode } from '@canopy/protocol/org-projects';
import type { AutomationsPanelVariant } from '@canopy/protocol/panels';
import type { ShareablePluginRef } from '@canopy/protocol/plugins';
import type { PluginProvider } from '@canopy/protocol/plugins/catalog';
import type {
  ChatTabPluginSelections,
  PluginSelectionTombstones,
} from '@canopy/protocol/plugins/selections';
import type {
  AppAdvisorProjectAgentAccessMode,
  CodeGraphPreferenceMode,
  OllamaConnectionMode,
  ProjectOwnerContext,
  WorkspaceLayoutMode,
} from '@canopy/protocol/preferences';
import type {
  AutoResumeMetadata,
  ChatAgentSentInfo,
  ChatInputDeliveryLedger,
  ChatSteeringCapabilities,
  ClaudeConnectorAvailability,
  RemoteControlQuestionControl,
  SendWhileRunning,
  TrackedPlanImplementation,
  ChatTurnPhase,
  QueuedMessageWaitingReason,
  QueuedMessageRetryBlockedReason,
  QueuedMessageSteerRefusal,
  SettingsHeldChange,
  TrackedPlanImplementationInput,
  ChatPlanReviewApproval,
  ChatInputDeliveryAction,
} from '@canopy/protocol/remote-control/shell';
import type { AgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import type { ChatWatcherFiredInfo } from '@canopy/protocol/remote-control/shell/input-delivery';
import type { RunShareScope } from '@canopy/protocol/runs';
import type { ThinkingLevel } from '@canopy/protocol/thinking';
import type {
  TurnFeedbackRating,
  TurnFeedbackReason,
} from '@canopy/protocol/turn-feedback';
import type { WorkspaceType } from '@canopy/protocol/workspace-type';
import type {
  TranscriptDescriptor,
  TranscriptPage,
  TranscriptViewRequest,
} from '../transcript-storage';
import type { PersistedChatTurnState } from '../turn';
import type {
  AgentUsage,
  AiCreditsNoBillingSourceState,
  ChatAttachmentPromptContext,
  ChatTabUsage,
  ClaudeModsSkippedEntry,
  FileReference,
  LlmProviderUsageLimitBannerState,
  PersistedChatBlock,
  PersistedChatMessage,
  PersistedVisualReference,
} from '../types';
import type { TurnDiffData } from './activity-panel';
import type { AssistantMode } from './assistant-mode';
import type { BrowserJavaScriptDialogType } from './browser';
import type { AgentSendAcceptanceFacts } from './chat-send-actions';
import type { FileDiffContext } from './code-review';
import type { DeferredToolsReloadState } from './deferred-tools';
import type {
  TrackedPlanReviewStatus,
  TrackedPlanSource,
} from './execution-types';
import type { SplitPrBlocker } from './github';
import type { InvocableInventoryEntry } from './invocable-inventory';
import type { MemorySyncMode, MemorySyncScopeState } from './memory-sync';
import type { ModelHarness } from './model-harnesses';
import type { PipelinePackageCapabilityOverlay } from './pipeline';
import type { PrimaryChatRefusal, BotId } from '@canopy/protocol/chat-targets';
export type {
  AgentModelConfig,
  AgentProviderType,
  ChatInterfaceMode,
  ChatModel,
  PersistedChatMessage,
};

export type TargetUpdateRelation = 'upgrade' | 'current' | 'downgrade';

/**
 * One turn's rating as the renderer holds it, keyed by `userMessageId` on
 * `PersistedChatTab.turnFeedback`.
 *
 * `syncState` is persisted deliberately: a rating queued in the local outbox
 * must still render as recorded after a restart, and a `failed` upload keeps
 * the rating rather than silently reverting the user's click.
 */
export interface TurnFeedbackEntry {
  rating: TurnFeedbackRating;
  syncState: 'pending' | 'synced' | 'failed';
  ratedAt: number;
  reason?: TurnFeedbackReason;
  hasComment?: boolean;
  feedbackId?: string;
}

// ---------------------------------------------------------------------------
// Discovery types (slim versions of SDK types for serialization)
// ---------------------------------------------------------------------------

export interface SlashCommandData {
  name: string;
  description: string;
  argumentHint?: string;
  displayName?: string;
  insertText?: string;
  /**
   * Which section of the Fast Slash Menu this row belongs to. `'discovered'`
   * rows are already enabled/available for the tab; `'available'` rows must be
   * enabled (via {@link InvocableInventoryEntry.enableRef}) before insertion.
   */
  section?: 'discovered' | 'available';
  /**
   * Concrete invocable-inventory row backing this slash command, when this row
   * originates from the invocable inventory. `desktop-shared` owns
   * {@link InvocableInventoryEntry}, so the typed field lives here. The
   * boundary-safe `SlashCommandOption` in `@canopy/ui-rich` carries this only
   * through its opaque `data?: unknown` slot.
   */
  inventoryEntry?: InvocableInventoryEntry;
}

export interface McpServerStatusData {
  name: string;
  status: 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled';
  serverInfo?: { name: string; version: string };
  error?: string;
  scope?: string;
  tools?: { name: string; description?: string }[];
}

export interface WorktreeDiscovery {
  slashCommands: SlashCommandData[];
  mcpServers: McpServerStatusData[];
  discoveredAt: string;
  providerType?: AgentProviderType;
  /**
   * Plugins this chat turned on whose Mod its next Claude launch leaves out,
   * so the composer can say so before a message is sent. A restored tab keeps
   * it; the notice reads each Mod's current state, so one allowed since then
   * shows as allowed.
   */
  skippedMods?: ClaudeModsSkippedEntry[];
}

// ---------------------------------------------------------------------------
// Adhoc multi-repo combine flow
//
// The combine flow takes an existing worktree and merges it with another
// workspace's repo set into an adhoc multi-repo destination workspace. The
// renderer needs the response to be expressive enough that it can migrate
// chat tabs, file tabs, and selected repos without re-running identity
// matching (which lives in the backend).
// ---------------------------------------------------------------------------

/**
 * Strategy for the destination workspace:
 * - `temporary`: create a new, local-only multi-repo workspace (default for
 *   one-off combinations). The persisted `temporary` flag is set to `true`.
 * - `update-source-workspace`: combine into the join workspace itself,
 *   permanently extending its repo set.
 */
export type AdhocMultiRepoMode = 'temporary' | 'update-source-workspace';

/**
 * Canonical ordering of the telemetry sharing scopes, least invasive → most
 * invasive. Every surface that enumerates scopes iterates this instead of
 * hard-coding an order, so the admin and member views stay in lockstep.
 */
export const TELEMETRY_SHARING_SCOPES = [
  'metadata',
  'plans',
  'summaries',
  'transcripts',
] as const;

/** One telemetry sharing scope key. */
export type TelemetryScopeKey = (typeof TELEMETRY_SHARING_SCOPES)[number];

/**
 * Per-tab AI Credits fallback routing decision (CAN-838). Owned per chat tab in
 * the renderer store and threaded into the agent session so the main process
 * injects gateway proxy env at session spawn. Routing is always session/tab
 * scoped — never global.
 */
export interface AiCreditsRoutingState {
  /** True when this session should route through AI Credits. */
  active: boolean;
  /**
   * `'session'` — route for this session ("just this time" / mode `on-quota`
   * auto-route). `'persistent'` — a durable choice: either global mode `on`, or
   * an explicit per-chat "AI Credits" billing-toggle selection. It does not by
   * itself imply the global mode is `on`. Persistent routing is only cleared
   * by the user. Session routing is ignored once {@link resetsAt} passes or
   * once the provider's native account changes after {@link activatedAt}
   * (CAN-4200); see `isAiCreditsRoutingInEffect` in
   * `ai-credits-routing-state.ts`, which main and the renderer both apply.
   */
  scope: 'session' | 'persistent';
  /** ms since epoch when routing was activated. */
  activatedAt: number;
  /**
   * Provider-reported quota reset time (ms since epoch), when known.
   * Session-scoped routing stops applying at this time. Session routing that
   * starts without one learns it from a later usage read, retried after the
   * provider's Retry-After while the chat's composer is mounted (CAN-7484).
   * Until then it stays in effect until the user clears it, the provider's
   * native account changes, or main records restored allowance
   * (`subscriptionRestoredAt`, CAN-3992).
   */
  resetsAt?: number;
  /**
   * Gateway model id to route through. When omitted the session falls back to
   * its selected model id for registry lookup.
   */
  modelId?: string;
}

/**
 * Main-owned acceptance evidence, never a display DTO or an ingress grant.
 * Unknown origin/owner facts must fail closed before acceptance, not be stored.
 * Delayed delivery revalidates authorization without replacing these facts.
 */
export type AgentSenderProvenance = {
  version: 1;
  /** ISO timestamp captured once at acceptance. */
  capturedAt: string;
  /** Stable accepted-input identity used across retries and terminal delivery. */
  acceptedInputId: string;
  /**
   * The Bots this input carries (CAN-10162): the sending turn's set plus the
   * sending Bot. Read with `parseBotModeOrigins`; absent on inputs accepted
   * before the field existed.
   */
  botModeOrigins?: BotModeOrigins;
} & (
  | {
      sender: Extract<ChatAgentSentInfo['sender'], { kind: 'project' }>;
      owner: ProjectOwnerContext;
    }
  | {
      sender: Extract<ChatAgentSentInfo['sender'], { kind: 'bot' }>;
      owner: { kind: 'none' };
    }
  | {
      sender: Extract<ChatAgentSentInfo['sender'], { kind: 'pipeline' }>;
      /** The run's owner; the evidence a pipeline send is authorized by. */
      owner: ProjectOwnerContext;
      /** The trusted execution segment was resumed by the scheduler. */
      automationContinuation?: true;
      /** The agent chat whose admission applied (D11); absent for user-originated runs. */
      agentOrigin?: { projectId: string; worktreeId: string; chatId: string };
    }
);

export type ClaudeTerminalTurnState =
  | 'uninitialized'
  | 'starting'
  | 'idle'
  | 'running'
  | 'exited'
  | 'error'
  | 'cleaning_up';

export interface ClaudeTerminalRuntimeState {
  /** Identifier of the live managed terminal session, if any. */
  terminalId?: string;
  /**
   * Per-runtime session key shared with the bundled `claude` CLI via the
   * generated MCP/hook configs. Used to scope HTTP routes
   * (`/canopy/mcp/worktree-session/<sessionKey>` and
   * `/canopy/hooks/claude-terminal/worktree-session/<sessionKey>`) without
   * leaking project/worktree/chat IDs into the URL.
   */
  sessionKey?: string;
  /**
   * Canonical Claude SDK session identifier captured from the most recent
   * launch. This is the handoff key when switching between terminal mode and
   * the Canopy-native SDK so resumption picks up the same conversation.
   */
  sdkSessionId?: string;
  /** Current turn-state machine value. Authoritative for ownership checks. */
  turnState: ClaudeTerminalTurnState;
  /**
   * True once the Claude CLI has issued its first hook callback for this
   * runtime, proving the TUI is initialized and able to accept pasted input.
   * `turnState` flips to `'idle'` as soon as the process spawns, which is too
   * early to write keystrokes — input written before readiness is swallowed
   * by CLI startup. Senders must check this flag before TUI writes and fall
   * back to the initial-prompt launch path otherwise.
   */
  readyForInput?: boolean;
  /**
   * Unix-ms when the spawned CLI produced its first PTY output. Absent while
   * the process is still booting silently — the renderer keeps a "starting"
   * overlay over the terminal pane until this is set so users never stare at
   * a blank screen during cold CLI startup.
   */
  firstOutputAt?: number;
  /** Unix-ms when the active turn started, when {@link turnState} === 'running'. */
  startedAt?: number;
  /** Unix-ms of the most recent hook callback observed for this runtime. */
  lastHookAt?: number;
  /** Unix-ms of the most recent successful transcript sync. */
  lastSyncAt?: number;
  /** Human-readable description of the most recent failure, when applicable. */
  lastError?: string;
}

/**
 * @deprecated Internal compatibility request for pre-revisioned call sites.
 * Renderer/Portal transport must use {@link ChatSendMessageCommand}; this
 * shape contains main-derived routing state and is not accepted by chat:command.
 */
/** A `tool_result` a forked Claude chat sends for a call its anchor left open. */
export interface ClaudeForkToolResult {
  toolUseId: string;
  content: string;
}

/** See `ChatSendMessageRequest.admittedApproval`. */
export interface ChatSendAdmittedApproval {
  approvalMode: ApprovalMode;
  sessionApprovalRules: ApprovalRule[];
}

export interface ChatSendMessageRequest {
  /** Host-only: an older controller cannot acknowledge Persistent effort. */
  legacyCodexEffort?: true;
  projectId: string;
  worktreeId: string;
  chatId: string;
  userMessageId: string;
  /** Main-owned: this send resumes the chat's turn an app restart interrupted. */
  resumesInterruptedTurn?: boolean;
  /** Trusted backend provenance, stripped at ordinary composer ingress. */
  autoResume?: AutoResumeMetadata;
  /** Captured at acceptance; absent means manual for legacy callers. */
  modelSelectionMode?: 'auto';
  /**
   * Host-internal, never persisted: run this turn with the settings the live
   * provider session already uses (Run now on a held row, generated
   * deliveries), leaving the chat's saved settings for a later turn.
   */
  useLiveSessionSettings?: true;
  /** Main-process attribution projected onto completed turn telemetry. */
  modelRouting?: ModelRoutingAttributionV1;
  /** Stable provider-side deduplication identity when a local send is retried. */
  clientUserMessageId?: string;
  /** Pending async question represented by this queued answer, if any. */
  asyncQuestionId?: string;
  /**
   * Main-owned trusted marker naming who sent this message for the person:
   * another Canopy chat (set only by the agent send orchestration, with
   * `agentSenderProvenance` and the hidden sender context) or an external MCP
   * agent (set only by the Portal adapter from a validated command origin).
   * Renderer, Portal and tool ingress must never supply it.
   */
  agentSent?: AgentSentInfo;
  /**
   * Host-only (CAN-8335): another computer's window or a hosted controller
   * sent this input. Set by main only after the remote send is validated in
   * its scope, kept on a queued send across a restart and committed onto the
   * user message, where it decides whether its turn may use this computer's
   * host-only actions. Every ingress must reject it.
   */
  remoteInput?: true;
  /**
   * Host-only (CAN-8826): a tracked plan's Execute, marked by main when it
   * admits the send. Its queued dispatch reads the live chat for its path;
   * other queued sends skip that read. Every ingress must reject it.
   */
  queuedPlanImplementation?: true;
  /**
   * Host-only (CAN-7947): the sending computer's name, taken at IPC entry
   * from this computer's own pairing record, never from the payload. Bounded
   * plain text for display on a held queued row only; never used for
   * lookup, routing or any decision. Every ingress must reject it.
   */
  remoteSenderLabel?: string;
  /**
   * Background send that must keep the scope's active chat. Carried on the
   * request so a queued send restored after a restart keeps it too.
   */
  preserveActiveTab?: boolean;
  /**
   * The explicit title of a chat this send starts. The chat takes it instead
   * of a title derived from the first message.
   */
  title?: string;
  text: string;
  fileReferences?: FileReference[];
  attachmentPaths?: string[];
  attachmentPromptContexts?: ChatAttachmentPromptContext[];
  planMode?: boolean;
  approvalMode?: ApprovalMode;
  sessionApprovalRules?: ApprovalRule[];
  /**
   * Main-owned: the chat's approval mode and session rules when an agent send
   * was admitted against them. Its turn never runs with more: the stricter
   * mode, only allow rules held then, and their deny rules too. Kept on a
   * queued send.
   */
  admittedApproval?: ChatSendAdmittedApproval;
  modelConfig?: AgentModelConfig;
  /** @deprecated Use modelConfig.thinkingLevel. */
  thinkingLevel?: ThinkingLevel;
  model?: ChatModel;
  sdkSessionId?: string;
  /**
   * Opaque instruction block captured with `sdkSessionId`, including Global
   * Instructions and opted-in repository rules for supported code chats.
   * Resumes reuse inline text and index metadata. Files read through an index
   * or @file reference remain live, not a historical file snapshot.
   */
  globalInstructionsSnapshot?: string;
  codexReconstructionSeedId?: string;
  /** Fork the resumed Claude session instead of continuing it in place. */
  claudeForkSession?: boolean;
  /**
   * Claude Code chain uuid the forked resume must stop at (SDK
   * `resumeSessionAt`). Derived from the forked tab's own transcript, so a
   * source session that advanced after the fork was created still resumes
   * only the turns the fork kept. Only meaningful with `claudeForkSession`
   * and `sdkSessionId`; ignored otherwise.
   */
  claudeForkResumeAt?: string;
  /**
   * The pending point-in-time fork could not retain its source session safely,
   * so the provider must start fresh and mark the persisted fork provenance.
   */
  claudeForkStartsFresh?: boolean;
  /**
   * Answers for tool calls left open at `claudeForkResumeAt`. An independent
   * fork is taken from inside the source's own tool call, so its anchor ends on
   * that call; the fork's first message answers it (and any sibling calls)
   * before its text. Only applied to a forked resume the CLI accepts.
   */
  claudeForkToolResults?: ClaudeForkToolResult[];
  pluginSelections?: ChatTabPluginSelections;
  /** Main-process-only capability roots installed with an automation. */
  packageOverlay?: PipelinePackageCapabilityOverlay;
  /**
   * Per-chat permission for SearchDeferredTools / LoadDeferredTools. Missing
   * values are treated as allowed for backward compatibility.
   */
  deferredToolsAllowed?: boolean;
  deferredToolsReloadEnabledResources?: NonNullable<
    AgentTranscriptInjectedPrompt['deferredToolsReload']
  >['enabledResources'];
  interfaceMode?: ChatInterfaceMode;
  providerType?: AgentProviderType;
  /** Captured execution harness. Clients may echo this but cannot override main. */
  executionHarness?: ModelHarness;
  /**
   * The sender chose `executionHarness` for the fresh chat this send
   * reserves, as a picker's harness choice does: the tab is pinned to it and
   * the choice is checked against the model's chat harness options. Only an
   * agent action sets this; every other sender echoes a captured harness,
   * which pins nothing.
   */
  executionHarnessChoice?: true;
  /** @deprecated Use modelConfig.fastMode. */
  codexFastModeEnabled?: boolean;
  codexProposalMode?: 'optional' | 'required';
  /** Input mode for this message — 'voice' triggers a system_instruction block guiding the model to tolerate transcription errors. */
  inputMode?: 'typed' | 'voice';
  /** Send-while-running choice; absent means `queue`. No host reads it yet (CAN-7349). */
  sendWhileRunning?: SendWhileRunning;
  /** The turn the user saw running when they chose to steer. No host reads it yet. */
  steerTurnId?: string;
  /**
   * For multi-repo workspaces: the repo whose checkout the agent should run
   * in. `WORKSPACE_ROOT_REPO_ID` or `undefined` resolves to the workspace
   * worktree root (current default). Ignored for single-repo projects and
   * standalone chats.
   */
  selectedRepoId?: string;
  /**
   * Classification of what initiated this turn. User-entered chat defaults
   * to `user`; background services such as automations set this explicitly
   * so usage metrics and transcript markers can distinguish them.
   */
  initiationSource?: UsageInitiationSource;
  /**
   * Main-only: who started this turn, when the sender knows better than the
   * request's other markers (a fork's `Continue`, for example). Read through
   * `classifyTurnSource`. `chat:send-message` drops it from renderer input.
   */
  turnSource?: AgentTurnSource;
  /**
   * Renderer-supplied (CAN-10162 C1c): the Bots a send the renderer made for
   * a Bot's tool call carries, from the set main put on that call. The
   * `chat:send-message` handler takes it off every request before its
   * untrusted-input check; it keeps it only from this computer's own app
   * window on an `app_advisor` send and writes it into the main-owned
   * `botModeOrigins`. Nothing else reads it.
   */
  routedBotModeOrigins?: BotModeOrigins;
  /** Host-created delivery identity. Persisted queue replay must recheck live ownership. */
  managedDelegationDeliveryId?: string;
  /**
   * Main-only: the host-issued id of a delegation completion notice batch
   * (equal to `userMessageId`). Unlike `managedDelegationDeliveryId` the row
   * stays a visible watcher-class row. Trusted batch provenance is checked at
   * admission, not against live-root delivery slots. Untrusted ingress rejects it.
   */
  delegationNoticeBatchId?: string;
  /**
   * Marks a queue row the user never sees, such as a delegate's request to
   * its parent. Its payload is never rendered; surfaces hide the row.
   */
  internalRow?: ChatInternalRow;
  /** Optional display name for the scheduled activity that initiated this turn. */
  automationName?: string;
  /**
   * Present when this message was generated by a fired Canopy watcher rather
   * than typed by the user. Persisted onto the resulting user message and
   * projected into host queue views so both the queued and sent bubbles can
   * render the watcher-fired treatment.
   */
  watcherFired?: ChatWatcherFiredInfo;
  /** Watcher outbox delivery this message carries; main rechecks it at ingress. */
  watcherDeliveryId?: string;
  /** Main-only durable provenance; never publish in queue/display projections. */
  agentSenderProvenance?: AgentSenderProvenance;
  /** Host-only origin for a scheduler send on the retained native route. */
  nativeAutomationRunInputId?: string;
  /**
   * Host-only (CAN-10162 C2a): the Bot mode origins of an automation's run
   * that main fires on the retained native route, kept on its user message
   * with any its captured sender carries. Every ingress must reject it. C3:
   * main also sets it to the Bots that started the work this message
   * delivers (a watcher's arming turn, a fork's source turn); read and
   * validated at each call, it only adds limits.
   */
  botModeOrigins?: StoredBotModeOrigins;
  /**
   * Main-only: an accepted agent send held until its code task finishes
   * setup. `startedChat` marks the first message of a chat the sender started
   * in a new worktree, admitted with the sender's approvals carried there.
   * Renderer, Portal and tool ingress must reject it.
   */
  agentSendSetup?: { version: 1; startedChat?: true };
  /**
   * Main-only: the per-turn override a pipeline send was accepted with (D2).
   * Its settings are already applied to this request; it is kept so queued
   * dispatch can tell an admitted approval override from a captured copy.
   */
  turnOverride?: ChatSendTurnOverride;
  /**
   * Main-only: run this turn quickly (see {@link ChatSendMessageCommand.quickTurn}).
   * The request keeps the chat's own settings; the turn caps them once they
   * are resolved, and the live session records the chat's own.
   */
  quickTurn?: true;
  /**
   * Main-only: an automation's own send facts (CAN-4549). Its fields are
   * already applied to this request; kept so a queued or setup-held row
   * restored after a restart keeps its tab lineage.
   */
  automationDispatch?: ChatSendAutomationDispatch;
  /**
   * Stable user-message ids represented by a main-process watcher queue
   * consolidation. Main uses these to record provider acceptance for every
   * constituent delivery, so a later retry cannot dispatch one again.
   */
  consolidatedWatcherUserMessageIds?: string[];
  /**
   * Main-only saved-merge parts, never transcript or untrusted input. Fields
   * omitted here are shared by every part (merge requires deep equality).
   * Restore only when these ids equal consolidatedWatcherUserMessageIds in
   * order; an older writer may have extended the row without this snapshot.
   */
  watcherPartSnapshots?: readonly {
    userMessageId: string;
    kind: string;
    text: string;
    hiddenContext?: ChatSendMessageRequest['hiddenContext'];
    clientUserMessageId?: string;
    watcherDeliveryId?: string;
    delegationNoticeBatchId?: string;
  }[];
  /**
   * True when this send may start a newly tracked chat (including forked
   * tabs, which may already hold history). The send's acceptance claims the
   * tab's one-time chat-start marker only while it is unclaimed and this is
   * the chat's first visible input, then fires the chat-start watcher, so
   * exactly one committed send starts the chat.
   */
  startsNewTrackedChat?: boolean;
  /**
   * Identifies which assistant runtime should handle this message. Defaults
   * to the regular worktree/chat runtime. When set to `'app-advisor'`, the
   * backend uses the App Advisor system prompt, plugin set, and tool
   * registry — and as a contract behavior also ignores `planMode` and
   * `codexProposalMode` (those modes are not applicable to the App
   * Advisor).
   *
   * The `'pipeline-editor'` member exists for backend type-checking and
   * session/turn stamping only — the renderer never emits it here. The
   * Pipeline-Editor drawer is routed by its sentinel target
   * ({@link PIPELINE_EDITOR_PROJECT_ID} / {@link PIPELINE_EDITOR_WORKTREE_ID}),
   * not by this field. See {@link AssistantMode}.
   */
  assistantMode?: AssistantMode;
  /**
   * Out-of-band context the user did not type but that the assistant
   * should still see. `app-advisor-ui-state` carries the same
   * {@link AppAdvisorUiStateEnvelope} that flows over
   * `IPC_CHANNELS.appAdvisorStateChanged`, plus a pre-rendered text
   * description the agent can read directly. `canopy-watcher-event` carries
   * provider-only watcher payload details for Canopy-generated follow-ups.
   * `plan-explore-comment-instructions` carries provider-only instructions
   * for handling submitted plan comments without showing those instructions in
   * the visible chat transcript. `code-review-comment-instructions` is the
   * code-review analog, carrying provider-only instructions for handling
   * submitted review comments.
   * `file-comment-instructions` carries the corresponding guidance for
   * comment threads the agent reads and answers with `GetFileComments` /
   * `RespondToFileComment`: file, diff, code review, and Change Diagram
   * comments, and tracked-plan comments a plan panel submits to the owning
   * worktree's ordinary chat. The kind does not tell them apart; a plan
   * submission's text says the threads are on a tracked plan, and its
   * message names the plan's title and id.
   * Pairing codes and other secrets are excluded by construction in
   * {@link AppAdvisorUiStateSnapshot}.
   */
  hiddenContext?:
    | {
        kind: 'app-advisor-ui-state';
        envelope: AppAdvisorUiStateEnvelope;
        text: string;
      }
    | {
        kind: 'canopy-watcher-event';
        text: string;
      }
    | {
        /** Main-only: renderer and Portal ingress must reject this kind. */
        kind: 'agent-sender-context';
        text: string;
      }
    | {
        kind: 'plan-explore-comment-instructions';
        text: string;
      }
    | {
        kind: 'code-review-comment-instructions';
        text: string;
      }
    | {
        kind: 'file-comment-instructions';
        text: string;
      }
    | {
        /**
         * Main-only (CAN-10119): the live share message the owner attached,
         * as `core.liveShareComment.owner.quote` wraps it from the core
         * store (attributed, untrusted data). Main resolves it at the turn's
         * provider chokepoint from the quote marker's comment id; no request
         * carries it, and renderer, Portal and tool ingress reject it, so no
         * caller supplies quote text.
         */
        kind: 'live-share-quote';
        text: string;
      };
  /**
   * The project a person sent this message to a Bot about (BOTS-05, P2), such
   * as the project row the Bot was opened from. Hidden context for this
   * message only: the Bot's identity block names it, it wins over the Bot's
   * pins for "this project", and it is stored on the message, never on the
   * chat. Grants no access. Only Bot chats read it.
   */
  contextProjectId?: string;
  /**
   * One-shot provider-only instructions persisted on the originating chat tab
   * and appended to the next turn's system/developer prompt.
   */
  pendingSystemInstructions?: PendingSystemInstruction[];
  /**
   * The tracked plan the user is working with when this message was sent
   * (captured from the renderer's active Plan panel). Scoped to this request
   * only: main validates it against the request's own worktree and turns it
   * into a one-turn plan-file instruction. Never derived from a chat's
   * `trackedPlanId` and never stored on the tab.
   */
  activePlan?: ChatActivePlanContext;
  /**
   * App Advisor-specific routing hints. The App Advisor is a global,
   * singleton assistant (see {@link APP_ADVISOR_PROJECT_ID} /
   * {@link APP_ADVISOR_WORKTREE_ID}), but it sometimes needs to know which
   * worktree the user is currently focused on so its tools can act on the
   * right cwd.
   */
  appAdvisorContext?: {
    cwd?: {
      projectId: string;
      worktreeId: string;
      selectedRepoId?: string;
    };
  };
  /**
   * Per-session AI Credits fallback routing decision (CAN-838). Sent when the
   * originating tab has active routing so the backend threads it into
   * `AgentSessionOptions` and the provider session injects gateway proxy env at
   * spawn. Absent when the tab is not routing through AI Credits.
   */
  aiCreditsRouting?: AiCreditsRoutingState;
  /**
   * Per-chat billing-framework override forcing the user's native
   * Claude/Codex subscription for this turn, even when a global AI Credits
   * routing mode is active. Threaded from the originating tab so the backend
   * can force native billing at session spawn. Absent when the tab has no
   * explicit subscription override.
   */
  subscriptionBillingOverride?: boolean;
}

export type ChatQueueOrigin = 'desktop' | 'portal';

/** A queue row that no surface renders; see {@link ChatSendMessageRequest.internalRow}. */
export interface ChatInternalRow {
  kind: 'delegation-request';
  /** The delegate whose request this row carries. */
  delegationId: string;
  /** One plain line that may stand in for the payload; never the payload itself. */
  displayLine: string;
}

export interface ChatCancelRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

// ---------------------------------------------------------------------------
// External project import (CAN-2439)
//
// Bulk-import of local Claude, Codex, T3 Code, and OpenCode projects. Discovery is read-only over
// the provider stores; import registers Canopy projects (git roots become
// single-repo projects, ordinary folders become external Cowork projects) and
// optionally projects compatible local conversations into persisted chat tabs.
// See docs/external-project-import.md.
// ---------------------------------------------------------------------------

export const EXTERNAL_PROJECT_PROVIDERS = [
  'claude',
  'codex',
  't3code',
  'opencode',
] as const;

export type ExternalProjectProvider =
  (typeof EXTERNAL_PROJECT_PROVIDERS)[number];

export type FileTabViewMode = 'raw' | 'preview' | 'table' | 'diff';

export interface ShowFilesWorkspaceTarget {
  projectId: string;
  worktreeId: string;
}

export interface ShowFilesChatOrigin extends ShowFilesWorkspaceTarget {
  chatTabId: string;
}

/** Main-resolved policy. Intent is supplied by a trusted UI entrypoint, never a tool argument. */
export type ShowFilesPresentation = 'foreground' | 'background' | 'deferred';

export type ShowFilesPresentationReason =
  | 'automation_turn'
  | 'browser_handoff'
  | 'unknown_turn';

/**
 * Locally-persisted record that a finished chat session has been shared as a
 * private-, team-, or organization-scoped run. Its presence drives the persistent "Shared"
 * indicator and the manage (re-share / unshare) affordance without a cloud
 * round-trip on load; unshare recomputes the deterministic idempotency key from
 * the session identity rather than depending on `externalId` (which may be
 * stale). Cleared when the run is unshared.
 */
export interface SharedRunMetadata {
  /** The server-minted `SharedRun.externalId` returned at share time. */
  externalId: string;
  /** Target team external id, when shared at team scope. */
  teamId?: string;
  /** Display name of the target team, for the "Shared to …" header. */
  teamName?: string;
  /** Target organization external id, when shared at organization scope. */
  organizationId?: string;
  /** Display name of the target organization, for the "Shared to …" header. */
  organizationName?: string;
  /** Scope the shared-run grant was published at. */
  shareScope: RunShareScope;
  /** ISO instant the run was (re-)shared. */
  sharedAt: string;
  /**
   * Server `SharedRun.commentRevision` last observed by the main-process
   * comment poller (CAN-397). Absent until the run has been polled at least
   * once. Comments themselves are never stored locally — this is only the
   * cheap "has anything changed" scalar behind the unread badge.
   */
  commentRevision?: number;
  /**
   * Comments added since the user last opened this run's comments. Absent or
   * `0` when there is nothing unread. Cleared through
   * `IPC_CHANNELS.runsCommentsMarkSeen`.
   */
  unreadCommentCount?: number;
}

export interface AppliedOrgMemoryTurn {
  /**
   * The organization that was searched for this turn (CAN-3457): the org that
   * owns the chat's work. Feedback is sent to this org. Absent on turns
   * persisted before it was recorded; those keep their facts but are
   * read-only.
   */
  organizationExternalId?: string;
  /** Server search occurrence id used to scope one-time feedback. */
  searchId?: string;
  facts: MemorySearchFact[];
}

/** A provider's session parked by a provider switch (CAN-6445). */
export interface ParkedProviderSession {
  sdkSessionId: string;
  globalInstructionsSnapshot?: string;
  codexReconstructionSeedId?: string;
  /** The session's next send must still fork it (a pending Claude fork). */
  claudeForkSessionOnNextSend?: true;
  /** User turns the chat had when the session was parked. */
  userMessageCount?: number;
}

export interface PersistedChatTab {
  /** Last actual Claude launch, written only by canonical event ingestion. */
  claudeConnectorAvailability?: ClaudeConnectorAvailability;
  /** Main-owned activation recovery facts. Transfers and forks strip replay authority. */
  mcpActivation?: McpActivationRecord;
  executionContext?: string;
  id: string;
  /** Main-owned acceptance receipt, used to reconcile a durable resume attempt after exit. */
  lastAcceptedUserMessageId?: string;
  /**
   * Main-owned record of turns that ended before any provider accepted
   * them, keyed by user message id. Written in the commit that ends the
   * turn and dropped when the same message is accepted later.
   */
  unacceptedTurnEnds?: Record<string, 'cancelled' | 'failed'>;
  /**
   * Main-owned record of how turns ended, keyed by user message id: once they
   * ran, written from the canonical turn's end, with an empty completion
   * recorded as failed, and, when no provider accepted them, in the commit
   * that records their unaccepted end. Dropped when the same turn runs again.
   * Bounded: completed ends, which acceptance order also reports, are dropped
   * before failed or cancelled ones.
   */
  turnEnds?: Record<
    string,
    { outcome: 'completed' | 'failed' | 'cancelled'; endedAt: number }
  >;
  /** Main-owned input ownership for delayed root terminal attribution. */
  rootTurnInputIds?: Record<string, string[]>;
  /**
   * Host-only (CAN-8335): set while the chat's turns are another computer's,
   * naming the remote input, answer or edit that set it. Only the
   * repository's commit step derives it from each commit's own writes and
   * clears it, when a turn starts from an input of this computer's own.
   */
  remoteTurnLatch?: string;
  /**
   * Host-only (CAN-8423): a turn whose first input bound in a commit that
   * couldn't read that input. Only the repository's commit step derives it,
   * evaluates it under the bind's rules at the next commit that reads the
   * chat's transcript, and drops it when the latch is set again or a newer
   * turn binds.
   */
  remoteTurnPendingBind?: { turnId: string; inputId: string };
  /** Main-owned durable fence for committed root terminal reductions. */
  reducedRootTerminalTurnIds?: string[];
  /**
   * Main-owned record of turns an app restart interrupted, keyed by user
   * message id: the turn that resumed each (`resumedBy`), or `abandoned`
   * when another turn started instead. Empty while a turn awaits a resume.
   */
  interruptedTurns?: Record<string, { resumedBy?: string; abandoned?: true }>;
  /** Main-owned input attempts; never restored into ordinary queue drain. */
  inputDelivery?: ChatInputDeliveryLedger<ChatSendMessageRequest>;
  title: string;
  /** Persisted Auto intent; absence remains manual. */
  modelSelectionMode?: 'auto';
  /**
   * Main-owned per-turn Auto history: user message id → the model Auto picked
   * for that turn. Kept on the tab, not the message, because the user message
   * is (re)materialized after routing resolves.
   */
  autoRoutedModels?: Record<string, ChatModel>;
  /** User-owned name; generated descriptions remain independent. */
  customTitle?: string;
  /** Main-owned naming lifecycle: pending prompt preview or permanently closed. */
  automaticTitleState?: 'pending' | 'closed';
  /** Initial generated chat title, independent of the user's custom name. */
  description?: string;
  messages: PersistedChatMessage[];
  /** V2 metadata descriptor; bodies are selected separately by read APIs. */
  transcript?: TranscriptDescriptor;
  /** Transport projection only. False means history has not been selected. */
  transcriptLoaded?: boolean;
  /**
   * Web core projection only: the harness a cloud chat runs on, from its
   * snapshot's settings (CAN-6761). Its model picker offers only models on
   * it, as the web's does. Absent when the web core names none.
   */
  capturedHarness?: AgentExecutionHarness;
  transcriptWindow?: Omit<TranscriptPage, 'messages'>;
  /** Injected organization-memory facts keyed by their sent user message id. */
  memoryByMessageId?: Record<string, AppliedOrgMemoryTurn>;
  /**
   * Presentation-safe pipeline-run receipts carried forward by an agent turn,
   * keyed by the owning user-message id. Optional and additive to chat-tabs v1.
   */
  agentArtifactCarryByTurn?: AgentArtifactCarryByTurn;
  createdAt: string;
  /**
   * Discriminator for the kind of tab being persisted. Absent values mean
   * `'chat'` for backward compatibility with existing persisted state.
   *
   * Invariant: when `kind === 'file'`, the tab persists with `messages: []`
   * and the chat-side fields (`model`, `providerType`, `thinkingLevel`,
   * `pluginSelections`, `discovery`, `usage`, etc.) are inert. The renderer
   * is responsible for skipping discovery / defaults-sync on file tabs; the
   * type itself just carries the data.
   */
  kind?: 'chat' | 'file';
  /**
   * Absolute path to the file backing this tab. Only set when
   * `kind === 'file'`; ignored otherwise.
   */
  filePath?: string;
  /**
   * Last selected renderer mode for file tabs that support a raw/rich toggle.
   * Absent values default to `'raw'`.
   */
  fileViewMode?: FileTabViewMode;
  fileDiffContext?: FileDiffContext;
  /**
   * Pinned tabs stick to the left of the tab strip, render compact (icon only,
   * no label, no close button on hover), and reveal a rich popover below the
   * pill on hover. Persisted so pinning survives navigation and restart.
   */
  pinned?: boolean;
  /**
   * `'primary'` marks a Bot's Primary chat (BOTS-04). The Bot record's
   * `primaryChatId` is the authority; this is its mirror on the tab, so the
   * chat state service can refuse delete, archive, fork, close, move and
   * auto-archive without a registry read. Only the main-owned
   * `ChatStateService.ensurePrimaryTab` and `clearPrimaryRole` set or clear
   * it: no seed, patch, fork, copy or restore carries it.
   */
  role?: 'primary';
  planMode?: boolean;
  approvalMode?: ApprovalMode;
  /** Chat-lifetime approval rules ("session" scope). Copied into forks/branches as an independent seed. */
  sessionApprovalRules?: ApprovalRule[];
  thinkingLevel?: ThinkingLevel;
  modelConfig?: AgentModelConfig;
  /** @deprecated Read only. Use modelConfig.speed. */
  codexFastModeEnabled?: boolean;
  /**
   * Main-owned: the requested Codex speed retained while this tab runs a
   * non-Codex provider, so a Codex → other → Codex model round trip restores
   * the user's choice instead of the provider default. Written only by
   * `chat.set_model` (atomically with the provider change) and cleared when the
   * tab returns to Codex. Never an execution input for non-Codex providers.
   */
  retainedCodexSpeed?: CodexSpeed;
  /** Selected model for this tab. */
  model?: ChatModel;
  /**
   * True once the user picked this tab's model themselves. Additive optional,
   * so `ChatTabsFile.version` stays `1`. Lane-aware defaults are re-stamped on
   * pristine tabs as availability facts settle; this bit is what stops that
   * re-stamp from silently reverting a deliberate choice.
   */
  modelExplicitlyChosen?: boolean;
  /**
   * True once the user picked this tab's billing framework themselves. The raw
   * `aiCreditsRouting` / `subscriptionBillingOverride` bits cannot stand in for
   * this: lane resolution now SEEDS `aiCreditsRouting` on a credits-lane chat,
   * so their mere presence no longer implies a deliberate choice.
   */
  billingExplicitlyChosen?: boolean;
  /** User-selected effort on an empty draft that still follows its model default. */
  thinkingLevelExplicit?: boolean;
  /**
   * The model this tab was seeded with. A pristine tab still holding its own
   * seed is safe to re-stamp; one that no longer matches was changed by
   * something other than the default resolver and is left alone.
   */
  defaultStampModel?: ChatModel;
  /** Provider lock for this tab (persisted so resumed sessions stay on the same provider). */
  providerType?: AgentProviderType;
  /**
   * Harness captured when the conversation first starts. Absence denotes an
   * empty unpinned tab or a legacy payload requiring compatibility inference.
   */
  executionHarness?: ModelHarness;
  /** Explicit draft choice; keeps an empty chat pinned across reloads. */
  executionHarnessExplicitlyChosen?: boolean;
  /**
   * Unread marker (agent produced output the user has not viewed). Persisted
   * so unread badges survive app restart and so main can derive the
   * worktree's `chatBadges` summary without renderer involvement.
   */
  unread?: boolean;
  /**
   * Set while `unread` came from the user's explicit "Mark as unread" rather
   * than unseen output. Meaningful only while `unread` is true; every other
   * unread write clears it.
   */
  unreadMarkedManually?: boolean;
  /**
   * Counts raises of the chat's unread and attention markers (CAN-7866): a
   * new unread mark, attention shown again, a plan review, a turn's end and
   * a waiting question. Only main's `raiseMarker` writes it. A read or
   * attention acknowledgement from another computer's window names the one
   * it saw, and clears nothing if the chat has been raised since. Absent
   * until the first raise.
   */
  markerRevision?: number;
  /** Persisted so the approval bar survives app restart. */
  pendingPlanExit?: Record<string, unknown>;
  /** Correlates a plan-resolution command with the proposal it reviewed. */
  pendingPlanExitRequestId?: string;
  /**
   * The plan-approving send whose admission cleared this chat's review. Any
   * later change to the review or planning mode clears it, so a refused send
   * restores the review only over the state its own admission left (CAN-7877).
   */
  planReviewAdmissionId?: string;
  /** Accepted implementation turn; outcome and end time are main-owned. */
  trackedPlanImplementation?: TrackedPlanImplementation | null;
  trackedPlanId?: string;
  trackedPlanSource?: TrackedPlanSource;
  trackedPlanReviewStatus?: TrackedPlanReviewStatus;
  pendingSystemInstructions?: PendingSystemInstruction[];
  hasOutstandingProposal?: boolean;
  latestRevisionNumber?: number;
  proposalMode?: 'optional' | 'required';
  /** SDK session ID for resuming the conversation after app restart. */
  sdkSessionId?: string;
  /** Opaque Global Instructions plus opted-in repo rule snapshot at session creation. */
  globalInstructionsSnapshot?: string;
  /**
   * Content-addressed Codex-only history seed used when an imported or stale
   * rollout cannot be resumed directly. The seed contains native Responses
   * API items and is consumed through thread/inject_items on the next turn.
   */
  codexReconstructionSeedId?: string;
  /**
   * Main-owned: each provider's session from before the chat last switched
   * away from it, keyed by provider (CAN-6445). A provider switch moves the
   * active session here instead of deleting it, and switching back resumes it
   * when the chat has had no user turn since. Never pruned by a switch.
   */
  providerSessions?: Partial<Record<AgentProviderType, ParkedProviderSession>>;
  /**
   * Main-owned: the chat switched provider and its next turn starts a fresh
   * session, so that turn carries the conversation so far as a seed
   * (CAN-6445). Cleared when the new provider's session is recorded.
   */
  providerSwitchSeedPending?: boolean;
  /**
   * One-shot Claude continuity marker for a newly forked/branched chat.
   * The next resumed provider turn must create an independent session rather
   * than appending to the source chat's session.
   */
  claudeForkSessionOnNextSend?: boolean;
  /**
   * Auto-archive marker for chats that should leave the live tab strip once a
   * turn finishes. Set by hook chat actions with `autoArchive: true`, by the
   * agent-facing SetAutoArchive tool and by the user. It lasts one turn, the
   * one in `autoArchiveTurnId`: main archives the chat when that turn
   * completes, and clears the marker when that turn ends without completing
   * or a newer turn starts. It is also cleared when the user or agent
   * disables auto-archive or the user restores the chat. It survives an
   * archive snapshot so an auto-un-archived chat keeps the marker.
   */
  autoArchive?: boolean;
  /**
   * Main-owned: the turn the `autoArchive` marker belongs to, written from
   * live turn state when the marker is set. A marker set while no turn runs,
   * or written without one, has none until the next turn adopts it.
   */
  autoArchiveTurnId?: string;
  /**
   * Marks a newly-created or forked tracked chat whose first new user message
   * has not yet emitted the App Advisor "new chat started" watcher event.
   * Existing non-empty historical chats omit this so routine follow-up turns
   * do not retroactively trigger the watcher after upgrade.
   */
  newChatStartedWatcherPending?: boolean;
  /**
   * Diagnostic timestamp for the one-time "new chat started" watcher event.
   * Stored so retries/reloads do not re-emit for the same tracked chat.
   */
  newChatStartedWatcherFiredAt?: string;
  /**
   * Stable source identity for chat tabs cloned by adhoc workspace/worktree
   * migration. Used only to make retrying the same migration idempotent.
   */
  adhocMigrationSource?: {
    projectId: string;
    worktreeId: string;
    tabId: string;
  };
  /**
   * Identity of the chat this tab was forked or branched from, when
   * applicable. Set by the fork/branch actions. Drives the "Forked from
   * conversation" link anchored at the fork point in the transcript, which
   * navigates back to the source chat — its live tab if it is still active, or
   * the archived transcript view if it has since been archived.
   */
  forkedFrom?: {
    projectId: string;
    worktreeId: string;
    chatId: string;
    /** Set when the fork also crossed execution harnesses. */
    continuedFromProvider?: AgentProviderType;
    /**
     * Id of the last message inherited from the source at fork time. The
     * "Forked from conversation" divider is anchored immediately after this
     * message so it stays pinned to the fork point in the timeline and new
     * turns accumulate below it. Absent when the fork carried no messages
     * (the divider then sits at the top of the transcript).
     */
    atMessageId?: string;
    /**
     * The fork discarded a later source tail, so retaining the Claude session
     * requires a valid point-in-time resume anchor on its first send.
     */
    resumePointRequired?: boolean;
    /**
     * `fresh` means copied display history without provider context.
     * `visible-transcript` means a fresh OpenCode session seeded with copied
     * top-level user/assistant text; hidden context and attachments are absent.
     * The transcript renders the shared disclosure for either case.
     */
    modelContext?: 'fresh' | 'visible-transcript';
  };
  /**
   * Set when this session has been shared as an org-scoped run (CAN-395).
   * Drives the persistent "Shared" indicator and the manage popover. Cleared
   * on unshare.
   */
  sharedRun?: SharedRunMetadata;
  /**
   * Absolute path to a synthetic markdown attachment generated by the
   * "Revert" action that summarizes the rolled-back changes. The renderer
   * prepends this path to `attachmentPaths` on the next user message so the
   * model can read the summary; the field is cleared on send.
   */
  pendingRevertAttachmentPath?: string;
  /**
   * Bounded watcher attribution waiting for a Claude Terminal transcript row.
   * Persisted so a renderer reload between prompt submission and transcript
   * reconciliation does not strip the canonical user message's provenance.
   */
  pendingClaudeTerminalWatcherMessages?: Array<{
    text: string;
    submittedText?: string;
    deliveryId?: string;
    watcherFired: ChatWatcherFiredInfo;
  }>;
  /**
   * Composer-local one-time scheduled-send selection. Persisted alongside
   * other chat draft metadata so switching tabs, reloads, and restarts do not
   * drop a staged schedule before the user sends or clears it.
   */
  scheduledSendDraft?: { runAt: string };
  readOnly?: boolean;
  /** The tool this chat was imported from by the external project import. */
  importedFrom?: ExternalProjectProvider;
  staleSessionDetected?: StaleSessionInfo;
  /**
   * Sanitized record of the most recent provider usage-limit banner detected
   * for this tab. Persisted (tab metadata only — never alters `messages`) so
   * the banner survives app restart. Absent for tabs that have never hit a
   * usage limit.
   */
  llmProviderUsageLimitBanner?: LlmProviderUsageLimitBannerState;
  /**
   * Most recent marked hosted no-billing-source failure for this tab. Kept as
   * metadata so a runtime recovery banner can survive transcript hydration.
   */
  aiCreditsNoBillingSource?: AiCreditsNoBillingSourceState;
  /**
   * `dismissKey` of the most recently dismissed usage-limit banner. A later
   * rate-limit event with a different `dismissKey` re-shows the banner. Absent
   * when the user has not dismissed a banner for this tab.
   */
  dismissedLlmProviderUsageLimitBannerKey?: string;
  /**
   * @deprecated Read-compat only: pre-rename key for
   * {@link PersistedChatTab.llmProviderUsageLimitBanner}. Canonical load
   * migrates it via `normalizeLegacyPersistedChatTab`; never write it.
   */
  claudeUsageLimitBanner?: LlmProviderUsageLimitBannerState;
  /**
   * @deprecated Read-compat only: pre-rename key for
   * {@link PersistedChatTab.dismissedLlmProviderUsageLimitBannerKey}.
   * Canonical load migrates it; never write it.
   */
  dismissedClaudeUsageLimitBannerKey?: string;
  /**
   * Per-tab AI Credits fallback routing decision (CAN-838). Set when the user
   * accepts the in-chat fallback prompt (or mode `on` routes from session
   * start). Persisted as tab metadata so routing survives app restart; the
   * renderer threads it into the agent session so the main process injects
   * gateway proxy env at session spawn. Absent when the tab is not routing.
   */
  aiCreditsRouting?: AiCreditsRoutingState;
  /**
   * Authoritative billing route used by the provider session. Persist both
   * `true` and `false` so hydration does not confuse a requested AI Credits
   * route with the route that main actually selected. Absent on older tabs
   * whose route outcome was never recorded.
   */
  aiCreditsRouted?: boolean;
  /**
   * Per-chat billing-framework override forcing the user's native
   * Claude/Codex subscription for this tab, even when a global AI Credits
   * routing mode (`on` / `on-quota`) is active. Set when the user explicitly
   * picks "Subscription" in the model selector's billing toggle. Mutually
   * exclusive with an active `aiCreditsRouting`; absent for new/normalized tabs
   * (silent default → subscription). Persisted as tab metadata so the choice
   * survives app restart.
   */
  subscriptionBillingOverride?: boolean;
  pluginSelections?: ChatTabPluginSelections;
  /** Portable projection used only by session export/import. */
  portablePluginSelections?: {
    refs: ShareablePluginRef[];
    mcpServers: Array<{ name: string; catalogId?: string }>;
    unresolved: string[];
  };
  /**
   * Inherited defaults this chat has explicitly turned off: project defaults
   * (`defaultPluginSelections` of its workspace) and global defaults alike.
   * The field keeps its original name for persisted-data compatibility. See
   * {@link PluginSelectionTombstones}.
   */
  disabledGlobalPluginSelections?: PluginSelectionTombstones;
  /**
   * Plugin-selection layering version (see
   * `INHERITED_PLUGIN_DEFAULTS_VERSION`). `1` means `pluginSelections` holds
   * only this chat's own choices and project defaults are inherited live.
   * Absent marks a chat whose selection may still hold copies of project
   * defaults (written before defaults were inherited live, or created by a
   * surface that seeds a copy). Before the project's defaults next change,
   * main strips copies of the defaults being replaced once and stamps the
   * current version.
   */
  inheritedPluginDefaultsVersion?: number;
  /**
   * Per-chat permission for deferred skill/plugin/MCP discovery and loading.
   * Missing values are treated as allowed for existing persisted chats.
   */
  deferredToolsAllowed?: boolean;
  /** Per-tab cached command discovery (persisted so slash commands survive restart). */
  discovery?: WorktreeDiscovery;
  /** Per-tab usage tracking. */
  usage?: ChatTabUsage;
  /** Per-agent usage keyed by the agent's toolUseId. */
  agentUsage?: Record<string, AgentUsage>;
  /** Per-turn file diff summaries keyed by the user message ID. */
  turnDiffs?: Record<string, TurnDiffData>;
  /**
   * Per-turn thumbs up/down ratings keyed by the user message ID (CAN-1521).
   * Persisted alongside {@link turnDiffs} so a rating survives a restart —
   * including one still queued in the local outbox.
   */
  turnFeedback?: Record<string, TurnFeedbackEntry>;
  /**
   * Timestamp (ms since epoch) of the last user dismissal from the overview
   * page's unread-chats panel. Suppresses overview surfacing of lingering
   * plan reviews, stale/locked sessions, and general unread state until new
   * activity or a new plan review arrives in this tab.
   */
  attentionDismissedAt?: number;
  /**
   * For multi-repo workspaces: the repo whose worktree checkout the agent
   * should run in. `WORKSPACE_ROOT_REPO_ID` or `undefined` resolves to the
   * workspace worktree root. Locked once the session has started because
   * Claude SDK / Codex app-server bind cwd at session creation.
   */
  selectedRepoId?: string;
  /**
   * Which chat-interface surface drives this tab. Missing values are treated
   * as `'canopy'` so existing persisted tabs continue to load with the
   * Canopy-native chat experience.
   */
  interfaceMode?: ChatInterfaceMode;
  /**
   * Last-known managed Claude Code terminal runtime state for this tab.
   * Persisted so the renderer can rehydrate the idle-gating and resume-state
   * UX on app restart without round-tripping to the main process. Absent for
   * tabs that have never launched the managed terminal.
   */
  claudeTerminal?: ClaudeTerminalRuntimeState;
}

export interface ChatTabsFile {
  version: 1;
  /** Exact committed journal revision represented by this compatibility file. */
  revision?: number;
  tabs: PersistedChatTab[];
  activeTabId: string;
  /** Last editable chat tab selected before focus moved to a file tab. */
  lastActiveEditableChatId?: string;
  /** Last provider selected on a chat tab, retained when a file tab is active. */
  lastActiveChatProvider?: AgentProviderType;
  /**
   * Pending Canopy ask-user prompts for tabs in this worktree. Stored at the
   * file level because the renderer tracks these by request id while the
   * question card is matched to transcript tool_use blocks at render time.
   */
  pendingQuestions?: PersistedPendingQuestion[];
  /**
   * Pending Canopy tool-approval prompts for tabs in this worktree. Stored at
   * the file level for the same reason as `pendingQuestions`: the renderer
   * tracks these by request id while the approval card is matched to
   * transcript tool_use blocks at render time.
   */
  pendingApprovals?: PersistedPendingApproval[];
}

export interface PersistedPendingQuestion {
  /** Async questions accept ordinary user input without pausing the turn. */
  delivery?: 'async';
  dismissedAt?: number;
  requestId: string;
  chatId: string;
  questions: McpQuestion[];
  answers?: McpQuestionAnswer[];
  answeredAt?: number;
  toolUseId?: string;
  /**
   * The owner a Pipeline Editor turn asked for (`personal` or `org:<id>`):
   * it settles only while that owner is selected. Absent for other chats.
   */
  questionOwner?: string;
  /**
   * Host-only (CAN-8335): another computer answered this blocking question
   * during the turn with this id (or, before the turn's id is known, this
   * input id). That turn is then another computer's.
   */
  remoteAnswerTurnId?: string;
}

/** Internal archive incarnation and cutoff; never a client-supplied start permit. */
export interface ArchivedTurnFence {
  version: 1;
  archiveEpoch: string;
  archivedAtMs: number;
  closedTurnId?: string;
  providerSessionId?: string;
}

/**
 * On-disk archive entry for a single closed-but-archived chat tab. Written and
 * read by the backend archive storage lib. The **full** entry (which embeds the
 * tab's `messages`) is never sent whole over IPC — the list path uses the
 * lightweight {@link ArchivedChatSummary} instead.
 *
 * `tab.sdkSessionId` (Claude resume id / Codex thread id) is preserved verbatim
 * so an archived chat can be brought back and resume the same provider session.
 */
export interface ArchivedChatEntry {
  /** Full tab snapshot incl. messages + `sdkSessionId`. */
  tab: PersistedChatTab;
  /** ISO timestamp of when the tab was archived. */
  archivedAt: string;
  /** Absent on legacy archives, which cannot authorize automatic restoration. */
  turnFence?: ArchivedTurnFence;
  /** Turn count computed via `groupIntoTurns` at archive time. */
  turnCount: number;
  /**
   * Whether the chat was unread when archived (or has not been viewed since).
   * Cleared when the transcript viewer is opened for this chat or via
   * "Mark all as read". Absent is treated as read.
   */
  unread?: boolean;
}

/**
 * On-disk archive file for a single worktree. `archived` is kept newest-first
 * by the backend storage lib.
 */
export interface ArchivedChatsFile {
  version: 1;
  /** Exact committed journal revision represented by this compatibility file. */
  revision?: number;
  archived: ArchivedChatEntry[];
}

/**
 * Lightweight list row sent over IPC for the archive popover/modal. Carries no
 * `messages` — the renderer fetches the full tab on demand via
 * `chatReadArchive` (Summarize) or `chatRestoreArchive` (Restore).
 */
export interface ArchivedChatSummary {
  chatId: string;
  title: string;
  customTitle?: string;
  description?: string;
  providerType?: AgentProviderType;
  model?: ChatModel;
  turnCount: number;
  archivedAt: string;
  createdAt: string;
  /**
   * Whether the chat's last activity (the later of `createdAt` and its newest
   * message timestamp) falls within the restore window (7 days).
   */
  restorable: boolean;
  /** Whether the archived chat is unread (drives the unread color). */
  unread: boolean;
  /**
   * Container-viewer listings only: `true` when the chat was already archived
   * inside the container before the container itself was archived (drives the
   * per-row Archived badge). Absent for legacy archived-chat listings, where
   * every entry is archived by definition.
   */
  archived?: boolean;
}

// ---------------------------------------------------------------------------
// Revisioned chat-state transport
// ---------------------------------------------------------------------------

/** Display-safe persisted failure information. Native errors never cross IPC. */
export interface PersistedChatError {
  code:
    | 'provider_error'
    | 'transport_error'
    | 'empty_completion'
    | 'cancelled'
    | 'interrupted'
    | 'unknown';
  message: string;
  retryable: boolean;
  occurredAt: string;
}

export type ChatRuntimeStatus =
  | 'idle'
  | 'queued'
  | 'starting'
  | 'streaming'
  | 'awaiting_input'
  | 'completing'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

/** Main-owned recovery metadata for a provider success with no turn output. */
export interface EmptyCompletionRecovery {
  turnUserMessageId: string;
  detectedAt: number;
  /** Empty completions are never retried without an explicit user action. */
  automaticRetryAllowed: false;
}

/** Main-owned durable payload for a host queue row across process restarts. */
export interface PersistedHostQueuedMessage {
  id: string;
  request: ChatSendMessageRequest;
  origin: ChatQueueOrigin;
  enqueuedAtMs: number;
  /** Attempt-scoped dispatch gate retained across application restarts. */
  authenticationAttemptId?: string;
  /**
   * The queue is dispatching this row. It has left `queuedMessageIds` and
   * stays here only until its prompt commit removes it, so a restart in
   * between recovers it at the head of the queue.
   */
  dispatching?: true;
  /** Accepted but not yet queued or dispatched. Recovered at the end of the queue after a restart; removed when the message is queued, its row commits or the send is rejected. */
  admitting?: true;
  /**
   * On an admitting row from a remote controller: the admitting command. Its
   * pairing check is not durable, so a row recovered after a restart is
   * rejected under this command rather than sent unchecked (CAN-7877).
   */
  remoteCommandId?: string;
  /** Trusted host-owned billing constraint; never accepted from a send DTO. */
  requiredAccountProxyConnectionId?: string;
  /** Queued entry revision (CAN-4112): absent means 1; each committed edit adds 1. */
  revision?: number;
}

export interface ChatRuntimeState {
  steeringCapabilities?: ChatSteeringCapabilities;
  status: ChatRuntimeStatus;
  turn?: PersistedChatTurnState;
  activeTurn?: {
    userMessageId: string;
    startedAt: number;
    sessionId?: string;
  };
  queuedMessageIds: string[];
  /** Full queue payloads; optional for compatibility with pre-durability state. */
  queuedMessages?: PersistedHostQueuedMessage[];
  error?: PersistedChatError;
  emptyCompletionRecovery?: EmptyCompletionRecovery;
  deferredToolsReload?: DeferredToolsReloadState;
  lastActivityAt?: number;
  /**
   * The chat's automatic transient-error retry while one is live, as the
   * retry scheduler last reported it (CAN-7735); absent when none runs.
   */
  transientRetry?: ChatTransientRetryRuntime;
}

/** A live retry's state as the chat runtime keeps it (CAN-7735). */
export interface ChatTransientRetryRuntime {
  provider: AgentProviderType;
  active: boolean;
  attempt: number;
  maxAttempts: number;
  nextRetryAt: number | null;
  exhausted: boolean;
}

/**
 * Main-owned metadata delta for a persisted tab. Provider events may update
 * fields such as usage, session identity, descriptions, or turn diffs that
 * renderer commands cannot write. `null` removes an optional field; identity,
 * transcript, and storage-shape fields are deliberately excluded.
 */
export type ChatTabMetadataPatch = {
  [K in Exclude<
    keyof PersistedChatTab,
    // `role` changes only through the trusted Primary methods (BOTS-04).
    'id' | 'messages' | 'createdAt' | 'kind' | 'filePath' | 'role'
  >]?: PersistedChatTab[K] | null;
} & { filePath?: string };

export type ChatCoreMutation =
  | {
      type: 'tab.created';
      tab: PersistedChatTab;
      transcriptSourceChatId?: string;
      replaceTranscript?: true;
    }
  | {
      type: 'tab.metadata_patched';
      tabId: string;
      patch: ChatTabMetadataPatch;
    }
  | { type: 'tab.removed'; tabId: string }
  | { type: 'tab.order_changed'; tabIds: string[] }
  | {
      type: 'tab.active_changed';
      activeTabId: string;
      lastActiveEditableChatId?: string;
      lastActiveChatProvider?: AgentProviderType;
    }
  | {
      type: 'message.upserted';
      chatId: string;
      message: PersistedChatMessage;
      /** Position a new row after an existing row and its direct child rows. */
      afterMessageId?: string;
    }
  | { type: 'message.removed'; chatId: string; messageId: string }
  | {
      type: 'messages.replaced';
      chatId: string;
      messages: PersistedChatMessage[];
      removedMessageIds: string[];
    }
  | {
      type: 'pending_question.upserted';
      question: PersistedPendingQuestion;
    }
  | { type: 'pending_question.removed'; requestId: string; chatId: string }
  | {
      type: 'runtime.patched';
      chatId: string;
      runtime: ChatRuntimeState;
    }
  | {
      type: 'archive.upserted';
      entry: ArchivedChatEntry;
      transcriptSourceChatId?: string;
      replaceTranscript?: true;
    }
  | { type: 'archive.removed'; archiveEntryId: string; chatId: string }
  | {
      type: 'archive.read_state_changed';
      archiveEntryId: string;
      chatId: string;
      unread: boolean;
    };

export type ChatCommandOutcome =
  | 'applied'
  | 'already_applied'
  | 'conflict'
  | 'not_found'
  | 'rejected';

export interface PersistedCommandReceipt {
  commandId: string;
  revision: number;
  outcome: ChatCommandOutcome;
  entityId?: string;
  messageId?: string;
  reason?: string;
  /** The `archivedAt` of the archive entries an archiving command wrote. */
  archivedAt?: string;
  /** Host-only revocation intent for the workflow chats removed by this close. */
  workflowClosedChatIds?: string[];
  portalSend?: RemoteControlChatSendIdentity;
  /**
   * Host-only acceptance facts for a trusted agent send, so a replayed or
   * already-applied command returns the same receipt. Never portable.
   */
  agentSendAcceptance?: AgentSendAcceptanceFacts;
  /**
   * Host-only: the agent that steered a queued input. The input keeps its
   * own sender provenance; this records only who steered it.
   */
  agentSteeringActor?: ChatAgentSentInfo['sender'];
  /** Host-only: an agent-authored workflow claimed this steer before handoff. */
  workflowSteerPending?: true;
  /** Host-only claim identity after the durable handoff marker. */
  workflowSteerAttempt?: {
    attemptId: string;
    epoch: number;
    queuedMessageId: string;
  };
  /** Host-only queue position, present only while we know the input is unsent. */
  workflowSteerRestore?: {
    attemptId: string;
    epoch: number;
    queuedMessageId: string;
    queueRevision: number;
    precedingQueueIds?: string[];
  };
  /** Host-only: the archived author refusal to return on workflow replay. */
  workflowSteerRefusal?: 'agent_origin_unavailable';
  /**
   * Host-only: the provider refused this workflow's steer and its restore is
   * held, so the message can go out only as an ordinary turn (CAN-8517).
   */
  workflowSteerRefused?: true;
  /**
   * Host-only: set on a rejection whose rollback committed nothing (a
   * transient failure before handoff). It is not final: replaying the
   * command runs it again, as attempt `retryAttempt`, with its own mutation
   * ids. A final rejection never carries it.
   */
  retryAttempt?: number;
  /**
   * Host-only sha256 fingerprint of a one-window `chat.create_tab` request's
   * controller-supplied fields (excluding host-generated defaults such as
   * `activatedAt`), so a reused command ID with different parameters still
   * conflicts across process restarts (CAN-7907).
   */
  createRequestFingerprint?: string;
  /**
   * Host-only sha256 binding of the core-daemon queue request that wrote this
   * receipt: its operation name and canonical params (CAN-9199 S29a). The
   * daemon replays a receipt only under the same binding, so a reused command
   * ID under another operation or other params conflicts instead of
   * acknowledging work it never did.
   */
  queueRequestFingerprint?: string;
  /**
   * Host-only sha256 binding of the core-daemon chat lifecycle request
   * (create, update, fork, archive, delete) that wrote this receipt: its
   * operation name and canonical params (CAN-9199 S29a). The daemon replays
   * it only under the same binding, across restarts.
   */
  lifecycleRequestFingerprint?: string;
  /**
   * Host-only sha256 binding of the core-daemon `core.chat.message.send`
   * request that wrote this receipt: its operation name and canonical params
   * (CAN-9199 S31a). The daemon replays it only under the same binding, so a
   * reused command ID with other text or origin conflicts across restarts.
   */
  sendRequestFingerprint?: string;
}

export interface RemoteControlChatSendIdentity {
  chatId: string;
  userMessageId: string;
  fingerprint: string;
}

export interface ChatJournalRecord {
  v: 1;
  revision: number;
  mutationId: string;
  occurredAt: string;
  source:
    | 'renderer-command'
    | 'provider'
    | 'terminal'
    | 'automation'
    | 'portal'
    | 'hook'
    | 'import'
    | 'migration';
  mutations: ChatCoreMutation[];
  commandResult?: PersistedCommandReceipt;
}

/** Main-only; the per-turn settings a trusted send commits with its message (D2). */
export interface ChatSendTurnOverride {
  version: 1;
  model?: ChatModel;
  providerType?: AgentProviderType;
  executionHarness?: ModelHarness;
  /** The runtime changed: clear session-resume fields, as the automation does today. */
  resetRuntime?: true;
  modelConfig?: AgentModelConfig;
  planMode?: boolean;
  approvalMode?: ApprovalMode;
  pluginSelections?: ChatTabPluginSelections;
}

/**
 * Main-only: the facts an automation's own send kept on its native path
 * (banner, usage source, tab lineage, package overlay, activation). Two
 * fields bear authority: `sharedConnectionWrites` (CAN-6252) and
 * `artifactRepublishAutomationId` (CAN-8019); the rest grants none. Accepted
 * only with an automation-only pipeline sender; renderer IPC, Remote Control
 * and public tool schemas refuse the whole block.
 * `inputMode` is not here: it is already on the command.
 */
export interface ChatSendAutomationDispatch {
  version: 1;
  /** Raw automation name for the banner; the title line uses the sender's normalized name. */
  automationName: string;
  /** The automation's bound context; written to the tab like `ChatServiceOptions.executionContext`. */
  executionContext?: string;
  /** `background` keeps the scope's active tab (a scheduled run). */
  presentation: 'foreground' | 'background';
  packageOverlay?: PipelinePackageCapabilityOverlay;
  /**
   * The automation's allowed writes on its project's shared connections
   * (CAN-6252), tool names by connection id; absent allows none.
   */
  sharedConnectionWrites?: Record<string, string[]>;
  /**
   * CAN-8019: the automation whose standing republish grant this turn holds,
   * set by the automation's own send (or its converted send step) only while
   * it has an artifact binding. Host state, never a tool argument; the turn
   * holds it until it ends, and no later turn, child or subagent does.
   */
  artifactRepublishAutomationId?: string;
  /**
   * What started the send and what an attached client should do with the
   * chat once it is accepted (CAN-4174), set by the send and creation
   * orchestrations from what the send's path does today. Committed as the
   * batch's `chat.initiated` change; never stored with the chat.
   */
  initiated?: ChatSendInitiation;
}

/** The `chat.initiated` facts a send's automation dispatch carries (CAN-4174). */
export interface ChatSendInitiation {
  origin: OperationOrigin;
  presentation: 'focus' | 'open' | 'none';
}

export type ChatStateChange =
  | {
      type: 'delegation.card_state_updated';
      chatId: string;
      delegationId: string;
      runGeneration: number;
      cardRevision: number;
      streamRevision: number;
      cardState: CardStateV2;
    }
  | {
      type: 'transcript.updated';
      chatId: string;
      transcript: TranscriptDescriptor;
      reset: boolean;
    }
  | { type: 'tab.upserted'; tab: PersistedChatTab }
  | { type: 'tab.removed'; tabId: string }
  | {
      type: 'tab.metadata_patched';
      tabId: string;
      patch: ChatTabMetadataPatch;
    }
  | { type: 'tab.order_changed'; tabIds: string[] }
  | {
      type: 'tab.active_changed';
      activeTabId: string;
      lastActiveEditableChatId?: string;
      lastActiveChatProvider?: AgentProviderType;
    }
  | {
      type: 'message.upserted';
      chatId: string;
      message: PersistedChatMessage;
      afterMessageId?: string;
    }
  | { type: 'message.removed'; chatId: string; messageId: string }
  | {
      type: 'messages.replaced';
      chatId: string;
      messages: PersistedChatMessage[];
      removedMessageIds: string[];
    }
  | {
      type: 'pending_question.upserted';
      question: PersistedPendingQuestion;
    }
  | { type: 'pending_question.removed'; requestId: string; chatId: string }
  | {
      type: 'runtime.patched';
      chatId: string;
      runtime: ChatRuntimeState;
    }
  | { type: 'archive.upserted'; archive: ArchivedChatSummary }
  | { type: 'archive.removed'; archiveEntryId: string; chatId: string }
  | {
      type: 'archive.read_state_changed';
      archiveEntryId: string;
      chatId: string;
      unread: boolean;
    }
  /**
   * Delivery-only, never stored: main left this chat's message bodies out of
   * one window's `chat:state-changed` push because the window neither shows
   * nor recently showed the chat. The window's cached transcript is stale
   * until it reads the newest page.
   */
  | { type: 'messages.omitted'; chatId: string }
  /**
   * Published with the commit that accepted an initiated send, never stored
   * (CAN-4174): `core.chat.events` revision 4's `chat.initiated`. It changes
   * no chat state.
   */
  | {
      type: 'chat.initiated';
      chatId: string;
      userMessageId: string;
      origin: OperationOrigin;
      presentation: 'focus' | 'open' | 'none';
      acceptedAt: string;
    };

export interface ChatGetStateRequest {
  projectId: string;
  worktreeId: string;
}

export interface ChatTranscriptPageRequest
  extends ChatGetStateRequest, TranscriptViewRequest {
  archivedContainerId?: string;
  standaloneHistory?: boolean;
  chatId: string;
  /** Absent or `primary`: the chat's transcript; `delegation`: a child stream. */
  target?: TranscriptTarget;
  /** A child stream page's continuation cursor, as the backend returned it. */
  cursor?: string;
  before?: number;
  transcriptRevision?: number;
}

/** Compact occurrence counts; transcript bodies stay in main until navigation. */
export interface ChatTranscriptSearchRequest extends ChatGetStateRequest {
  chatId: string;
  target?: TranscriptTarget;
  query: string;
  requestId: string;
}

export interface ChatTranscriptSearchMatch {
  /** Tool results are rendered inside their originating call message. */
  renderMessageId?: string;
  messageId: string;
  turnId: string;
  count: number;
}

export interface ChatTranscriptSearchResult {
  matches: ChatTranscriptSearchMatch[];
  totalCount: number;
}

export interface ChatToolOutputRequest extends ChatGetStateRequest {
  archivedContainerId?: string;
  standaloneHistory?: boolean;
  chatId: string;
  target?: TranscriptTarget;
  messageId: string;
  toolUseId: string;
  requestId: string;
  reference: PersistedToolOutputReference;
  offset: number;
  limit: number;
}

/** A byte range of one stored body field, selected by row and block. */
export interface ChatTranscriptContentRequest extends ChatGetStateRequest {
  archivedContainerId?: string;
  standaloneHistory?: boolean;
  chatId: string;
  target?: TranscriptTarget;
  messageId: string;
  blockOrdinal: number;
  field: TranscriptContentField;
  fieldSource?: 'stored' | 'logical';
  requestId: string;
  offset: number;
  limit: number;
}

/** One ordinal page of a row's logical block list. */
export interface ChatTranscriptBlocksRequest extends ChatGetStateRequest {
  archivedContainerId?: string;
  standaloneHistory?: boolean;
  chatId: string;
  target?: TranscriptTarget;
  messageId: string;
  firstBlockOrdinal?: number;
  /** A later page's continuation cursor, as the backend returned it. */
  cursor?: string;
  limit: number;
}

export interface ChatTranscriptBlocksPage {
  messageId: string;
  firstBlockOrdinal: number;
  blocks: PersistedChatBlock[];
  blockCount: number;
  nextBlockOrdinal?: number;
  cursor?: string;
  transcriptRevision: number;
  /** Present only when the delegation run is known to have truncated output. */
  runTruncated?: true;
}

export interface ChatToolOutputResponse {
  text: string;
  nextOffset?: number;
  byteLength: number;
}

/** In-process port result: raw bytes `[offset, offset + length)`. */
export interface ChatVisualReadResponse {
  bytes: Uint8Array;
  offset: number;
  length: number;
  byteLength: number;
  /** Digest of the whole document. */
  sha256: string;
}

export interface ChatStateLoadError {
  name: 'ChatStateLoadError';
  code: 'recovery_error' | 'unavailable' | 'invalid_request';
  message: string;
  retryable: boolean;
}

/** A deletable workspace container retained outside the live sidebar. */
export type ArchivedContainerKind = 'worktree' | 'work-entry';

/** Tabs of the read-only archived-container viewer (worktree containers). */
export type ArchivedContainerViewerTab =
  | 'changes'
  | 'chats'
  | 'pipelines'
  | 'attachments'
  | 'plans';

export interface StaleSessionInfo {
  droppedMessageText: string;
  droppedFileReferences?: FileReference[];
  droppedInputMode?: 'typed' | 'voice';
}

export interface ApprovalRequestEvent {
  secretInput?: SecretInputApprovalPrompt;
  /** Omitted by older chat hosts. Non-chat requests have their own UI owner. */
  surface?: 'chat' | 'non-chat';
  requestId: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  /** Approval-only runtimes may be evaluated before general chat registration. */
  provider: AgentProviderType | 'cursor';
  /** Provider-supplied or derived title for the approval card. */
  title: string;
  description?: string;
  details: ApprovalRequestDetails;
  /** Pre-computed rule candidate for the prompt's "always" buttons. */
  suggestedTarget?: ApprovalRuleTarget;
  /** CAN-9953: the card offers Always allow Bot changes; kept in main. */
  offersBotAlwaysAllow?: true;
  toolUseId?: string;
  /**
   * Set when the tool call that triggered this approval originated from a
   * subagent rather than the chat's root agent turn. Carries the
   * provider-specific subagent identifier (Claude's SDK `agentID`, or the
   * Codex subagent's non-root `threadId`) so the renderer can attribute the
   * request. Absent when the request came from the root turn, or when the
   * provider path cannot distinguish (see `docs/tool-approvals.md`).
   */
  subagentId?: string;
  /** Internal identity for the durable turn-timer pause held by this prompt. */
  timerPauseOwnerId?: string;
  /**
   * The approval policy revision this card was shown under (CAN-4129).
   * Main always sets it; send it back with an allow. Optional only so
   * cards persisted by older builds still parse.
   */
  policyRevision?: number;
}

/**
 * Persisted pending tool-approval prompt for a chat tab. Stored at the
 * `ChatTabsFile` level (see `pendingApprovals`), mirroring
 * `PersistedPendingQuestion`.
 */
export interface PersistedPendingApproval {
  requestId: string;
  chatId: string;
  event: ApprovalRequestEvent;
}

// ---------------------------------------------------------------------------
// MCP interaction types
// ---------------------------------------------------------------------------

export interface McpQuestion extends RemoteControlQuestionControl {
  id?: string;
  header?: string;
  question: string;
  options: string[];
  multiSelect?: boolean;
  optionDescriptions?: string[];
  allowOther?: boolean;
  secret?: boolean;
  keepTextOnPick?: boolean;
  /**
   * Set only on the one question a RequestSecrets call shows: the request's
   * metadata, never a value. Its answer is settled only through
   * `secretRequest.submit` / `secretRequest.decline`, never as an ordinary
   * question answer.
   */
  secretRequest?: McpSecretRequest;
}

/** One requested secret as the form shows it: metadata only. */
export interface McpSecretRequestItem {
  name: string;
  label?: string;
  description?: string;
  kind?: 'password' | 'token' | 'multiline';
  required?: boolean;
  hint?: { prefix?: string; minLength?: number };
  /** The chat already holds a value for this name. */
  held?: boolean;
}

/** What a RequestSecrets form shows. Never holds a value. */
export interface McpSecretRequest {
  reason: string;
  /** The agent's display name, such as Claude or Codex. */
  agentName: string;
  /** Footer copy: `full` in Full access, `cloud` in a cloud chat, `ask` otherwise. */
  accessMode: 'ask' | 'full' | 'cloud';
  /** `session` when secure storage is unavailable: values stay in memory. */
  storage: 'encrypted' | 'session';
  secrets: readonly McpSecretRequestItem[];
}

export interface McpQuestionAnswer {
  questionId?: string;
  question: string;
  selectedOptions: string[];
  freeformText?: string;
  /**
   * Who settled the question, stamped by Electron main when it hands the
   * answer to the waiting tool; client input never sets it. `person` only
   * for the window's question card, the window's renderer relay or a Portal
   * session of the signed-in user; every other answer is `agent`.
   */
  answeredBy?: 'person' | 'agent';
}

export interface PendingSystemInstruction {
  id: string;
  text: string;
}

/**
 * A tracked plan sent with a chat message as its active plan, plus the older
 * revision the user was viewing when that differs from the latest.
 */
export interface ChatActivePlanContext {
  planId: string;
  viewedRevisionNumber?: number;
}

/**
 * UI-facing graph state. `'partial'` applies only at the aggregate summary
 * scope ({@link CodeGraphUiSummary.state}); per-repository entries
 * ({@link CodeGraphRepositoryUiSummary.state}) use one of
 * `'missing' | 'ready' | 'stale' | 'error'`.
 */
export type CodeGraphUiState =
  | 'missing'
  | 'ready'
  | 'partial'
  | 'stale'
  | 'error';

// ---------------------------------------------------------------------------
// Ollama state and model registry types
// ---------------------------------------------------------------------------

export type OllamaServerStatus =
  | 'stopped'
  | 'starting'
  | 'running-managed'
  | 'running-external'
  | 'error';

/**
 * How the currently-known Ollama executable path/installation was resolved.
 * Surfaced in {@link OllamaInstallationStatus.source}.
 */
export type OllamaInstallationSource =
  | 'persisted'
  | 'environment'
  | 'auto-detected'
  | 'browse'
  | 'installed'
  | 'not-found';

/**
 * Lifecycle phase of an Ollama install, carried by
 * {@link OllamaInstallProgress.phase} on the `ollama:install-progress`
 * (main → renderer) broadcast channel.
 */
export type OllamaInstallProgressPhase =
  | 'starting'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'detecting'
  | 'success'
  | 'failure';

// ---------------------------------------------------------------------------
// App Advisor — shared identity, navigation, and IPC contract types
// ---------------------------------------------------------------------------

/**
 * Canonical declaration of the renderer's top-level navigation pages. Lives
 * in shared types so the App Advisor action union (which targets these
 * pages) does not duplicate the literal list. The renderer's
 * `navigationStore` re-exports this alias so renderer code keeps importing
 * from `@/stores/navigationStore`.
 *
 * Runtime behavior is unchanged — this is a string-literal type that the
 * navigation store consumes; it has no value at runtime.
 */
export type NavigationPage =
  | 'mcp-account-connections'
  | 'main'
  | 'home'
  | 'chat'
  /**
   * Legacy id of the retired cloud chat page (CAN-4185), kept so older
   * controllers and desktops still parse it. `navigate` opens the cowork
   * page, where cloud tasks open since CAN-6175 R2b.
   */
  | 'cloud-chat'
  | 'pipelines'
  | 'plugins'
  | 'audit'
  /**
   * Workflows → Runs, the Workflows landing page (CAN-3981). Schedule and
   * Library are its other two tabs.
   */
  | 'workflows'
  | 'workflows-schedule'
  | 'workflows-library'
  /**
   * Legacy Workflows ids from before CAN-3981, kept so stored links, App
   * Advisor and shortcuts still resolve. `navigate` never activates them:
   * `pipelines` and `automations` open Library filtered to their triggers and
   * `watchers` opens Runs filtered to watchers.
   */
  | 'automations'
  | 'watchers'
  | 'statistics'
  | 'usage'
  | 'environments'
  | 'workers'
  /**
   * Shared artifacts the person created or can open (CAN-8018); reachable
   * only with a cloud account.
   */
  | 'shared-artifacts'
  /**
   * The Bots list (BOTS-08); reachable only while the `bots` Labs
   * experiment is on.
   */
  | 'bots'
  /** The global Ledger Feed; reachable only while the Ledger is on. */
  | 'feed'
  /**
   * A hosted page to read in the main window rather than in Settings
   * (`isReadingSettingsRoute`: an organization's Timeline, Statistics or
   * Digests, or your own Digests). Opened only with its route, through the
   * settings route actions; a bare navigation lands on the fallback page.
   */
  | 'hosted-page'
  /**
   * Dev-only Header States reference page, gated by
   * `header-states-page-flag.ts` (localStorage opt-in in dev, always on in
   * E2E, never in packaged builds).
   */
  | 'header-states'
  // Dev/E2E-only WorktreeRow state reference page. The page mounts in every
  // build (so navigation can never dead-end), but its sidebar entry is gated
  // to dev and E2E builds.
  | 'worktree-states'
  // Dev/E2E-only Activity card state-machine reference page.
  | 'activity-states'
  // Dev/E2E-only chat message-bubble state reference page. Same gating model
  // as 'worktree-states'.
  | 'message-bubble-states'
  // Dev/E2E-only review page for a batch of landed UI fixes, gated by
  // `change-review-page-flag.ts` (localStorage opt-in in dev, always on in
  // E2E, never in packaged builds).
  | 'change-review'
  // Dev/E2E-only reference page for every inline notice, gated by
  // `notice-states-page-flag.ts` (dev and E2E builds, never packaged).
  | 'notice-states';

export type WorkspaceSettingsTab =
  | 'general'
  | 'details'
  | 'repositories'
  | 'scripts'
  | 'hooks'
  | 'plan-detection'
  | 'claude-md'
  | 'instructions'
  | 'plugins'
  | 'environment'
  | 'code-graph'
  | 'danger';

/**
 * Canonical declaration of the legacy "Your plugins" management sections
 * (API-2153). The management view was deleted (CAN-4267); these values remain
 * the compatibility input for `plugins.open_management`, the
 * `canopy:plugins-open-management` event and pipeline `managementReturn`, and
 * each one routes to a Customize destination. Lives in shared types so the
 * App Advisor action union and the UI-state snapshot share one literal list.
 */
export const PLUGINS_MANAGEMENT_SECTIONS = [
  'installed',
  'skills',
  'mcp',
  'collections',
  'marketplaces',
] as const;

export type PluginsManagementSectionId =
  (typeof PLUGINS_MANAGEMENT_SECTIONS)[number];

/** Entry points that open the Cursor rules review (CAN-2053). */
export const APP_ADVISOR_REPO_RULES_MODAL_SOURCES = [
  'settings',
  'checklist',
  'project-settings',
  'import-results',
  'app-advisor',
  'add-project',
  'first-run-import',
] as const;

export type AppAdvisorRepoRulesModalSource =
  (typeof APP_ADVISOR_REPO_RULES_MODAL_SOURCES)[number];

/** Settings › Memory's Sync section as App Advisor sees it (CAN-5188). */
export interface AppAdvisorMemorySyncSettingsState {
  available: boolean;
  signedIn: boolean;
  enabled: boolean;
  userScope: MemorySyncMode | null;
  cloudConsolidation: 'allowed' | 'disallowed' | null;
  scopeState: MemorySyncScopeState | null;
  needsReview: boolean;
  conflicts: number;
  waitingToSend: number;
  keptOnDevice: number;
  restoreBeforeMergeAvailable: boolean;
  saving: boolean;
  /** A control's failure showing, as a code. */
  failure: string | null;
  review: {
    phase: 'loading' | 'ready' | 'applying' | 'failed';
    kind: 'upload' | 'merge' | 'keep' | null;
    reloadedAfterChange: boolean;
    failure: string | null;
    documentsAfter: number;
    notesSent: number;
    notesKeptOnDevice: number;
    memoriesSkipped: number;
  } | null;
  confirming: 'delete' | 'restore' | null;
}

/**
 * Sanitized snapshot of the renderer UI state exposed to the App Advisor.
 *
 * The shape enforces what the assistant is allowed to see at the *type*
 * level:
 *  - It never carries Canopy Portal pairing codes — only
 *    `pairingCodeVisible` and `pairingCodeExpiresAt`.
 *  - It never carries pipeline secrets, chat transcripts, or per-file
 *    contents.
 *
 * Adding fields here is a transport-contract change and must be reviewed
 * for sensitive-data leakage.
 */
export interface AppAdvisorUiStateSnapshot {
  /** Script-action awareness contains counts/status only, never command contents. */
  scriptActions?: {
    projectId: string;
    worktreeId: string;
    pendingCount: number;
    approvedCount: number;
    dismissedCount: number;
    scanStatus: string;
  };
  scriptActionsReview?: { projectId: string; worktreeId: string };
  activePage: NavigationPage;
  /** The cloud chat open on the cloud chat page (CAN-5974): ids and title, never content. */
  cloudChat?: {
    open: { chatId: string; projectId: string; title: string };
  };
  /**
   * Current renderer-owned page availability; excludes Settings aliases.
   * Optional for older producers and backend-first rollout. Missing means
   * gated page availability is unknown, never that those pages are enabled.
   */
  availablePages?: readonly NavigationPage[];
  archivedContainers: {
    count: number;
    viewerOpen: boolean;
    /** Whether the workspace-scoped "Archived and deleted" overview page is open. */
    overviewOpen?: boolean;
    /** Workspace shown by the overview or viewer, when one is open. */
    workspaceId?: string;
    /** Whether the user-controlled Empty trash confirmation is visible. */
    emptyTrashConfirmationOpen?: boolean;
    viewerKind?: ArchivedContainerKind;
    viewerTab?: ArchivedContainerViewerTab;
    /**
     * Whether the open container is an "Archived" item (locked, exempt from
     * retention cleanup) rather than a "Deleted" one.
     */
    viewerLocked?: boolean;
    selectedChatId?: string;
    selectedPlanId?: string;
  };
  /**
   * Availability of the in-memory back/forward navigation history (the
   * titlebar arrows), so the advisor knows whether `navigation.go_back` /
   * `navigation.go_forward` can currently move anywhere.
   */
  /** Eligible fresh composers; ids are transient and scoped to this window. */
  chatHarnessPickers?: {
    pickerId: string;
    model: string;
    harness: string;
    availableHarnesses: string[];
  }[];
  navigationHistory?: {
    canGoBack: boolean;
    canGoForward: boolean;
  };
  /**
   * The Personal/organization context this window is looking at
   * (CAN-2952). Omitted while the renderer has not hydrated it. Names are
   * not reported; the id is enough for the advisor to switch.
   */
  workspaceContext?: {
    kind: 'personal' | 'organization';
    organizationId?: string;
    organizationCount: number;
  };
  /**
   * Organization catalog rows visible in the sidebar, and the setup running on
   * one of them if any (CAN-2956). Metadata only: project ids and names the
   * member is already shown, their placeholder state, and a percentage — never
   * repository contents, paths, or credentials. Absent outside an organization
   * context.
   */
  orgProjects?: {
    organizationId: string;
    rows: Array<{
      projectId: string;
      name: string;
      state:
        | 'ready-to-set-up'
        | 'choose-folder'
        | 'needs-github-access'
        | 'offline'
        | 'access-changed'
        | 'not-local';
      /**
       * The project already has a local workspace whose setup never finished.
       * Its actions are deliberately unavailable until CAN-3130.
       */
      unfinished?: boolean;
      setupState?: 'claiming' | 'materializing' | 'failed' | 'cancelled';
      setupPercent?: number;
    }>;
  };
  mcpAccountConnections?: {
    available: boolean;
    loading: boolean;
    setupOpen: boolean;
    /** The open Customize detail belongs to an account MCP row. */
    detailsOpen: boolean;
    /** That row's account connection id when it has one, otherwise its row id. */
    detailsRowId?: string;
    /** The "Move to your cloud account" confirmation is open. */
    promoteDialogOpen?: boolean;
    pendingCount: number;
    rows: Array<{ id: string; serverKey?: string; status?: string }>;
  };
  /**
   * The open MCP server editor. Ids and derived state only: never the name,
   * URL, headers, or tokens being edited.
   */
  mcpServerEditor?: {
    mode: 'create' | 'edit';
    /** Device server being edited; absent for a cloud server with no copy here. */
    serverId?: string;
    /** Editing a cloud server that has no copy on this device. */
    cloudOnly: boolean;
    /** The Scope control (This device / Cloud account) is shown. */
    scopeAvailable: boolean;
    scope: 'device' | 'cloud';
    /** Where the server lived when the editor opened. */
    initialScope: 'device' | 'cloud';
    /** The "Move {server} to this device" confirmation is open. */
    moveToDeviceDialogOpen: boolean;
    /** The "Move {server} to your cloud account" confirmation is open. */
    moveToCloudDialogOpen?: boolean;
    /**
     * Moving would leave the cloud's stored headers behind, so the move
     * confirmation waits for "Move without its stored headers".
     */
    moveDropsStoredHeaders?: boolean;
    /** The user ticked "Move without its stored headers". */
    moveWithoutStoredHeaders?: boolean;
    deleteConfirmOpen: boolean;
    saving: boolean;
    errorVisible: boolean;
  };
  settings?: {
    open: boolean;
    /**
     * Hosted account or organization settings page, when one is shown.
     * Carries no organization, user, digest, or invoice identifiers.
     */
    hostedSettings?: {
      scope: 'account' | 'organizations' | 'organization';
      page?: string;
      subtab?: string;
    };
    /**
     * Settings section key. Kept as `string` (rather than the closed
     * {@link SettingsSection} union) so older clients can transport this
     * snapshot without recompiling when a new section is added. Renderer
     * consumers narrow with a runtime check.
     */
    section?: string;
    targetUpdate?: {
      versionPickerOpen: boolean;
      downgradeConfirmationOpen: boolean;
      versionSearch?: string;
      versionCount?: number;
      hasMoreVersions?: boolean;
      loading?: boolean;
      pending?: boolean;
      errorVisible?: boolean;
      selectedVersionTag?: string;
      selectedVersionRelation?: TargetUpdateRelation;
    };
    /**
     * Compact managed Cursor runtime state reported only while the settings
     * tab is mounted. Deliberately excludes paths, credentials, and error text.
     */
    cursor?: {
      loaded: boolean;
      supported: boolean;
      enabled: boolean;
      installed: boolean;
      busy: boolean;
      phase?: string;
      /** Present once the panel has read the sign-in; never credentials. */
      signedIn?: boolean;
      /** The signed-in email, or empty when the CLI reports none. */
      account?: string;
      errorVisible: boolean;
    };
    /** Approval-check diagnostic state; never the hook path or error text. */
    cursorApprovalCheck?: {
      available: boolean;
      configured: boolean;
      running: boolean;
      awaitingApproval: boolean;
      outcome?: string;
      errorVisible: boolean;
    };
    /**
     * Compact Ollama setup state reported only while the settings tab is
     * mounted. Deliberately excludes the executable path and error text.
     */
    ollama?: {
      loaded: boolean;
      mode?: OllamaConnectionMode;
      status?: OllamaServerStatus;
      installationReady: boolean;
      automaticInstallSupported: boolean;
      installationSource?: OllamaInstallationSource;
      installationVersion?: string;
      installing: boolean;
      installPhase?: OllamaInstallProgressPhase;
      errorVisible: boolean;
    };
    /**
     * Code Graph settings page state reported only while the Code Graph
     * settings tab is mounted. Excludes project names and paths.
     */
    codeGraph?: {
      loaded: boolean;
      mode: CodeGraphPreferenceMode;
      selectedWorkspaceIds: string[];
      generationTimeoutMinutes: number;
      timeoutDraftMinutes?: number;
      saving: boolean;
      saveErrorVisible: boolean;
      timeoutErrorVisible: boolean;
    };
    /**
     * "Allow project agents to use App Advisor chats and create automations" state reported while the
     * App Advisor settings tab is mounted. App Advisor reads it here; it has
     * no action that changes the setting.
     */
    appAdvisorProjectAgentAccess?: {
      loaded: boolean;
      mode: AppAdvisorProjectAgentAccessMode;
      selectedOwners: ProjectOwnerContext[];
      saving: boolean;
      saveErrorVisible: boolean;
    };
    /**
     * Local memory panel state reported only while the Experiments settings
     * tab is mounted (CAN-1969). Deliberately excludes the memory folder
     * path and memory contents.
     */
    localMemory?: {
      loaded: boolean;
      enabled: boolean;
      /** Absent from snapshots produced before chat learning was introduced. */
      learnFromChats?: boolean;
      learningAvailable?: boolean;
    };
    /**
     * Settings › Memory's Sync section (CAN-5188), reported while it is
     * mounted: its switches, the user scope's state and counts, and the
     * first-enable review or confirmation open in it. Memory names and
     * contents and the computer's name are excluded. App Advisor has no
     * action that changes memory sync (agent actions: `ui-only`).
     */
    memorySync?: AppAdvisorMemorySyncSettingsState;
    /**
     * Managed delegation policy reported while the Labs settings tab is
     * mounted. Session identifiers and shutdown errors are deliberately
     * excluded.
     */
    managedDelegation?: {
      loaded: boolean;
      mode: ManagedDelegationMode;
      maxDepth: number;
      /** A worktree's lifetime limit for managed delegates; absent from older reporters. */
      lifetimeLimit?: number;
      revocationIncomplete: boolean;
    };
    /**
     * Onboarding profile role reported only while the General settings tab is
     * mounted (CAN-2336). Carries the bounded role id only — the free-text
     * `profileRoleDetail` is user-authored content and is deliberately
     * excluded, matching its exclusion from telemetry.
     */
    profileRole?: {
      loaded: boolean;
      role: string | null;
    };
    personalCatalog?: {
      loaded: boolean;
      enabled: boolean;
      signedIn: boolean;
      pending: boolean;
      notice: 'collision' | 'removed' | 'full' | 'failed' | null;
      error: boolean;
    };
    /**
     * OS focus shortcut section state (CAN-1963); present while the
     * Settings → Shortcuts section is mounted. `registered` is the OS's
     * answer, not the preference; `recording` is true while the recorder
     * is open.
     */
    globalFocusShortcut?: {
      loaded: boolean;
      enabled: boolean;
      shortcut: string | null;
      registered: boolean;
      recording: boolean;
    };
    /**
     * Launch at sign-in section state (CAN-3449); present while the
     * Settings → General section is mounted. Every field is the OS's
     * read-back, not a saved preference.
     */
    launchAtLogin?: {
      loaded: boolean;
      supported: boolean;
      unsupportedReason: 'platform' | 'development-build' | null;
      enabled: boolean;
      pendingApproval: boolean;
      busy: boolean;
      error: 'refused' | 'failed' | null;
    };
  };
  /** Metadata-only state for the workspace settings modal currently shown. */
  workspaceSettings?: {
    open: boolean;
    workspaceId?: string;
    workspaceType?: WorkspaceType;
    activeTab?: WorkspaceSettingsTab;
  };
  /**
   * The "What's new" release-highlights dialog (CAN-3860), reported by its
   * host while open. `source` says whether the launch presented it
   * automatically or the user opened it from Settings; `version` is the
   * release the highlights describe, never the copy itself.
   */
  releaseHighlights?: {
    dialog: {
      open: boolean;
      source: 'automatic' | 'manual';
      version: string;
    };
  };
  overlays: {
    commandPaletteOpen: boolean;
    fileSearchPaletteOpen: boolean;
    prPickerOpen: boolean;
    canopyPortalOpen: boolean;
    appAdvisorOpen: boolean;
    /** The App Advisor window's layout; absent before it reports one. */
    appAdvisorLayout?: AppAdvisorWindowLayout;
  };
  /**
   * Visibility of the shell-mounted mobile-app CTA. Store URLs and generated
   * QR data are deliberately excluded from the App Advisor snapshot.
   */
  mobileAppCtaBanner?: {
    open: boolean;
    popoverOpen: boolean;
  };
  home?: {
    executionHarness?: ModelHarness;
    variant?: 'page' | 'embedded';
    workspaceSelected: boolean;
    workspaceId?: string;
    workspaceName?: string;
    workspaceType?: WorkspaceType;
    mode?: 'chat' | 'pipeline';
    targetKind?:
      | 'new-worktree'
      | 'worktree'
      | 'branch'
      | 'pr'
      | 'linear-issue'
      | 'cowork';
    branchName?: string;
    worktreeId?: string;
    /** Present only when `targetKind === 'pr'`. */
    prNumber?: number;
    /** Present only when `targetKind === 'linear-issue'`. */
    issueIdentifier?: string;
    attachmentCount?: number;
    fileReferenceCount?: number;
    scheduledDraft: boolean;
    pluginSelectionsActive: boolean;
    discoveryLoading: boolean;
    fileIndexLoading: boolean;
    sendErrorVisible: boolean;
    inlineSlashMenuOpen: boolean;
    startupResumeOfferVisible: boolean;
    startupResumeOfferKind?: 'worktree' | 'cowork';
    /**
     * Whether the "Resume interrupted sessions" banner is showing, and how
     * many idle interrupted sessions (all providers and reasons) it covers.
     */
    interruptedSessionsBannerVisible: boolean;
    interruptedSessionCount?: number;
    /** Interrupted sessions eligible to resume now under the usage snapshot. */
    interruptedSessionReadyCount?: number;
    /** Interrupted sessions waiting for a provider usage reset. */
    interruptedSessionWaitingCount?: number;
    /**
     * Home Continue attention rows (CAN-4958) by kind, after deduplication,
     * and whether the Last viewed row is showing beneath them. Absent until
     * page Home reports it.
     */
    continueAttention?: {
      questionCount: number;
      toolApprovalCount: number;
      planReviewCount: number;
      unreadCount: number;
      lastViewedVisible: boolean;
    };
    plusMenuOpen: boolean;
    scheduleModalOpen: boolean;
    linearPickerOpen: boolean;
    scheduleDisabledByAttachments: boolean;
    scheduleDisabledByCursor?: boolean;
    /**
     * Visible first-run "Getting started" suggestion rows as
     * `entryId:stepKind` pairs. Absent when the module is not rendered.
     */
    onboardingSuggestions?: string[];
    /**
     * The MCP sign-in strip under the composer: the draft's MCP servers that
     * still need sign-in, and whether a setup or credential dialog it opened
     * is showing. Absent while the strip is hidden.
     */
    mcpSignIn?: {
      setupOpen: boolean;
      servers: Array<{
        name: string;
        status: 'not_signed_in' | 'needs_reconnecting';
        /** Sign-in is waiting on the browser. */
        pending: boolean;
      }>;
    };
  };
  /**
   * Ids of this window's file tabs with unsaved edits (CAN-5999). Ids only:
   * never paths or contents.
   */
  dirtyFileTabIds?: string[];
  /** The Cowork project this window's Chats section shows (CAN-5999). */
  activeCoworkProjectId?: string;
  selectedWorktree?: {
    projectId: string;
    worktreeId: string;
    repoId?: string;
    projectName?: string;
    workspaceDisplayName?: string;
    workspaceType?: WorkspaceType;
    workspaceTemporary?: boolean;
    workspaceRepoCount?: number;
    worktreeName?: string;
  };
  /**
   * Metadata-only state for the active file-explorer panel's local search.
   * Raw query text and file contents are never reported across the provider
   * boundary.
   */
  fileTreeSearch?: {
    projectId: string;
    worktreeId: string;
    open: boolean;
    filtering: boolean;
  };
  /**
   * Visible state of the portable chat-session import modal. Reported through
   * the `chat.importSessionModal` component slice; never includes the selected
   * bundle path or manifest/transcript contents.
   */
  importSessionModal?: {
    open: boolean;
    workspaceId?: string;
  };
  /**
   * Visible state of the bulk Claude/Codex project import modal (CAN-2439).
   * Reported through the `chat.importProjectsModal` component slice; carries
   * only the phase, never folder paths or candidate lists.
   */
  importProjectsModal?: {
    open: boolean;
    phase?: string;
  };
  /**
   * Visible state of the Cursor rules review (CAN-2053). Reported through the
   * `chat.repoRulesModal` component slice; carries only the entry point,
   * never rule paths, rule text, or the reviewed project.
   */
  repoRulesModal?: {
    open: boolean;
    source?: AppAdvisorRepoRulesModalSource;
  };
  /**
   * Metadata-only state for the open tracked-base/PR confirmation. Reported
   * through the `worktree.baseBranchChangeConfirmationModal` component slice;
   * no repository paths or pull-request content are included.
   */
  baseBranchChangeConfirmationModal?: {
    open: boolean;
    projectId?: string;
    worktreeId?: string;
    repoId?: string;
    baseBranch?: string;
    prNumber?: number;
  };
  /**
   * Sanitized state for the temporary-workspace split confirmation modal.
   * Counts and identifiers only; repository names and item titles are omitted.
   */
  splitWorkspaceModal?: {
    open: boolean;
    workspaceId?: string;
    worktreeId?: string;
    repoCount: number;
    splitCount: number;
    archiveCount: number;
    deleteCount: number;
    rootRowVisible: boolean;
    rootSelection?: 'archive' | 'delete';
    destinationsLoaded: boolean;
    errorVisible: boolean;
  };
  /**
   * Visible state of the secure portable-session export confirmation modal.
   * Reported through the `chat.exportSessionConfirmationModal` component
   * slice; export contents and destination details are intentionally omitted.
   */
  exportSessionConfirmationModal?: {
    open: boolean;
  };
  /**
   * Visible state of the foreground portable-session sharing modal. Reported
   * through the `chat.shareSessionStatusModal` component slice and bounded to
   * phase only; upload responses and error messages are excluded.
   */
  shareSessionStatusModal?: {
    open: boolean;
    phase?: 'sharing' | 'success' | 'error';
  };
  /**
   * Bounded state for the read-only "Memories used" dialog. Fact contents and
   * source turn identifiers are intentionally excluded.
   */
  memoryUsedDialog?: {
    open: boolean;
    factCount: number;
  };
  /**
   * The memory sync view open in a Memory panel (CAN-5188): conflicts or
   * sync history, in Settings › Memory or a project's panel (Settings first).
   * Never memory names or contents.
   */
  memorySyncView?: {
    surface: 'settings' | 'project-panel';
    view: 'conflicts' | 'history';
    conflicts: number;
  };
  /**
   * Privacy opt-in confirmation sheet (CAN-3383), reported through the
   * `privacyOptIn` component slice while a review is open. Feature and state
   * only; the organization id is the one the user's link or action named.
   */
  privacyOptIn?: {
    open: boolean;
    feature: DataSharingOptInFeature;
    organizationId: string;
    state:
      | 'loading'
      | 'needs-opt-in'
      | 'saving'
      | 'saved'
      | 'error'
      | 'shared'
      | 'managed'
      | 'unavailable';
    /** Further links waiting until this review closes. */
    queued: number;
  };
  /**
   * One-time notice that an organization requires some activity sharing for
   * its own projects beyond the member's choice, reported through the
   * `orgSharingNotice` component slice while it is open. Organization id and
   * scope keys only; dismissing it changes no sharing setting.
   */
  orgSharingNotice?: {
    open: boolean;
    organizationId: string;
    requiredScopes: TelemetryScopeKey[];
    /** Further organization notices waiting until this one closes. */
    queued: number;
  };
  /** Sanitized state for the visible Code Graph detail panel. */
  codeGraphPanel?: {
    snapshotState?: CodeGraphSnapshotState;
    buildState?: CodeGraphBuildState;
    readFailure?: CodeGraphReadFailure;
    scope: 'worktree' | 'workspace-shadow';
    workspaceId: string;
    worktreeId?: string;
    phase: 'loading' | 'loaded' | 'error';
    state?: CodeGraphUiState;
    enabled?: boolean;
    building: boolean;
    repositoryCount?: number;
    loadErrorVisible: boolean;
    buildErrorVisible: boolean;
  };
  adhocJoinModal?: {
    open: boolean;
    sourceWorkspaceId?: string;
    sourceWorktreeId?: string;
    pickerMode?: 'new-worktrees' | 'existing-worktrees';
    mode?: AdhocMultiRepoMode;
    workspaceOptionCount?: number;
    selectedWorkspaceCount?: number;
    existingWorkspaceGroupCount?: number;
    existingCandidateCount?: number;
    selectedExisting?: {
      workspaceId: string;
      worktreeId: string;
      workspaceName?: string;
      worktreeName?: string;
    };
    loading?: boolean;
    submitting?: boolean;
    errorVisible?: boolean;
    /** Shared setup replaced the picker, by request or an Update's routing. */
    sharedSetupVisible?: boolean;
  };
  /**
   * Sanitized state for the worktree removal confirmation. Reported by the
   * owning worktree row only while the confirmation is visible.
   */
  worktreeArchiveDialog?: {
    open: boolean;
    workspaceId: string;
    worktreeId: string;
    branchName?: string;
    archiveInProgress: boolean;
    blocked: boolean;
  };
  /**
   * The bulk worktree removal dialog (CAN-3975) while it is open, or its
   * batch while it removes worktrees in the background: `open: false` with
   * `phase: 'running'` means no dialog is open and `count` is the number of
   * worktrees still queued. Reported by the shared sidebar's desktop host.
   */
  worktreeBatchRemovalDialog?: {
    open: boolean;
    mode: 'archive' | 'delete';
    count: number;
    phase: 'confirm' | 'running' | 'results';
  };
  /**
   * The bulk chat removal dialog while it is open (confirming or showing
   * results), or its chats while they are removed in the background:
   * `open: false` with `phase: 'running'` means no dialog is open and `count`
   * is the number of chats still queued. The shared sidebar's desktop host (Chats section and cowork projects)
   * reports `workEntry.batchRemovalDialog`; the App Advisor nav, which
   * renders in the popout window, reports `appAdvisor.batchRemovalDialog`
   * there, and the main window receives only its open dialog through the
   * popout's `AppAdvisorWindowUiState.batchRemovalDialog`. Separate keys keep one
   * surface closing from clearing the other's open dialog; an open dialog is
   * reported over rows draining in the background, and otherwise the main
   * rail's state is the one reported.
   */
  workEntryBatchRemovalDialog?: {
    open: boolean;
    mode: 'archive' | 'delete';
    count: number;
    phase: 'confirm' | 'running' | 'results';
  };
  /**
   * Visible state of the selected worktree's pull-request activity panel.
   * Reported by the PR section via
   * `useCurrentUiStateReporter('worktree.pullRequest', ...)` and absent when
   * the panel is not mounted. Only Git-action cancellation state and
   * pre-derived Split PR gating/progress booleans are included — never diff
   * contents or PR bodies.
   */
  pullRequest?: {
    /** A Git/GitHub action is active and may be cancelled at a safe boundary. */
    gitActionInProgress: boolean;
    /** Cancellation has been requested and is waiting for a safe boundary. */
    gitActionCancellationRequested: boolean;
    /** The Split PR flow is currently offered for the open PR. */
    splitPrEligible: boolean;
    /** A Split PR plan or execution run is in flight for this worktree. */
    splitPrInProgress: boolean;
    /** A persisted Split PR result map exists for this worktree. */
    splitPrCompleted: boolean;
    /**
     * The worktree is currently split-locked (mirrors
     * `splitLockedWorktrees` for this worktree). While `true`, the central
     * chat/activity panel is replaced by the full-panel `SplitWorkflowView`
     * and every worktree-mutating App Advisor action is refused.
     */
    splitWorkflowActive: boolean;
    /** The structured Split PR failure modal is currently shown. */
    splitPrFailureModalOpen: boolean;
    /** The stale/crash-interrupted Split PR modal is currently shown. */
    splitPrInterruptedModalOpen: boolean;
    /**
     * Reasons the Split PR workflow cannot start even though the worktree is
     * eligible (uncommitted changes, unpushed commits, merge conflicts,
     * active pipelines, active chats). Empty when eligible with no blockers,
     * or when not eligible at all.
     */
    splitPrBlockers: SplitPrBlocker[];
  };
  activeChat?: {
    executionHarness?: ModelHarness;
    chatId?: string;
    /**
     * The chat's canonical address, as `projects.send_message` and
     * `projects.read_history` take it; `taskId` is its worktree or Work
     * Entry. Present when the chat is a tab of the selected worktree.
     */
    address?: { projectId: string; taskId: string; chatId: string };
    title?: string;
    status?: string;
    backgroundProcesses?: {
      total: number;
      running: number;
      detailModalOpen: boolean;
      selectedTaskId?: string;
    };
    /** Effective tool-approval mode for the active chat tab. */
    approvalMode?: ApprovalMode;
    providerType?: AgentProviderType;
    /** Sanitized state for the docked approval prompt; never request content. */
    toolApprovalDock?: {
      visible: boolean;
      pendingCount: number;
      selectedIndex: number;
      provider?: AgentProviderType;
      requestKind?: string;
      subagent: boolean;
    };
    model?: ChatModel;
    /**
     * Which chat-interface surface is currently driving this tab. Missing
     * values mean the legacy Canopy-native chat. Surfaced so App Advisor can
     * answer "is the user in Claude Code terminal mode?" without re-deriving
     * the discriminator from other state.
     */
    interfaceMode?: ChatInterfaceMode;
    /**
     * Which surface is actually rendered right now. Matches
     * {@link interfaceMode} for `'canopy'` / `'claude-code'`; in `'auto'`
     * mode it flips to `'terminal'` while a terminal turn executes and back
     * to `'canopy'` between turns.
     */
    interfaceSurface?: 'canopy' | 'terminal';
    /**
     * Latest known runtime turn-state of the managed Claude Code terminal
     * owned by this chat. Absent when the renderer has never launched a
     * managed terminal for this chat.
     */
    claudeTerminalTurnState?: ClaudeTerminalTurnState;
    /**
     * Reason the chat-interface mode toggle is currently disabled, when
     * applicable. `'none'` means both options are interactable; `'hidden'`
     * means the toggle is not rendered at all (non-Claude providers).
     */
    interfaceToggleDisabled?:
      | 'none'
      | 'hidden'
      | 'canopy-native-busy'
      | 'terminal-running';
    modelConfig?: AgentModelConfig;
    /** Number of editor selections currently staged on the active composer. */
    stagedSelectionCount?: number;
    /** A Claude usage-limit banner is showing in this chat. */
    usageLimitBannerVisible?: boolean;
    /**
     * An enabled future `worktree_session_prompt` resume automation exists for
     * this chat (so the banner's "Schedule Resume" button is disabled).
     */
    usageResumeScheduled?: boolean;
    /** Active transient-provider retry banner state for this chat. */
    transientRetry?: {
      provider: AgentProviderType;
      attempt: number;
      maxAttempts: number;
      nextRetryAt: number | null;
      exhausted: boolean;
    };
    /** Visible revisioned chat-state recovery controls; no error text. */
    stateRecovery?: {
      phase?: 'refreshing' | 'refresh_error';
      noticeKind?: 'conflict' | 'failure';
      retryAvailable: boolean;
      dismissAvailable: boolean;
    };
    /** Number of enabled future scheduled sends shown in this chat's history. */
    scheduledMessageCount?: number;
    /** The composer schedule modal is open. */
    scheduleModalOpen?: boolean;
    /** A scheduled message is open in inline edit mode over chat. */
    scheduledMessageInlineEditOpen?: boolean;
    /** Optional: the scheduled activity id currently open in inline edit mode. */
    scheduledMessageEditId?: string;
    /** The automation edit modal is open over chat for an activity. */
    automationEditModalOpen?: boolean;
    /** Optional: the activity id currently open in the automation edit modal. */
    automationEditId?: string;
    /** Worktree archived-chat list metadata; never includes archived transcripts. */
    archivedChats?: {
      count: number;
      modalOpen?: boolean;
      viewerOpen?: boolean;
      viewerChatId?: string;
      viewerTitle?: string;
    };
    /** The tracked-plan share modal is open over the current worktree UI. */
    sharePlanModal?: {
      open: boolean;
      planId?: string;
      planTitle?: string;
      scope?: 'private' | 'team' | 'organization';
      busy?: boolean;
      teamId?: string;
      organizationId?: string;
    };
    /** The tracked-plan import modal is open over the current worktree UI. */
    importPlanModal?: {
      open: boolean;
      projectId?: string;
      worktreeId?: string;
      /** Group of the selected row: chat suggestions or all files. */
      selectedGroup?: 'suggestions' | 'files';
      importing?: boolean;
      originChatId?: string;
      detectedEntryCount?: number;
      activeDetectedEntryCount?: number;
      dismissedEntryCount?: number;
    };
  };
  activePipeline?: {
    pipelineId?: string;
    name?: string;
    editorOpen?: boolean;
    dirty?: boolean;
    readonly?: boolean;
    /** A read-only pipeline's view: `flow` is the Map (CAN-4224). */
    activeView?: 'designer' | 'flow' | 'details';
  };
  /** Metadata-only state for the curated pipeline preview modal. */
  curatedPipelinePreview?: {
    open: boolean;
    key?: string;
    loading?: boolean;
    errorVisible?: boolean;
  };
  pipelineChatPanel?: {
    visible: boolean;
    widthPercent?: number;
  };
  /**
   * Every pipeline run detail the user can currently see: each shown
   * `pipeline-execution` panel (its tab selected, its group expanded and not
   * covered by a maximized sibling, its page and window visible), in the main
   * window or a popped-out window, plus the full-window compatibility view
   * for a run without a workspace. Hidden panels report nothing. `focused`
   * marks the one {@link activePipelineRun} describes: the compatibility view
   * when open, else the active panel (main window first). Metadata only,
   * never logs or output.
   */
  pipelineRunDetails?: Array<{
    host: 'panel' | 'compatibility';
    executionId: string;
    pipelineId?: string;
    status?: string;
    selectedJobId?: string;
    /** `${projectId}/${worktreeId}` layout owner (panels only). */
    ownerKey?: string;
    panelId?: string;
    /** The panel is in a popped-out window. */
    auxiliaryWindow?: boolean;
    focused: boolean;
  }>;
  activePipelineRun?: {
    executionId?: string;
    pipelineId?: string;
    status?: string;
    selectedJobId?: string;
    inputRequired?: boolean;
    resumable?: boolean;
    /** Ephemeral automatic recovery state; contains no output or error text. */
    transientRetry?: {
      attempt: number;
      maxAttempts: number;
      nextRetryAt: number | null;
      exhausted: boolean;
    };
    resumableStatusReasons?: Array<{
      id: string;
      kind: string;
      code: string;
      jobId: string;
      stepId: string;
    }>;
  };
  activeFile?: {
    path?: string;
    repoId?: string;
    mode?: string;
    dirty?: boolean;
    /** Whether the active file tab's embedded workspace tree is visible. */
    fileTreeVisible?: boolean;
    /** Bounded search drawer state; the user-authored query is never included. */
    previewSearch?: {
      open: boolean;
      queryPresent: boolean;
      currentIndex: number;
      totalCount: number;
    };
    commentsDrawer?: {
      visible: boolean;
      collapsed: boolean;
      heightPercent: number;
      totalCount: number;
      activeCount: number;
      stagedCount: number;
    };
  };
  /** Label buckets currently hidden across the changed-file surfaces. */
  changedFilesFilter?: {
    hiddenLabelIds: string[];
  };
  terminal?: {
    drawerOpen?: boolean;
    activeSessionId?: string;
    runningCount?: number;
  };
  /**
   * The selected worktree's active plan (last-focus-wins across its mounted
   * plan/diagram panel views), matching the context a composer send would
   * attach to an outgoing chat message (see {@link ChatActivePlanContext}).
   * Absent when the worktree has no active plan or no worktree is selected.
   * `viewedRevisionNumber` is present only while an older revision is on
   * screen; the plan's own content and comments are never included.
   */
  activePlan?: ChatActivePlanContext;
  /**
   * Compact summary of the selected worktree's VS Code-style panel grid and
   * layout policy, present when the main page has a worktree selected and its
   * panel layout is built. Metadata only — mode/status, group/panel ids, tab
   * kinds, and instance titles; never panel contents (no transcripts,
   * terminal buffers, file contents, or page content). Tab `kind` is kept as
   * `string` (rather than the closed `PanelKind` union) so older clients can
   * transport this snapshot without recompiling when a new panel kind is
   * added.
   */
  panels?: {
    /** Selected worktree layout policy and its persistence status. */
    layoutMode: WorkspaceLayoutMode;
    layoutModeStatus: 'unloaded' | 'loading' | 'ready' | 'error';
    groups: Array<{
      groupId: string;
      tabs: Array<{
        panelId: string;
        kind: string;
        /** Instance title; omitted when it matches the kind default. */
        title?: string;
        /** The bound tracked plan's id, for `plan` and `plan-diagram` tabs. */
        planId?: string;
        /**
         * The chat it shows, for `chat` tabs, or whose visuals it lists, for
         * the `chat-visuals` tab. A chat tab's address is this id in the
         * selected worktree (`taskId` is its `worktreeId`). For a `mod-pane`
         * tab, the chat whose Claude Mod opened the pane.
         */
        chatId?: string;
        /** The pane's id, for `mod-pane` tabs (with `chatId`). */
        paneId?: string;
      }>;
      activePanelId?: string;
      /** Present and true when the group is collapsed in the panel grid. */
      collapsed?: true;
    }>;
    activeGroupId?: string;
    maximizedGroupId?: string;
  };
  /**
   * Open Ledger panels, one per work scope: what each shows, as counts and
   * IDs. Entry titles and content are never included.
   */
  ledgerPanels?: Array<{
    projectId: string;
    worktreeId: string;
    listStatus: 'idle' | 'loading' | 'ready' | 'problem';
    entryCount: number;
    hasMore: boolean;
    /** The list is narrowed by search text. */
    searching: boolean;
    /** The list is narrowed by type, status or owner filters. */
    filtered: boolean;
    selectedEntryId?: string;
    detailStatus?: 'idle' | 'loading' | 'ready' | 'problem';
    /**
     * A draft entry the person is writing: on screen, or set aside while an
     * entry shows. Its text is never reported.
     */
    draft?: 'shown' | 'set_aside';
  }>;
  /**
   * Open cost panels: the Cost panel of a work scope, or one
   * chat's Session breakdown, with its read status and counts. Chat names,
   * amounts and model names are never included.
   */
  costPanels?: Array<{
    kind: 'cost' | 'session-breakdown';
    projectId: string;
    worktreeId: string;
    /** Session breakdown only. */
    chatId?: string;
    status: 'idle' | 'loading' | 'ready' | 'problem';
    /** Cost panel only: the first build is still running. */
    building?: boolean;
    chatCount?: number;
    pipelineRunCount?: number;
    /** Session breakdown only: the chat is archived. */
    archived?: boolean;
  }>;
  /**
   * The lifetime-limit notice of the mounted Subagents panel. `atLimit` and
   * `limit` are null when the status is unread or unavailable. Refused chat
   * ids are never included.
   */
  subagentsLifetimeLimit?: {
    projectId: string;
    worktreeId: string;
    notice: 'none' | 'full' | 'full_at_cap' | 'unavailable';
    atLimit: boolean | null;
    limit: number | null;
    canExtend: boolean;
  };
  /**
   * Visible state of the in-app Browser panels. All fields are optional.
   * `drawerOpen` is a compatibility alias that is true when at least one
   * Browser panel is visible, and `activeDrawerTab` is `browser` when a
   * Browser panel is the relevant visible surface. `browserCount` is the
   * number of bound Browser panels; active-browser metadata is for the
   * explicitly selected browser. Free-form page content is never included
   * except for the text of a pending JavaScript dialog already displayed in
   * the app-owned modal.
   */
  browser?: {
    drawerOpen?: boolean;
    activeDrawerTab?: 'terminal' | 'browser';
    browserCount?: number;
    activeBrowserId?: string;
    url?: string;
    title?: string;
    loading?: boolean;
    recentConsoleErrorCount?: number;
    recentFailedRequestCount?: number;
    /** The active browser's inspector tab. */
    inspectorTab?: 'console' | 'network' | 'recording' | 'snapshots' | 'files';
    /** Downloads in progress, paused, or resumable for the active browser. */
    activeTransferCount?: number;
    pendingDialogs?: Array<{
      browserId: string;
      id: string;
      type: BrowserJavaScriptDialogType;
      message: string;
      url: string;
      frameId?: string;
      defaultPrompt?: string;
    }>;
  };
  /** The Remote Control dialog; the key predates the rename. */
  canopyPortal?: {
    modal?: {
      open: boolean;
      busy?: string;
      errorVisible?: boolean;
      /**
       * Whether the pairing QR code is on screen (CAN-2938). Visibility only:
       * the QR code's URL carries the pairing code and is never reported.
       */
      pairingQrVisible?: boolean;
    };
  };
  plugins?: {
    oauthPanel?: { open: boolean; loading: boolean; errorVisible: boolean };
    /** Sanitized marketplace connection state. No OAuth URL or credentials. */
    connection?: {
      pending: boolean;
      browserOpen: boolean;
      connected: boolean;
      authRequired: boolean;
      errorVisible: boolean;
    };
    /** Cached MCP health/action metadata; never test output or credentials. */
    mcpManagement?: {
      healthStatus: 'connected' | 'auth_required' | 'unreachable' | 'unknown';
      testPending: boolean;
      actionPending: boolean;
      deleteConfirmOpen: boolean;
      promoteDialogOpen: boolean;
      /** The Add to cloud consent dialog (CAN-6176 PR 4b); absent from older builds. */
      copyDialogOpen?: boolean;
      credentialDialogOpen: boolean;
      deviceServer: boolean;
    };
    /**
     * Plugins page state (API-2153). The page is a discovery surface. The
     * `'management'` view and `managementSection` described the "Your
     * plugins" overlay deleted in CAN-4267; they stay in the type for older
     * remote peers. The search text is deliberately never published — only whether a search is
     * active and how many rows it produced.
     */
    page?: {
      view: 'discovery' | 'management';
      managementSection?: PluginsManagementSectionId;
      /** Canonical Customize destination; optional for older remote peers. */
      customizeTab?:
        | 'all'
        | 'workflow'
        | 'sources'
        | 'plugin'
        | 'app'
        | 'skill'
        | 'collection'
        | 'agent'
        | 'blueprint';
      /** A status, or `update-available` (CAN-5309; not a status). */
      installedStatusFilter?: InstalledItemStatus | 'update-available';
      installedExpanded?: boolean;
      searchActive: boolean;
      resultCount: number;
      /** Entry currently shown in the unified detail surface, if any. */
      selectedEntryId?: string;
      /** Number of earlier capability details reachable through Back. */
      detailHistoryDepth?: number;
      /** Kind of surface reached by the current detail's Back affordance. */
      detailBackTarget?: 'entry' | 'pipeline';
      /** Present only while the create-mode collection editor is open. */
      createCollectionOpen?: true;
      /**
       * Present only while the selected custom skill's edit page replaces
       * its detail page (CAN-3485).
       */
      skillEditorOpen?: true;
      /**
       * The local agent dialog the Marketplace hosts (CAN-4266), with the
       * agent it targets. Ids only, never instructions or plugins.
       */
      agentDialog?: 'create' | 'edit' | 'delete';
      agentDialogAgentId?: string;
    };
    /**
     * State of the retired "Your plugins" management overlay. It was deleted
     * in CAN-4267 and nothing reports it now; the field stays for older
     * remote peers.
     */
    managementView?: {
      section: PluginsManagementSectionId;
      installedCount: number;
      removeMarketplaceModal?: {
        marketplaceId: string;
        marketplaceName: string;
        validProviders: PluginProvider[];
      } | null;
    };
    /**
     * Unified entry detail surface. Identifiers and derived state only — never
     * the underlying plugin/server/skill definition, endpoint, or credentials.
     */
    entryDetail?: {
      open: boolean;
      entryId?: string;
      kind?: 'plugin' | 'app' | 'skill';
      state?: 'installed' | 'available' | 'needs-auth';
      refType?:
        | 'curated-plugin'
        | 'marketplace-plugin'
        | 'curated-mcp'
        | 'local-mcp'
        | 'skill'
        | 'shared-skill'
        | 'local-collection'
        | 'shared-collection'
        | 'pipeline'
        | 'local-agent';
      /**
       * True while the installed curated MCP sub-page has the config editor
       * dialog layered above it (CAN-2768) — that dialog owns the interaction.
       */
      mcpEditorOpen?: boolean;
      /** True while a shared-skill edit dialog owns the interaction. */
      editingSharedSkill?: boolean;
      /** True while a local/shared Collection edit dialog owns the interaction. */
      editingCollection?: boolean;
    };
    selectedRow?: {
      kind?: 'collection' | 'bundle' | 'skill' | 'mcp' | 'marketplace';
      id?: string;
      name?: string;
    };
    /** Source management; filters are booleans, never private search/repository text. */
    marketplaceSources?: {
      sourceCount: number;
      invalidCount: number;
      loading: boolean;
      refreshing: boolean;
      listError: boolean;
      selectedSourceId?: string;
      filters: {
        searchActive: boolean;
        categoryActive: boolean;
        authorActive: boolean;
      };
      busySourceIds: string[];
      bulkInstall: {
        running: boolean;
        cancelling: boolean;
        done: number;
        total: number;
      };
    };
    marketplaceModal?: {
      open: boolean;
      marketplaceId?: string;
      marketplaceName?: string;
      pluginCount?: number;
      filteredPluginCount?: number;
      missingPluginCount?: number;
      installingCount?: number;
      errorCount?: number;
      filters?: {
        query?: string;
        category?: string;
        author?: string;
      };
      selectedPlugin?: {
        marketplacePluginName?: string;
        pluginName?: string;
        needsInstall?: boolean;
        installing?: boolean;
      } | null;
      bulkInstall?: {
        installing?: boolean;
        cancelling?: boolean;
        progress?: {
          done: number;
          total: number;
        };
        summary?: string;
      };
    };
    mcpBrowseModal?: {
      open: boolean;
      view?: 'catalog' | 'detail';
      resultCount?: number;
      selectedEntry?: {
        key: string;
        name: string;
        installed: boolean;
      };
    };
    sharedSkills?: {
      filters?: {
        query?: string;
        createdBy?: 'me' | 'anyone';
      };
      shareModalOpen?: boolean;
      detailModal?: {
        mode?: 'view' | 'edit';
        id?: string;
        name?: string;
      } | null;
    };
    sharedCollections?: {
      filters?: {
        query?: string;
        createdBy?: 'me' | 'anyone';
      };
      shareModalOpen?: boolean;
      importing?: boolean;
      detailModal?: {
        mode?: 'view' | 'edit';
        id?: string;
        name?: string;
      } | null;
    };
    /**
     * Sanitized state for the installed-skill detail modal. File paths are
     * skill-relative; file contents and absolute host paths are never exposed.
     */
    skillDetail?: {
      open: boolean;
      sourceId?: string;
      skillName?: string;
      loading?: boolean;
      errorVisible?: boolean;
      fileCount?: number;
      filesTruncated?: boolean;
      treeOpen?: boolean;
      openTabs?: string[];
      activeFile?: string;
    };
  };
  appAdvisor?: {
    /**
     * Sanitized state forwarded from the separate App Advisor workspace
     * renderer. This intentionally contains identifiers and booleans only.
     */
    activeWorkEntryId?: string | null;
    activeChatId?: string | null;
    navCollapsed?: boolean;
    groupEditorId?: string | null;
    settingsModalOpen?: boolean;
    watchersModal?: {
      open: boolean;
      chatId?: string;
      watcherCount?: number;
      confirmingDelete?: boolean;
    };
    usageLimitResumeModal?: {
      open: boolean;
      origin?:
        | 'authentication'
        | 'account-change'
        | 'usage-review'
        | 'app-restart'
        | 'home';
      provider?: AgentProviderType;
      loading?: boolean;
      submitting?: boolean;
      groupCount?: number;
      chatCount?: number;
      pipelineCount?: number;
      selectedCount?: number;
      /**
       * Readiness fields appear only for origins that gate selection on the
       * provider usage snapshot (Home, usage review, app restart).
       */
      readinessPending?: boolean;
      readyCount?: number;
      waitingCount?: number;
    };
    resumeQueueModal?: {
      open: boolean;
      paused?: boolean;
      pending?: boolean;
      processed?: number;
      total?: number;
      active?: boolean;
      errorVisible?: boolean;
    };
    /**
     * Background Add project clones. Repository names, URLs, and paths are
     * intentionally omitted; only counts and aggregate progress are exposed.
     */
    cloneProgressModal?: {
      open: boolean;
      running?: number;
      failed?: number;
      percent?: number;
    };
    /**
     * Compact state for the provider authentication terminal modal. Account
     * identity, terminal output, and usage values are intentionally omitted.
     */
    authLoginModal?: {
      open: boolean;
      provider?: AuthTerminalProvider;
      snapshotsAvailable?: boolean;
      snapshotsPanelOpen?: boolean;
    };
    /**
     * Sanitized state for the global confirmation shown before branching from
     * a worktree with uncommitted changes. No diff or repository content is
     * exposed.
     */
    branchFromModal?: {
      open: boolean;
      confirmationId?: string;
      projectId?: string;
      worktreeId?: string;
      menuOpen?: boolean;
    };
    baseBranchAlignmentModal?: {
      open: boolean;
      confirmationId?: string;
      projectId?: string;
      worktreeId?: string;
      driftCount?: number;
      repositoryNames?: string[];
    };
    /**
     * The PR bar's merge queue popover. Counts and the user's own PR only;
     * other pull requests in the queue are omitted.
     */
    mergeQueuePopover?: {
      open: boolean;
      phase?: 'queued' | 'testing' | 'merging' | 'blocked';
      position?: number;
      etaMinutes?: number;
      queueLength?: number;
      repoCount?: number;
    };
    prMergeModal?: {
      open: boolean;
      mode?: 'unresolved-warning' | 'multi-repo';
      submitting?: boolean;
      prUrl?: string;
      unresolvedReviewThreadCount?: number;
      unknownReviewThreadState?: boolean;
      repoCount?: number;
      mergeableRepoCount?: number;
      blockedRepoCount?: number;
      unresolvedRepoCount?: number;
      repos?: Array<{
        repoId?: string;
        repoName?: string;
        prNumber?: number;
        prUrl?: string;
        mergeable?: boolean;
        blockedReason?: 'not_mergeable' | 'has_conflicts' | 'base_changed';
        unresolvedReviewThreadCount?: number;
        unknownReviewThreadState?: boolean;
      }>;
    };
  };
  addWorkspace?: {
    /**
     * The option showing. `organization` is the organization catalog;
     * `organization-existing` and `organization-create` are an organization's
     * Existing folder and Create new options (CAN-3453, CAN-3534).
     */
    mode:
      | 'personal'
      | 'organization'
      | 'organization-existing'
      | 'organization-create';
    contextChanged?: boolean;
    organizationId?: string;
    name?: string;
    /**
     * What the option would make. Under `organization-existing` it is absent
     * until a folder is chosen, while it is being checked, and when it was
     * refused.
     */
    projectKind?: 'code' | 'cowork';
    /**
     * The chosen folder's kind, never its path. Reported under
     * `organization-existing` only.
     */
    folderKind?: 'none' | 'checking' | 'folder' | 'git-repository' | 'refused';
    /**
     * Personal → Existing folder picked a checkout an organization owns
     * (CAN-3648). Ids appear only once access is established (`ready` or
     * `unfinished`); never a path or local name.
     */
    folderConflict?:
      | {
          status: 'ready' | 'unfinished';
          organizationId: string;
          projectId: string;
        }
      | { status: 'resolving' | 'denied' | 'unknown' };
  };
  orgProjectSetup?: {
    open: boolean;
    projectId?: string;
    name?: string;
    state?: string;
    canStart: boolean;
  };
  /**
   * The Move to organization dialog, opened from a Personal project's sidebar
   * menu or `org_project.open_move_to_organization`. Reported from
   * `DesktopMoveToOrganizationDialog.tsx` under `moveToOrganization.modal`:
   * the target workspace, whether a move is running, and the last refusal.
   */
  moveToOrganization?: {
    open: boolean;
    workspaceId?: string;
    busy: boolean;
    errorCode?: OrgProjectMoveErrorCode;
  };
  /**
   * The Code Review modal, opened for a worktree's changed files by a
   * changed-file click or the Changed Files section's Review changes button
   * (`code_review.open`). Reported from `CodeReviewModal.tsx` under the
   * `codeReview.modal` reporter key; never embeds diff content or comment
   * bodies.
   */
  codeReview?: {
    open: boolean;
    projectId?: string;
    worktreeId?: string;
    armed?: boolean;
    chatVisible?: boolean;
    chatActive?: boolean;
    commentThreadCount?: number;
  };
  /**
   * Compact repository-readiness surface state. The renderer reports only
   * status/count metadata; recommendation text and generated agent prompts
   * stay behind the typed workspace readiness actions.
   */
  workspaceReadiness?: {
    surface: 'settings' | 'home';
    workspaceId?: string;
    worktreeId?: string;
    status: 'loading' | 'ready' | 'error';
    issueCount: number;
    failedWorkspaceCount?: number;
    launching: boolean;
    errorVisible: boolean;
  };
  /**
   * The Workflows page (CAN-3981): the tab shown, with its search and
   * filters. Counts are for the selected Personal/organization context.
   */
  workflows?: {
    tab?: 'runs' | 'schedule' | 'library';
    /** Search text of the tab shown (Runs or Library). */
    query?: string;
    /** Filters of the tab shown, by filter name; unset filters are absent. */
    filters?: Record<string, string | string[]>;
    activeRunCount?: number;
    libraryCount?: number;
  };
  /**
   * Visible state of the Automations page (triggered activities + watchers).
   * All fields are optional — the renderer only reports the slices the
   * automations page has populated so the App Advisor can answer "is the
   * user on the automations page?" without forcing the snapshot through a
   * full reload.
   *
   * Notes:
   *  - `activeTab` discriminates between the two automations tabs the
   *    renderer surfaces.
   *  - `activityCount` / `enabledActivityCount` / `previouslyTriggeredCount` /
   *    `watcherCount` are pre-derived totals so the assistant does not need
   *    to re-count from the live list. `previouslyTriggeredCount` counts
   *    one-time activities that already fired successfully and now live in
   *    the collapsed "Previously Triggered" section.
   *  - `selectedActivityId` / `selectedWatcherId` track the currently
   *    focused row.
   *  - Modal/form fields identify page-local state; `panels` carries the same
   *    sanitized context for every mounted workspace Automations panel.
   */
  automations?: {
    activeTab?: 'scheduled' | 'watchers';
    activityCount?: number;
    enabledActivityCount?: number;
    previouslyTriggeredCount?: number;
    watcherCount?: number;
    selectedActivityId?: string;
    selectedWatcherId?: string;
    formOpen?: boolean;
    detailsModalOpen?: boolean;
    detailsModalActivityId?: string;
    sharedPipelineReviewModalOpen?: boolean;
    sharedPipelineReviewActivityId?: string;
    shareModalOpen?: boolean;
    shareModalActivityId?: string;
    panels?: Array<{
      panelId?: string;
      variant?: AutomationsPanelVariant;
      projectId?: string;
      worktreeId?: string;
      detailsModalOpen?: boolean;
      detailsModalActivityId?: string;
      sharedPipelineReviewModalOpen?: boolean;
      sharedPipelineReviewActivityId?: string;
      watcherModalOpen?: boolean;
      watcherModalWatcherId?: string;
      formOpen?: boolean;
      formMode?: 'create' | 'edit';
      formActivityId?: string;
    }>;
  };
  /**
   * Local agent sharing state, reported by the share dialog through the
   * `agents.shareModal` slice while it is open and agents are on. The
   * Marketplace reports the agent editor through `plugins.page` (CAN-4266).
   */
  agents?: {
    publicShareModal?: {
      open: true;
      localAgentId: string;
      sharedAgentId?: string;
      state: 'unavailable' | 'unpublished' | 'published' | 'stale';
      busy: boolean;
      copied: boolean;
      canUpdate?: boolean;
    };
  };
  /**
   * Compact unified-left-sidebar state, sourced from `useSidebarStore`. Kept
   * intentionally small to respect the snapshot's
   * 16 KiB budget — it exists so App Advisor can tell whether the sidebar is
   * hidden and whether its unified
   * workspace-list section (git workspaces plus blended Cowork workspace
   * chat-list rows) is collapsed, without embedding row-level workspace or chat data
   * (that detail already lives in `selectedWorktree` / `activeChat` and the
   * workspace/chat action groups).
   */
  sidebar?: {
    hidden: boolean;
    /**
     * True while the hidden sidebar is temporarily revealed as a hover/focus
     * preview overlay. `hidden` stays true throughout (the saved layout is
     * untouched), so this is what tells the advisor the sidebar is actually
     * on screen; `previewVisible` also covers the slide-out.
     */
    previewing?: boolean;
    /** True while the preview panel is rendered, including its slide-out. */
    previewVisible?: boolean;
    width: number;
    codeSectionCollapsed: boolean;
    /** Whether the top-level Chats section (project-less chats) is collapsed. */
    chatsSectionCollapsed: boolean;
    customizeModal?: {
      open: boolean;
      itemCount?: number;
    };
  };
}

/**
 * Wire envelope wrapping an {@link AppAdvisorUiStateSnapshot}. The envelope
 * versions and digests the inner snapshot so consumers can detect stale UI
 * state across IPC round trips. `revision` increases monotonically each
 * time the renderer publishes a new snapshot.
 */
export interface AppAdvisorUiStateEnvelope {
  version: 1;
  revision: number;
  capturedAt: string;
  digest: string;
  snapshot: AppAdvisorUiStateSnapshot;
}

/**
 * Renderer → main request to open or ensure the standalone App Advisor
 * window. Both `openWindow` (user-visible) and `ensureWindow` (hidden-safe
 * create-only) accept the same payload.
 *
 * Transport contract:
 *  - `chatId` (when provided) instructs the main process to enqueue a
 *    `select_chat` {@link AppAdvisorWindowCommand} so the App Advisor
 *    renderer selects that chat tab after `did-finish-load`.
 *  - `userMessageId` optionally asks that renderer to focus one turn after
 *    selecting `chatId`; it is invalid without `chatId`.
 *  - `quickPrompt` (when provided) instructs the hidden App Advisor
 *    renderer to create a fresh chat tab and send the text from that
 *    authoritative surface. `quickPromptTitle` and `quickPromptChatId`
 *    optionally pin the created tab's title/id for callers that need to
 *    link follow-up UI state to the new chat.
 *  - `focusComposer` asks the App Advisor renderer to focus the active
 *    chat composer after the window is shown.
 *  - `focus` is advisory and only meaningful for `openWindow`; the
 *    hidden-safe `ensureWindow` ignores it because it never raises or
 *    focuses the window.
 */
/**
 * How the App Advisor window presents itself. `full` is the App Advisor
 * window (nav, tabs, panels) at its saved size. `floating` is a chat panel
 * in the main window's bottom-right corner. `docked` is the Orchestrator
 * page in the main window's content area, beside the main sidebar, in the
 * same layout as other chats (top bar, tabs, Side Panel, composer).
 */
export type AppAdvisorWindowLayout = 'floating' | 'full' | 'docked';

/**
 * Provider whose login flow is being driven by the ephemeral auth-login
 * terminal in Settings → Accounts. The main process maps this discriminant to
 * the bundled binary + login subcommand to spawn.
 */
export type AuthTerminalProvider =
  | 'claude'
  | 'codex'
  | 'github'
  | 'opencode'
  | 'antigravity';

export interface HostQueuedMessageView {
  id: string;
  /** Stable transcript identity retained across separate queue/message events. */
  supersedesUserMessageId?: string;
  /** Host-owned human/automated attribution, shared with the Portal projection. */
  promptSource?: 'human' | 'automated';
  autoResume?: AutoResumeMetadata;
  text: string;
  fileReferences?: FileReference[];
  attachmentPaths?: string[];
  attachmentPromptContexts?: ChatAttachmentPromptContext[];
  inputMode?: 'typed' | 'voice';
  origin: ChatQueueOrigin;
  enqueuedAtMs: number;
  /** The entry's revision (CAN-4112); send it back as the queue command's revision. */
  revision?: number;
  turnPhase?: ChatTurnPhase;
  editLocked?: boolean;
  /**
   * Transient: Run now is locked while edit and delete still work, as for a
   * row queued behind a turn its worktree's Git setup holds.
   */
  forceLocked?: true;
  /** Host-authoritative eligibility for moving this row into the active turn. */
  canSteer?: boolean;
  /** Steer must wait for the next turn to apply this message's tool selections. */
  steerBlockedByCapabilityChange?: boolean;
  /** Transient, like `turnPhase`: why main is holding this row. */
  waitingReason?: QueuedMessageWaitingReason;
  /**
   * Transient, with `waitingReason: 'remote_held'`: the name of the computer
   * that sent this held row, from this computer's pairing record. Display
   * only (CAN-7947).
   */
  heldRemoteSenderLabel?: string;
  /**
   * Transient, with `waitingReason: 'steer_unavailable'`: why this typed
   * steer was refused, while the turn that refused it runs (CAN-9857).
   */
  steerRefusal?: QueuedMessageSteerRefusal;
  /** Transient host-owned send restriction; never persisted with the queue. */
  retryBlockedReason?: QueuedMessageRetryBlockedReason;
  /** A held row still requires explicit Retry after funding is confirmed. */
  retryable?: boolean;
  /**
   * Transient: sending this row would restart the session with changed
   * settings and stop live native background work, so main holds it.
   */
  blockedByBackgroundWork?: true;
  /**
   * Transient: sending this row's saved request now would restart the session
   * and stop live native background work. Names the settings that differ.
   */
  restartHeldChanges?: readonly SettingsHeldChange[];
  /** Present when the queued message was generated by a fired Canopy watcher. */
  watcherFired?: ChatWatcherFiredInfo;
  /** Public captured sender labels only; no hidden context or owner evidence. */
  agentSent?: AgentSentInfo;
}

export interface ChatQueueTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface ChatQueueUpdatedEvent extends ChatQueueTarget {
  queue: HostQueuedMessageView[];
  /**
   * Delegations whose request to this chat is queued and not yet claimed, in
   * queue order. Carries ids only; internal rows never appear in `queue`.
   */
  waitingDelegationIds?: string[];
  /**
   * The chat's current settings would restart its session while native
   * background work is live, so a send would wait for that work to end.
   */
  restartHeldByBackgroundWork?: true;
}

export interface ChatQueueEntryRequest extends ChatQueueTarget {
  entryId: string;
}

export interface ChatQueueEditRequest extends ChatQueueEntryRequest {
  text: string;
  fileReferences?: FileReference[];
  attachmentPaths?: string[];
  attachmentPromptContexts?: ChatAttachmentPromptContext[];
  inputMode?: 'typed' | 'voice';
  /**
   * Host-only (CAN-8335): another computer wrote this text, so the edited
   * row's request carries {@link ChatSendMessageRequest.remoteInput}.
   */
  remoteInput?: true;
  /** Host-only; see {@link ChatSendMessageRequest.remoteSenderLabel}. */
  remoteSenderLabel?: string;
}

/** Renderer-adjustable tab metadata. Unknown keys are rejected at IPC. */
export interface ChatTabSettingsPatch {
  /** Omission preserves the user-owned name; null clears it. */
  customTitle?: string | null;
  /** Main-owned read state, used by atomic lifecycle transactions. */
  unread?: boolean;
  /** Main-generated chat summary shown on hover. */
  description?: string;
  /** Null clears the one-turn auto-archive marker. */
  autoArchive?: boolean | null;
  pinned?: boolean;
  /** Omission preserves the view mode; null removes it (raw fallback). */
  fileViewMode?: FileTabViewMode | null;
  fileDiffContext?: FileDiffContext;
  /**
   * File-tab-only: assigns a file into an empty file tab (or retargets the
   * tab). Rejected for chat tabs.
   */
  filePath?: string;
  /** File-tab-only: the display title accompanying a `filePath` assignment. */
  title?: string;
  providerType?: AgentProviderType;
  model?: ChatModel;
  /** Null returns a persisted Auto chat to manual mode. */
  modelSelectionMode?: 'auto' | null;
  modelExplicitlyChosen?: boolean;
  billingExplicitlyChosen?: boolean;
  thinkingLevelExplicit?: boolean;
  // Approval mode changes only through `chat.set_approval_mode`.
  /** Durable Claude resume id or Codex thread id; null clears continuity. */
  sdkSessionId?: string | null;
  /** Global Instructions block captured with the durable provider session. */
  globalInstructionsSnapshot?: string;
  modelConfig?: AgentModelConfig;
  thinkingLevel?: ThinkingLevel;
  codexFastModeEnabled?: boolean | null;
  planMode?: boolean;
  proposalMode?: 'optional' | 'required';
  pluginSelections?: ChatTabPluginSelections;
  deferredToolsAllowed?: boolean;
  interfaceMode?: ChatInterfaceMode | null;
  selectedRepoId?: string | null;
  /** Null clears a dismissal when a newer attention-worthy state arrives. */
  attentionDismissedAt?: number | null;
  aiCreditsRouting?: AiCreditsRoutingState | null;
  subscriptionBillingOverride?: boolean;
  /** Null revokes the persisted shared-run consent marker. */
  sharedRun?: SharedRunMetadata | null;
  scheduledSendDraft?: { runAt: string } | null;
  /** Null clears the one-shot reset-to-point attachment after consumption. */
  pendingRevertAttachmentPath?: string | null;
  /** Main-owned one-shot watcher transition fields. */
  newChatStartedWatcherPending?: boolean | null;
  newChatStartedWatcherFiredAt?: string | null;
  /** Opaque provider plan proposal; null explicitly clears restored approval. */
  pendingPlanExit?: Record<string, unknown> | null;
  pendingPlanExitRequestId?: string | null;
  /** Registration is atomic with send; settings may replay its identity or clear. */
  trackedPlanImplementation?: TrackedPlanImplementationInput | null;
  trackedPlanId?: string | null;
  trackedPlanSource?: TrackedPlanSource | null;
  trackedPlanReviewStatus?: TrackedPlanReviewStatus | null;
  hasOutstandingProposal?: boolean;
  latestRevisionNumber?: number | null;
  pendingSystemInstructions?: PendingSystemInstruction[] | null;
  /** Durable agent-run receipts keyed by the owning user turn. */
  agentArtifactCarryByTurn?: AgentArtifactCarryByTurn | null;
}

export type RemoteControlChatSendReceiptProbe =
  | { outcome: 'missing' | 'conflict' }
  | { outcome: 'matched'; receipt: PersistedCommandReceipt };

export interface ChatCreateTabCommand {
  type: 'chat.create_tab';
  tabId: string;
  /**
   * Optional complete persisted seed for cross-scope operations such as
   * branching a chat into a newly created worktree. Main validates the seed
   * and commits it atomically instead of relying on removed renderer snapshot
   * persistence.
   */
  seedTab?: PersistedChatTab;
  /**
   * The empty chat a client adds because it saw the scope without one. Main
   * creates nothing when the scope already has a chat by then (another client
   * or a main-side send won the race) and reports that chat as `entityId`.
   */
  starter?: boolean;
  title?: string;
  providerType?: AgentProviderType;
  model?: ChatModel;
  /** Model seeded from the current default and safe to reconcile while pristine. */
  defaultStampModel?: ChatModel;
  modelConfig?: AgentModelConfig;
  planMode?: boolean;
  proposalMode?: 'optional' | 'required';
  pluginSelections?: ChatTabPluginSelections;
  deferredToolsAllowed?: boolean;
  interfaceMode?: ChatInterfaceMode;
  selectedRepoId?: string;
  approvalMode?: ApprovalMode;
  aiCreditsRouting?: AiCreditsRoutingState;
  subscriptionBillingOverride?: boolean;
}

export interface ChatCreateFileTabCommand {
  type: 'chat.create_file_tab';
  tabId: string;
  filePath: string;
  /** False creates the tab without changing the canonical active tab. */
  activate?: boolean;
  title?: string;
  viewMode?: FileTabViewMode;
  pinned?: boolean;
}

export interface ChatSendMessageCommand {
  /** Registered durably with admission, before any provider can run. */
  trackedPlanImplementation?: TrackedPlanImplementationInput;
  /** Checked and committed with the implementation message. */
  planReviewApproval?: ChatPlanReviewApproval;
  type: 'chat.send_message';
  chatId: string;
  userMessageId: string;
  text: string;
  model?: ChatModel;
  providerType?: ChatSendMessageRequest['providerType'];
  /** Captured with the accepted message so queued dispatch cannot change it. */
  modelSelectionMode?: 'auto';
  /** Optional send-time repository selection persisted before dispatch. */
  selectedRepoId?: string;
  /** Explicit composer settings committed with the message before dispatch. */
  modelConfig?: AgentModelConfig;
  planMode?: boolean;
  codexProposalMode?: 'optional' | 'required';
  inputMode?: 'typed' | 'voice';
  /** Absent means `queue`. Carried untouched; no host reads it yet (CAN-7349). */
  sendWhileRunning?: SendWhileRunning;
  steerTurnId?: string;
  fileReferences?: FileReference[];
  attachmentPaths?: string[];
  /** Attach-time prompt treatment cannot be reconstructed from paths. */
  attachmentPromptContexts?: ChatAttachmentPromptContext[];
  /**
   * Main-only trusted agent-send fields; see
   * {@link ChatSendMessageRequest.agentSent}. Renderer IPC, Portal commands and
   * public tool schemas must reject them.
   */
  agentSent?: ChatSendMessageRequest['agentSent'];
  /** Main-only; see {@link ChatSendMessageRequest.remoteInput}. */
  remoteInput?: ChatSendMessageRequest['remoteInput'];
  /** Main-only; see {@link ChatSendMessageRequest.remoteSenderLabel}. */
  remoteSenderLabel?: ChatSendMessageRequest['remoteSenderLabel'];
  agentSenderProvenance?: ChatSendMessageRequest['agentSenderProvenance'];
  hiddenContext?: ChatSendMessageRequest['hiddenContext'];
  agentSendSetup?: ChatSendMessageRequest['agentSendSetup'];
  /**
   * Main-only: a pipeline send's per-turn settings (D2), accepted only with
   * pipeline sender metadata. Renderer IPC, Portal commands and public tool
   * schemas must reject it.
   */
  turnOverride?: ChatSendTurnOverride;
  /**
   * Main-only: run this one turn quickly, with low thinking and fast speed
   * where the provider has it, without changing the chat's settings. Voice
   * mode's lookup handoffs set it, since the person is waiting to hear the
   * answer. Renderer IPC, Portal commands and public tool schemas must
   * reject it.
   */
  quickTurn?: true;
  /**
   * Main-only: accepted only with an automation-only pipeline sender.
   * Renderer IPC, Portal commands and public tool schemas must reject it.
   */
  automationDispatch?: ChatSendAutomationDispatch;
  /**
   * Main-only: a send main starts on its own, such as an automatic transient
   * retry (CAN-7735). It classifies the turn as automation without the
   * automation-only dispatch block and publishes no `chat.initiated`. Renderer
   * IPC, Portal commands, Remote Control, public tool schemas and the core send
   * op must reject it.
   */
  systemInitiation?: {
    origin: OperationOrigin & { kind: 'system' };
    initiationSource: 'automation';
  };
}

/**
 * Records a prompt delivered directly to a Claude terminal, including an
 * initial CLI argument or a replay-safe watcher write. Unlike
 * chat.send_message, this command must not dispatch a second provider turn.
 */
export interface ChatCommitTerminalInitialPromptCommand {
  type: 'chat.commit_terminal_initial_prompt';
  chatId: string;
  userMessageId: string;
  turnTimerMessageId: string;
  text: string;
  inputMode?: 'typed' | 'voice';
  fileReferences?: FileReference[];
  attachmentPaths?: string[];
  attachmentPromptContexts?: ChatAttachmentPromptContext[];
  pendingSystemInstructionIds?: string[];
  /** Attribution persisted with watcher-generated terminal prompts. */
  watcherFired?: ChatWatcherFiredInfo;
}

export type ChatCommand =
  | ChatCreateTabCommand
  | ChatCreateFileTabCommand
  | { type: 'chat.activate_tab'; tabId: string }
  | { type: 'chat.reorder_tabs'; tabIds: string[] }
  | {
      type: 'chat.close_tab';
      tabId: string;
      /**
       * `archive` moves the tab into the worktree archive; `discard_empty`
       * removes only a deliberately blank starter (or file tab). `discard`
       * hard-removes a contentful chat and is accepted only for the synthetic
       * sentinel scopes whose closes never archive (plan explore, code
       * review, pipeline editor) — a real worktree/cowork chat can never be
       * silently deleted through it.
       */
      mode: 'archive' | 'discard_empty' | 'discard';
      /** Optional fresh starter created atomically when closing the last tab. */
      replacementTabId?: string;
      /** Fully resolved fresh starter persisted by the same close revision. */
      replacementTab?: ChatCreateTabCommand;
    }
  | {
      /** Close several tabs in one revision so one close cannot stale another. */
      type: 'chat.close_tabs';
      targets: Array<{
        tabId: string;
        mode: 'archive' | 'discard_empty' | 'discard';
      }>;
      /** Optional fresh starter created atomically when every tab is closed. */
      replacementTabId?: string;
      /** Fully resolved fresh starter persisted by the same close revision. */
      replacementTab?: ChatCreateTabCommand;
    }
  | {
      type: 'chat.patch_tab_settings';
      tabId: string;
      patch: ChatTabSettingsPatch;
      /** Rejects a stale plan-resolution patch aimed at an older proposal. */
      expectedPendingPlanExitRequestId?: string;
      /** Rejects an approval of a revision the chat no longer links (CAN-9448). */
      expectedTrackedPlanRevision?: { planId: string; revisionNumber: number };
      /**
       * Rejects a selection patch computed from selections that changed
       * since the caller read them, so the patch cannot drop a newer edit.
       */
      expectedPluginSelections?: ChatTabPluginSelections;
    }
  | {
      /** Main-owned atomic model/provider transition. */
      type: 'chat.set_model';
      /** Desired execution harness for a fresh chat, validated by main. */
      executionHarness?: ModelHarness;
      tabId: string;
      model: ChatModel;
      providerType: AgentProviderType;
      settings?: {
        thinkingLevel: ThinkingLevel;
        modelConfig: AgentModelConfig;
        codexFastModeEnabled: boolean;
        interfaceMode: ChatInterfaceMode | null;
      };
      /** Main-only Auto transitions update the model without exiting Auto. */
      preserveModelSelectionMode?: true;
      /** Main-only: the user message whose turn Auto routed to this model. */
      autoRoutedMessageId?: string;
      /**
       * An automatic change with a validated notice persists it atomically
       * and preserves the prior explicit-choice flag. Without a notice,
       * the command sets that flag to true.
       */
      notice?: ChatModelChangeNotice;
    }
  | {
      /**
       * Main-only durable half of an approval-mode transition. Main orders it
       * against the live runtimes; chat command IPC rejects it.
       */
      type: 'chat.set_approval_mode';
      tabId: string;
      approvalMode: ApprovalMode;
    }
  | {
      type: 'chat.mark_read';
      chatId: string;
      /**
       * The chat's marker revision the acknowledgement saw
       * (`markerRevision`, CAN-7866). Required from another computer's
       * window; this computer's own windows omit it.
       */
      attentionVersion?: number;
      /** The chat's committed transcript revision it saw (CAN-7866). */
      transcriptRevision?: number;
    }
  | { type: 'chat.mark_unread'; chatId: string; manual?: true }
  | {
      type: 'chat.dismiss_attention';
      chatId: string;
      /** The chat's marker revision the acknowledgement saw (CAN-7866). */
      attentionVersion?: number;
      /** The chat's committed transcript revision it saw (CAN-7866). */
      transcriptRevision?: number;
    }
  | ChatSendMessageCommand
  | ChatCommitTerminalInitialPromptCommand
  | {
      /** Report refusal before an admitted plan implementation reaches its provider. */
      type: 'chat.reject_plan_implementation_delivery';
      chatId: string;
      userMessageId: string;
    }
  | {
      type: 'chat.edit_queued_message';
      chatId: string;
      queuedMessageId: string;
      text: string;
      inputMode?: 'typed' | 'voice';
      fileReferences?: FileReference[];
      attachmentPaths?: string[];
      attachmentPromptContexts?: ChatAttachmentPromptContext[];
      /** The entry revision the caller read (CAN-4112). */
      queuedMessageRevision?: number;
    }
  | {
      /** Places the queued entry before `beforeQueuedMessageId`; null moves it to the tail. */
      type: 'chat.move_queued_message';
      chatId: string;
      queuedMessageId: string;
      beforeQueuedMessageId: string | null;
      /** The entry revision the caller read (CAN-4112). */
      queuedMessageRevision?: number;
    }
  | {
      type: 'chat.cancel_queued_message';
      chatId: string;
      queuedMessageId: string;
      /** The entry revision the caller read (CAN-4112). */
      queuedMessageRevision?: number;
    }
  | {
      type: 'chat.force_queued_message';
      chatId: string;
      queuedMessageId: string;
      /** The entry revision the caller read (CAN-4112). */
      queuedMessageRevision?: number;
    }
  | {
      type: 'chat.steer_queued_message';
      chatId: string;
      queuedMessageId: string;
      /** Main-only: the steering agent; IPC and Portal never accept it. */
      agentSteeringActor?: ChatAgentSentInfo['sender'];
      /** The entry revision the caller read (CAN-4112). */
      queuedMessageRevision?: number;
    }
  | {
      /** Hold or release a queued message for editing (CAN-4112). */
      type: 'chat.set_queued_message_edit_lock';
      chatId: string;
      queuedMessageId: string;
      locked: boolean;
      /** The holder's acquisition; an unlock names the acquisition it releases. */
      acquisitionId?: string;
      /** The entry revision the caller read. */
      queuedMessageRevision?: number;
    }
  | {
      type: 'chat.input_delivery_action';
      chatId: string;
      rowId: string;
      rowRevision: number;
      action: ChatInputDeliveryAction;
      text?: string;
      /**
       * A controller's edit session (CAN-8815): minted at its Edit, sent with
       * that editor's draft, Save and Close. A UUID.
       */
      editToken?: string;
    }
  | {
      type: 'chat.answer_question';
      chatId: string;
      questionId: string;
      answers: McpQuestionAnswer[];
    }
  | { type: 'chat.dismiss_question'; chatId: string; questionId: string }
  | {
      type: 'chat.archive_tab';
      tabId: string;
      unread?: boolean;
      keepSession?: boolean;
    }
  | {
      type: 'chat.restore_archive';
      archiveEntryId: string;
      targetTabId?: string;
    }
  | {
      type: 'chat.mark_archive_read';
      archiveEntryId: string;
      unread: boolean;
    }
  | { type: 'chat.mark_all_archives_read' }
  | {
      type: 'chat.fork_tab';
      sourceTabId: string;
      targetTabId: string;
      atMessageId?: string;
      sourceSdkSessionId?: string;
      syncWarning?: string;
      cloneMode?: 'continuation';
      /** Empty target metadata combined with the canonical source transcript. */
      destinationTab?: PersistedChatTab;
    }
  | {
      type: 'chat.reset_to_point';
      chatId: string;
      userMessageId: string;
      blockId?: string;
    }
  | {
      type: 'chat.import_session';
      targetChatId: string;
      source:
        | { kind: 'session_export'; exportId: string }
        | {
            kind: 'transcript';
            providerType: AgentProviderType;
            content: string;
          };
    }
  | {
      type: 'chat.set_scheduled_send_draft';
      chatId: string;
      draft: { runAt: string } | null;
      clearPendingRevertAttachment?: boolean;
    };

export interface ChatCommandEnvelope<T extends ChatCommand = ChatCommand> {
  schemaVersion: 1;
  commandId: string;
  projectId: string;
  worktreeId: string;
  /** Host dispatch origin; omitted renderer commands default to desktop. */
  origin?: ChatQueueOrigin;
  expectedRevision?: number;
  expectedTabRevision?: number;
  command: T;
}

export interface ChatCommandResult {
  commandId: string;
  revision: number;
  outcome: ChatCommandOutcome;
  reason?: string;
  /** Set with `outcome: 'rejected'` when a Primary chat refused the command. */
  refusal?: PrimaryChatRefusal;
  entityId?: string;
  messageId?: string;
  /** The `archivedAt` of the archive entries an archiving command wrote. */
  archivedAt?: string;
  /**
   * Set with `outcome: 'applied'` when a send was admitted but its dispatch
   * then failed, so no provider turn runs; `reason` says why (CAN-7735).
   */
  turnDispatch?: 'failed';
}

export interface ChatStateSnapshot {
  schemaVersion: 1;
  projectId: string;
  worktreeId: string;
  revision: number;
  tabsFile: ChatTabsFile;
  archives: ArchivedChatSummary[];
  runtimeByChatId: Record<string, ChatRuntimeState>;
  queue: ChatQueueUpdatedEvent[];
  /** Non-destructive snapshot recovery warning surfaced by the renderer. */
  recoveryError?: string;
}

export interface ChatStateChangedEvent {
  schemaVersion: 1;
  /** Stable producer identity used for reconnect and duplicate-delivery dedupe. */
  eventId: string;
  occurredAt: string;
  projectId: string;
  worktreeId: string;
  baseRevision: number;
  revision: number;
  changes: ChatStateChange[];
}

/** A byte-range transcript result with optional run-level truncation evidence. */
export interface ChatTranscriptContentResponse extends ChatToolOutputResponse {
  /** Present only when the delegation run is known to have truncated output. */
  runTruncated?: true;
}

/** One raw byte range of a promoted chat visual; see `core.chat.visual.read`. */
export interface ChatVisualReadRequest extends ChatGetStateRequest {
  archivedContainerId?: string;
  standaloneHistory?: boolean;
  chatId: string;
  messageId: string;
  toolUseId: string;
  /** The full reference on the owning `tool_result` block. */
  reference: PersistedVisualReference;
  /** Raw byte offset, 0 to `reference.byteLength`. */
  offset: number;
  /** Raw bytes to read, 1 to 1,048,576. */
  limit: number;
}

export type ChatCommandRequest = ChatCommandEnvelope<ChatCommand>;

export type PreparedChatCreateTabResult =
  | {
      outcome: 'ready';
      command: Extract<ChatCommand, { type: 'chat.create_tab' }>;
      /** Host-only post-commit work, run only when the create applies. */
      onCommitted?: () => void;
    }
  | {
      outcome: 'rejected';
      reason: string;
    };

export interface ChatCommandExecutionOptions {
  /** Host-only: this caller cannot read the Persistent effort selection. */
  legacyCodexEffort?: true;
  canCommitCreate?: () => boolean;
  /**
   * Optional async guard re-run at the durable publication boundary for
   * `chat.create_tab` (for example verifying a remote one-window target is
   * still registered on the host). Returns a rejection reason to abort, or
   * null/undefined to allow commit.
   */
  verifyCanCommitCreate?: () => Promise<string | null | undefined>;
  canCommitSend?: () => boolean;
  /**
   * Host-only: a one-window controller's queue action acts only on a live
   * queued row, never a terminal's retained input (CAN-8532).
   */
  queueLiveRowsOnly?: true;
  /**
   * Host-only: a remote controller's pairing for a settings patch or model
   * change, checked again as the write publishes, so one that waited for
   * admission while the pairing went changes nothing (CAN-7868).
   */
  canCommitSettings?: () => boolean;
  /**
   * Host-only: the provider a remote caller's model change was decided on.
   * The change is refused if the saved chat moved to another provider
   * while it waited, so a confirmation never applies to a state it didn't
   * see, and a move to another provider waits for a running turn
   * (CAN-7868).
   */
  expectedProviderType?: AgentProviderType;
  /**
   * Host-only: a remote caller's model change that wasn't confirmed as a
   * provider switch. The write refuses it if the saved chat has started and
   * the change moves it to another provider, whatever the caller saw before
   * its wait for admission (CAN-7868).
   */
  requireProviderSwitchConfirmation?: true;
  /**
   * Host-only: resolves a new chat tab's host defaults for a fresh command ID
   * after receipt lookup, so retries replay the saved receipt without
   * re-seeding and refused creates write nothing before commit (CAN-7907).
   */
  prepareCreateTab?: (
    scope: { projectId: string; worktreeId: string },
    command: Extract<ChatCommand, { type: 'chat.create_tab' }>,
  ) => Promise<PreparedChatCreateTabResult>;
  portalSend?: RemoteControlChatSendIdentity;
  /**
   * Host-only: reports the queue's acceptance decision for a trusted agent
   * send, under the accepting command. Never on a portable receipt.
   */
  onAgentSendAccepted?: (acceptance: AgentSendAcceptanceFacts) => void;
  /**
   * Host-only: a trusted agent creation keeps the scope's active tab. The new
   * tab becomes active only when the scope has none.
   */
  preserveActiveTab?: true;
  /**
   * Host-only: a remote controller's bridge or a hosted controller sent this
   * command (CAN-7865). Its answer or dismissal of a secret or person-only
   * question is refused, and so is its Auto for a started chat Auto would
   * move to another provider (CAN-7868).
   */
  remoteController?: true;
  /**
   * Host-only: the remote controller is another desktop's one-window main
   * window (CAN-8569), not a separate window or web Remote Control.
   */
  oneWindowController?: true;
  /**
   * Host-only: this send or answer is another computer's input (CAN-8335).
   * The accepted message carries {@link ChatSendMessageRequest.remoteInput}.
   */
  remoteInput?: true;
  /** Host-only; see {@link ChatSendMessageRequest.remoteSenderLabel}. */
  remoteSenderLabel?: string;
  /**
   * Host-only (CAN-8548): the remote controller session that owns the queued
   * message edit holds this command takes. Another session can't edit or
   * release them, and they are released when the session ends.
   */
  remoteHoldOwner?: string;
  /**
   * Host-only (CAN-7947): a Run now pressed in this computer's window, the
   * only force that may release a held row. Set only by the
   * `chat:queue-force` handler for this computer's own window; no request,
   * command or core operation carries it.
   */
  releaseHold?: true;
}

/** Structural backend seam consumed by IPC and Portal transport adapters. */
export interface ChatStateCommandPort {
  getRemoteControlSendReceipt?(request: {
    projectId: string;
    worktreeId: string;
    commandId: string;
    identity: RemoteControlChatSendIdentity;
  }): Promise<RemoteControlChatSendReceiptProbe>;
  /**
   * The `<projectId>/<worktreeId>` of every Bot scope with a chat in a turn,
   * read in memory (CAN-9962). Absent on ports that hold no turn state.
   */
  workingBotScopes?(): string[];
  /** Read a durable command receipt without replaying the command's effects. */
  getCommandReceipt?(request: {
    projectId: string;
    worktreeId: string;
    commandId: string;
  }): Promise<PersistedCommandReceipt | null>;
  searchTranscript(
    request: ChatTranscriptSearchRequest,
    signal?: AbortSignal,
  ): Promise<ChatTranscriptSearchResult>;
  getState(request: ChatGetStateRequest): Promise<ChatStateSnapshot>;
  getTranscriptPage(
    request: ChatTranscriptPageRequest,
  ): Promise<TranscriptPage>;
  readToolOutput(
    request: ChatToolOutputRequest,
    signal?: AbortSignal,
  ): Promise<ChatToolOutputResponse>;
  /** A byte range of one stored body field; absent on hosts without it. */
  readTranscriptContent?(
    request: ChatTranscriptContentRequest,
    signal?: AbortSignal,
  ): Promise<ChatTranscriptContentResponse>;
  /** One page of a row's logical blocks; absent on hosts without it. */
  getTranscriptBlocks?(
    request: ChatTranscriptBlocksRequest,
    signal?: AbortSignal,
  ): Promise<ChatTranscriptBlocksPage>;
  readVisual(
    request: ChatVisualReadRequest,
    signal?: AbortSignal,
  ): Promise<ChatVisualReadResponse>;
  /**
   * The stored `attachmentPaths` of one committed user message of a live
   * chat (`attachmentPaths` absent when the scope has no such chat or
   * message), or `unavailable` when the scope is not loaded: the read never
   * loads, migrates or repairs a scope. Absent on hosts without it.
   */
  readMessageAttachmentPaths?(request: {
    projectId: string;
    worktreeId: string;
    chatId: string;
    messageId: string;
  }): Promise<
    | { readonly kind: 'read'; readonly attachmentPaths?: readonly string[] }
    | { readonly kind: 'unavailable' }
  >;
  command(
    request: ChatCommandRequest,
    options?: ChatCommandExecutionOptions,
  ): Promise<ChatCommandResult>;
  subscribe(listener: (event: ChatStateChangedEvent) => void): () => void;
}

// ---------------------------------------------------------------------------
// Plan mode types
// ---------------------------------------------------------------------------

export interface PlanExitRequestEvent {
  /** Reject completions from a turn superseded by a later user message. */
  turnUserMessageId?: string;
  requestId: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  toolInput: Record<string, unknown>;
  source?: AgentProviderType;
  reviewMode?: 'manual' | 'proposal';
  planId?: string;
  revisionNumber?: number;
  pendingSystemInstructions?: PendingSystemInstruction[];
}

export interface ChatModelChangeNotice {
  id: string;
  timestamp: number;
  text: string;
}

/**
 * Who created a task (BOTS-21). Set only from the trusted caller that
 * created it, never from an agent's input, and kept after the Bot stops
 * monitoring it, so it is also provenance.
 */
export type TaskCreator = { kind: 'bot'; botId: BotId };

/** Compact reference to a chat that contributes to a worktree badge. */
export interface WorktreeChatBadgeChatRef {
  chatId: string;
  title?: string;
  providerType?: AgentProviderType;
  /** Short last-agent-response snippet for the unread hover popover. */
  preview?: string;
  /** Set when the user marked the chat unread themselves. */
  markedUnread?: boolean;
}

// ---------------------------------------------------------------------------
// Cowork Work Entries
// ---------------------------------------------------------------------------

/**
 * Persisted registry row for one cowork Work Entry — a worktree-like
 * multi-chat container. Entries occupy the `worktreeId` slot everywhere a
 * code worktree does: chat tabs at `chats/{id}.json`, archives at
 * `chat-archives/{id}.json`, summaries at `summaries/{id}.json`, and runtime
 * state under `worktree-data/{id}/`. The backing working directory stays the
 * shared cowork root — entries are application-layer isolation only.
 */
export interface CoworkWorkEntryData {
  id: string;
  /** The Bot that created this Work Entry, when a Bot did (BOTS-21). */
  createdBy?: TaskCreator;
  /** User customization keeps an empty entry visible and prevents reuse. */
  hasUserChanges?: boolean;
  /** User pin within the owning cowork workspace's sidebar section. */
  pinned?: boolean;
  /** User rename override; display titles otherwise derive from the chats. */
  title?: string;
  createdAt: string;
  /** Durable activity watermark used by workspace Auto Delete. */
  lastTouchedAt?: string;
  /**
   * User-driven completion flag, mirroring `WorktreeData.status` for code
   * worktrees. Cowork has no PR-merge signal, so this is the only "finished"
   * marker an entry can carry; unset is equivalent to `'active'`.
   */
  status?: 'active' | 'done';
  /**
   * Compact projection of the entry's chat file. Main-side chat persistence
   * keeps this current so listing hundreds of entries never has to decode
   * every complete transcript. Absent on legacy rows and backfilled lazily.
   */
  summary?: CoworkWorkEntrySummary;
}

export interface CoworkWorkEntrySummary {
  version: 1;
  /** Nanosecond mtime of the chat-tabs file used to derive this projection. */
  sourceMtimeNs?: string;
  /** Derived title before applying the registry row's rename override. */
  title: string;
  lastMessageAt?: string;
  providerType?: AgentProviderType;
  chatCount: number;
  sharedRun?: SharedRunMetadata;
  unreadChats?: WorktreeChatBadgeChatRef[];
  /**
   * Compact per-chat projection used by desktop/Portal shell snapshots. This
   * deliberately excludes messages so startup never decodes every transcript.
   */
  chats: CoworkWorkEntryChatSummary[];
}

export interface CoworkWorkEntryChatSummary {
  claudeConnectorAvailability?: ClaudeConnectorAvailability;
  id: string;
  title: string;
  customTitle?: string;
  description?: string;
  createdAt: string;
  lastMessageAt: string;
  lastMessageRole?: 'user' | 'assistant';
  providerType?: AgentProviderType;
  executionHarness?: ModelHarness;
  model?: ChatModel;
  unread?: boolean;
  /**
   * The chat's normalized plugin selections, empty when nothing is selected.
   * Absent on summaries written before selections were projected.
   */
  pluginSelections?: ChatTabPluginSelections;
}

/**
 * Renderer-facing projection of {@link AppAdvisorWatcher}. The summary omits
 * fields the renderer should not consume (e.g. `dedupeKey`, `updatedAt`,
 * `createdByToolUseId`) and is the payload of both
 * {@link AppAdvisorApi.listWatchers} and {@link AppAdvisorApi.onWatchersChanged}.
 *
 * Renderer code should treat the visible status set as `active | delivery_failed`;
 * the `firing` and `fired` variants of {@link AppAdvisorWatcherStatus} are
 * filtered out by the backend before broadcast.
 *
 * `failureKind` is the only piece of {@link AppAdvisorWatcher}'s backend-only
 * failure state that crosses to the renderer, and it surfaces solely as a
 * status label (see the frontend plan): `delivery` → `Delivery failed`,
 * `source` → `Source unavailable`. The runtime state (`runtimeState`) never
 * crosses this boundary.
 */
export type ChatWatcherAvailability =
  | 'owner_boundary'
  | 'advisor_access_disabled'
  | 'migration_required'
  | 'runtime_unavailable';

export type ChatWatcherHeldOutcome = {
  outcome: 'held';
  reason: ChatWatcherAvailability;
};
