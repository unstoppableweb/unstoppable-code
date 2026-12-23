import { LEGACY_PERSISTENT_EFFORT_REFUSAL } from '../remote-control/host/persistent-effort-compatibility';
import { BRAND } from '@canopy/brand/current';
import { botModeHarnessRefusal } from './bot-mode-gate';
import { botTaskResultContextFrom } from '@canopy/core-runtime/node/bots/task-result-delivery';
import { readChatTabsFile } from '../lib/chat-tabs-reader';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { isDirectChatTurn } from '@canopy/desktop-shared/lib/input-request-kind';
import { agentProcessIdleTimeoutMinutes } from '@canopy/desktop-shared/lib/agent-idle-timeout';
import { assertOpenCodeSelectionAvailable } from '../opencode/selection';
import {
  recordPresentationTurn,
  resolveSendPresentationSource,
  clearPresentationTurn,
  capturePresentationTurn,
  presentationChatKey,
} from '@canopy/desktop-shared/node/lib/presentation-state';
import { browserHandoffs } from '../browser/browser-handoffs';
import { assertCopilotModelAvailable } from '../copilot/connection';
import { isCopilotRuntimeAvailable } from '../copilot/runtime-availability';
import { getChatQueueService } from '../services/chat-queue-service';
import type { ChatQueueRevivalLease } from '../services/chat-queue-service';
import {
  activatePendingTurnRoute,
  discardPendingTurnRoute,
  getLiveRoutedSession,
  getOrCreateRoutedSession,
  getTurnRootAcceptance,
  isOwnedDelegationEvent,
  parkBehindWake,
} from '@canopy/core-runtime/node/agent/session';
import { windowAgentInterfacePort } from '../agent-host-adapters/window-agent-interface-port';
import { resolveFreshPinHarness } from '../models/fresh-pin-harness';
import {
  beginChatTurnRun,
  deferredReloadEventNamespace,
  type ChatTurnRunHandle,
} from '../agent-runs/turn-runs';
import { chatTurnApprovalRevision } from '../agent-runs/turn-approval-revision';
import type { AgentSessionOptions } from '@canopy/core-runtime/node/agent/session';
import type { BrowserWindow } from 'electron';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  GLOBAL_INSTRUCTIONS_SNAPSHOT_EVENT_TYPE,
  IPC_CHANNELS,
  getModelSource,
  getProviderForModel,
  resolveModelAlias,
  resolveProviderModelConfig,
  type AgentProviderType,
  type ApprovalMode,
  type ChatModel,
  type ChatSendMessageRequest,
  type ChatSendMessageDisposition,
  type AgentTranscriptInjectedPrompt,
  type PersistedChatMessage,
} from '@canopy/desktop-shared/types';
import {
  resolveAiCreditsScopeOwner,
  resolveSessionWorkOwner,
} from '../agents/work-owner';
import { assertTurnModelGatewayRoute } from '../lib/model-gateway-turn';
import { codexServiceTierForModelConfig } from '@canopy/execution-engine/lib/codex-model-config';
import { assertPersistentPromptDispatch } from '../model-routing/codex-persistent-prompt';
import { applyAgentSessionCodexSpeed } from '@canopy/execution-engine/lib/codex-speed';
import {
  admittedQuickTurnModel,
  applyQuickTurnModel,
  applyQuickTurnThinking,
  quickTurnModelConfig,
} from '../lib/quick-turn-model-config';
import { turnSessionApprovalRules } from '@canopy/desktop-shared/lib/send-approval-narrowing';
import {
  appendUserOverallPreferencesBlock,
  buildUserOverallPreferencesBlock,
} from '@canopy/execution-engine/lib/global-instructions';
import { validateId } from '../lib/validation';
import { buildSubmittedMessageText } from '../lib/chat-submitted-message';
import { recordChatEventDropped } from '../lib/chat-event-drop-diagnostics';
import { readPreferencesFile } from '../lib/preferences-store';
import { isCursorRuntimeAvailable } from '../cursor/runtime-availability';
import { resolveLaneSubstitutedProviderType } from '../lib/lane-substituted-provider';
import { claudeContinuationSession } from '../lib/claude-fork-continuation';
import { scheduleChatSummary } from '../lib/worktree-chat-turn';
import {
  destroySession,
  restrictSessionApprovalRules,
  getActiveSessionInfos,
  getSessionGlobalInstructionsSnapshot,
  shouldRecreateSessionOnNextTurn,
  isSessionAccountProxyRouted,
  isSessionAiCreditsRouted,
  type AgentSession,
} from '@canopy/core-runtime/node/agent/session';
import { captureTypedSteerTurnModelConfig } from '@canopy/core-runtime/node/agent/session';
import { sendToWindowDetailed } from '../lib/window-send';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import {
  getChatTurnAuditStatus,
  isRootTerminalChatEventData,
  isRecord,
  isTerminalChatEventData,
  readCodexRootThreadId,
} from '@canopy/desktop-shared/node/lib/chat-turn-audit';
import {
  buildAppAdvisorUserPromptEvent,
  retryableAcceptance,
} from '../lib/chat-trusted-user-prompt';
import { describeChatEventData } from '@canopy/desktop-shared/node/lib/chat-event-description';
import { getResourceMonitorService } from '../resource-monitor';
import { createAppAdvisorToolRuntime } from './runtime';
import type { AppAdvisorToolRuntimeSurfaces } from './runtime';
import { messagingTurnGuidanceFor } from './messaging-turn-guidance';
import {
  orchestratorTypedSteerAdmission,
  readBotRecordRevision,
  readOrchestratorSessionFlags,
} from './typed-steer-admission';
import { orchestratorPrompts } from './system-prompt-lazy';
import { SLACK_AMBIENT_UNAVAILABLE_REFUSAL } from '@canopy/protocol/remote-control/channels';
import {
  isSlackAmbientMessageId,
  recordOrchestratorTurn,
} from './ambient-turn-policy';
import { chatAddressPrompt } from '@canopy/desktop-shared/lib/chat-address-prompt';
import { isBotProjectId, type BotId } from '@canopy/protocol/chat-targets';
import {
  APP_ADVISOR_TOOL_REGISTRY,
  isAppAdvisorBotChatToolKey,
  isAppAdvisorDecisionToolKey,
  isAppAdvisorWorkToolKey,
} from '@canopy/desktop-shared/lib/app-advisor-tools';
import { isBotModesEnabled } from '../bots/bot-modes-rollout';
import { isBotWorkEnabled } from '../bots/bot-work-rollout';
import {
  readTabHoldsEgress,
  requestHoldsEgress,
} from '../bots/bot-mode-origins';
import { BOT_WORK_PROMPT } from '../bots/work-prompt';
import { stampQuietCheckIn } from '../bots/quiet-check-in';
import { recordBotCheckInTurnEnd } from '../bots/work-telemetry';
import { notifyBotWorkWritten } from '../bots/registry-change-events';
import { BOT_CHECK_IN_NOTICE_KIND } from '@canopy/core-runtime/node/bots/work-check-ins';
import {
  readBotQuietTurnStamp,
  readBotSilentTurnStamp,
} from '@canopy/agent-transcript/lib/bot-silence';
import { beginBotWorkTurn, takeBotWorkTurnReported } from '../bots/work-turns';
import { isBotsExperimentEnabled } from '../bots/gate';
import { botMemoryPromptFor } from '../bots/memory-prompt';
import {
  bindBotChatMemorySession,
  botChatTurnGetsMemoryBlock,
  endBotChatTurn,
  prepareBotChatMemorySession,
  recordBotChatDispatchOrigin,
} from '../bots/memory-session';
import { composeSubmittedText } from '../memory/memory-context';
import { stableHash } from '@canopy/desktop-shared/lib/stable-hash';
import { resolveAgentModelRuntime } from '../agents/agent-model-runtime';
import { deferredToolsReloadCoordinator } from '../deferred-tools/reload-coordinator';
import { resolveWorkEntryForChat } from '../lib/cowork-work-entries';
import { isTerminalRuntimeChatEvent } from '../services/chat-transcript-projector';
import { resolveAgentAttachmentsDir } from '../lib/agent-attachments';
import { guardBotEntry } from '../bots/bot-entry-guard';
import {
  assertBotTurnHomeAvailable,
  ensureBotTurnHome,
} from '../bots/bot-home';
import { readBotTurnPluginSelections } from '../bots/bot-settings';
import { resolveBotChatStartSelection } from '../agents/agent-default-model';
import { assertBotChatScope } from '../bots/bot-chat-scope';
import {
  resolveBotTurnIdentity,
  withBotIdentityTurnBlock,
} from '../bots/identity-block';
import { stampBotSilentTurn } from '../bots/silent-turn';
import {
  commitGlobalInstructionsSnapshot,
  globalInstructionsSnapshotSaveFailed,
} from '../services/chat-instructions-snapshot';
import { getChatStateService } from '../services/chat-state-service';
import { buildUserMessage } from '../services/chat-user-prompt-record';
import type {
  CanonicalChatAddress,
  ChatWatcherEvidence,
} from '@canopy/desktop-shared/lib/chat-watcher-contracts';
import {
  captureChatWatcherEvidence,
  getCanonicalChatTerminalDisposition,
  getCanonicalInputAcceptedAt,
  hasCanonicalTurnVisibleOutput,
  resolveCanonicalChatAddress,
} from '../services/active-chat-input';
import { getAppAdvisorWatcherService } from './watchers';
import {
  assertChatPairingAuthorized,
  ChatSendAuthorizationRevokedError,
  ChatSendPromptWithdrawnError,
  consumeDispatchAuthorization,
  handOffWithPairingCheck,
  pairingCheckAtPublish,
  wakeParkingOutcome,
  type AuthorizedChatDispatch,
  type ChatPairingCheck,
  type ChatSendBeforeCommitCheck,
} from '../services/chat-dispatch-authorization';
import { reservePromptBindingSlot } from '../services/chat-turn-binding-slots';
import {
  classifyProviderRunEvent,
  copyProviderRunProvenance,
  getProviderRunDescriptor,
} from '@canopy/desktop-shared/node/lib/provider-run-reconciliation';
import {
  claudeForkSessionIdFromInit,
  consumePersistedClaudeForkSessionMarker,
} from '../lib/claude-fork-session-marker';
import { logMainProcessError } from '../lib/main-process-logging';
import { setLiveApprovalMode } from '../approvals/live-approval-modes';
import { resolveChatTurnApprovalAuthority } from '../lib/chat-turn-approval-authority';
import {
  readPersistedChatDispatchMetadata,
  type PersistedChatDispatchMetadata,
} from '../lib/chat-tabs-reader';

/**
 * Visible turns started per chat (sends and starting pickups), so a delayed
 * synthetic cancel can tell a newer turn began before it projected a frame.
 */
const remoteControlTurnEpochs = new Map<string, number>();

type AdvisorChatObservation = {
  address: CanonicalChatAddress;
  evidence: ChatWatcherEvidence;
  sourceInputId: string;
  sourceInputAcceptedAt: string;
};

// A deferred reload shares the accepted input's evidence, not the account
// state at continuation dispatch. This is runtime correlation, not start state;
// the durable Pending/FiredAt metadata remains the sole first-start authority.
const advisorChatObservations = new Map<string, AdvisorChatObservation>();

async function captureAdvisorChatObservation(
  request: ChatSendMessageRequest,
  sourceInputId: string,
  originalAcceptedAt?: string,
): Promise<AdvisorChatObservation | undefined> {
  try {
    const address = await resolveCanonicalChatAddress(request);
    if (!address) return undefined;
    const evidence = await captureChatWatcherEvidence(address);
    const sourceInputAcceptedAt =
      (await getCanonicalInputAcceptedAt(request, sourceInputId)) ??
      originalAcceptedAt;
    if (!sourceInputAcceptedAt) return undefined;
    return {
      address,
      evidence,
      sourceInputId,
      sourceInputAcceptedAt,
    };
  } catch (error) {
    logMainProcessError(
      'Failed to capture App Advisor lifecycle evidence',
      error,
    );
    return undefined;
  }
}

function bumpRemoteControlTurnEpoch(chatId: string): void {
  remoteControlTurnEpochs.set(
    chatId,
    (remoteControlTurnEpochs.get(chatId) ?? 0) + 1,
  );
}

type AppAdvisorChatDispatchRequest = ChatSendMessageRequest & {
  /**
   * Host-owned namespace for the provider events emitted by a deferred-tools
   * continuation. The continuation intentionally reuses the visible turn's
   * user-message id, so its provider events need another idempotency segment.
   */
  deferredToolsReloadRequestId?: string;
};

function sendAppAdvisorChatEvent(
  getMainWindow: () => BrowserWindow | null,
  getAppAdvisorWindow: () => BrowserWindow | null,
  projectId: string,
  worktreeId: string,
  chatId: string,
  data: unknown,
  context?: {
    providerType?: AgentProviderType;
    model?: ChatModel;
  },
): void {
  const payload = {
    projectId,
    worktreeId,
    chatId,
    data,
  };
  const mainDelivery = sendToWindowDetailed(
    getMainWindow(),
    IPC_CHANNELS.chatEvent,
    payload,
  );
  const appAdvisorDelivery = sendToWindowDetailed(
    getAppAdvisorWindow(),
    IPC_CHANNELS.chatEvent,
    payload,
  );
  if (!mainDelivery.delivered && !appAdvisorDelivery.delivered) {
    getExecutionObservabilityIngest().recordSessionDiagnostic({
      version: 1,
      timestamp: new Date().toISOString(),
      kind: 'chat_event_undelivered',
      sessionKey: `${projectId}/${worktreeId}/${chatId}`,
      projectId,
      worktreeId,
      chatId,
      providerType: context?.providerType ?? 'unknown',
      ...(context?.model ? { model: context.model } : {}),
      eventType: describeChatEventData(data, { includePhaseEvents: true }),
      terminal: isTerminalChatEventData(data),
      sendFailureReason: mainDelivery.reason,
    });
  }
}

async function resolveAppAdvisorCwd(botId: BotId): Promise<string> {
  // App Advisor is a global assistant that operates the app through tools and
  // actions (each scoped by explicit projectId/worktreeId), not through its
  // process cwd. Pointing the agent's cwd at whatever worktree happens to be
  // selected in the main window leaked that worktree's files/CLAUDE.md/git
  // context into every global session and made sessions non-deterministic.
  // Always run from the Bot's own home, whose AGENTS.md / CLAUDE.md pair is
  // the instructions every harness reads (BOTS-03): the Orchestrator home
  // for the default Bot.
  return ensureBotTurnHome(botId);
}

type DeferredToolsReloadMetadata = NonNullable<
  AgentTranscriptInjectedPrompt['deferredToolsReload']
>;

function buildDeferredToolsReloadMetadata(
  enabledResources: NonNullable<
    ChatSendMessageRequest['deferredToolsReloadEnabledResources']
  >,
): DeferredToolsReloadMetadata {
  return {
    enabledResources: enabledResources.map((resource) => ({
      ref: resource.ref,
      kind: resource.kind,
      name: resource.name,
      ...(resource.sourceLabel ? { sourceLabel: resource.sourceLabel } : {}),
    })),
  };
}

/** Mirrors the worktree builder in services/chat-service.ts. */
function buildPersistedAppAdvisorUserMessage(
  request: ChatSendMessageRequest,
  timestamp: number,
  handoffPending: boolean,
): PersistedChatMessage {
  // The same record every other writer stores for this request (CAN-8459).
  return {
    ...buildUserMessage(request, timestamp),
    ...(handoffPending ? { handoffPending: true as const } : {}),
  };
}

export async function dispatchAppAdvisorChatMessage(
  request: AppAdvisorChatDispatchRequest,
  options: {
    getMainWindow: () => BrowserWindow | null;
    getAppAdvisorWindow: () => BrowserWindow | null;
    toolSurfaces: AppAdvisorToolRuntimeSurfaces;
    /** Trusted host signal; never part of the portable request. */
    onTurnAccepted?: () => void;
    /** Host-only queue admission capability, consumed before any start effect. */
    authorization?: AuthorizedChatDispatch;
    admissionSignal?: AbortSignal;
    /**
     * A remote sender's live pairing check (CAN-7877): the chat, the prompt
     * and the provider handoff each happen only while it holds.
     */
    canCommit?: ChatPairingCheck;
    /** Local source commit guard (for example an automation rollback hold). */
    beforeCommit?: ChatSendBeforeCommitCheck;
  },
): Promise<ChatSendMessageDisposition> {
  // Every Bot dispatches through the Orchestrator chat runtime. A custom Bot
  // must be active with the `bots` experiment on and a link-free folder
  // before any turn read; its home is scaffolded (a write) only after the
  // dispatch is validated and authorized.
  if (!isBotProjectId(request.projectId)) {
    throw new Error('App Advisor chat must use a Bot project id.');
  }
  const turnBotId = await assertBotTurnHomeAvailable(request.projectId);
  // Before the chat scope check and every other read of the Bot: a typed
  // steer may join this turn only while the record is unchanged (CAN-10288).
  const botRecordRevision = await readBotRecordRevision(turnBotId);
  if (request.worktreeId === APP_ADVISOR_WORKTREE_ID) {
    throw new Error('App Advisor legacy global chats are read-only.');
  }

  validateId(request.worktreeId, 'worktreeId');
  validateId(request.chatId, 'chatId');
  validateId(request.userMessageId, 'userMessageId');
  if (request.contextProjectId !== undefined) {
    validateId(request.contextProjectId, 'contextProjectId');
    if (isBotProjectId(request.contextProjectId))
      throw new Error(
        'A message project context must be a project, not a Bot.',
      );
  }

  const presentationOrigin = {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    chatTabId: request.chatId,
  };
  const handoffsAtSend = browserHandoffs.captureOrigin(presentationOrigin);
  const continuingTurn = capturePresentationTurn(presentationOrigin);
  const presentationSource = request.deferredToolsReloadRequestId
    ? continuingTurn?.turnId === request.userMessageId
      ? continuingTurn.source
      : undefined
    : resolveSendPresentationSource(request.projectId, request, 'user');
  // A Work Entry of this Bot, or a custom Bot's Primary scope naming its
  // current Primary chat (CAN-7400 F2); never another scope.
  await assertBotChatScope(request, 'send');
  // A Stop or newer dispatch since admission makes this attempt stale.
  consumeDispatchAuthorization(options.authorization, {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    chatId: request.chatId,
    userMessageId: request.userMessageId,
  });
  // The turn's origin for Bot memory admission (R8-D02): only a message the
  // chat IPC marked as typed in this computer's own window counts as the
  // person's. Each new turn records its own; a deferred-tools reload
  // continues the same turn and keeps its origin.
  if (!request.deferredToolsReloadRequestId)
    recordBotChatDispatchOrigin(request);
  // CAN-9801: whether this turn answers someone else's Slack message, read
  // from its message ID, recorded before the provider sees the message so
  // the tool gates hold it. A reload of the same turn keeps its ID; a resume
  // never makes an ambient chat unrestricted.
  const ambientTurn = isSlackAmbientMessageId(request.userMessageId);
  recordOrchestratorTurn(
    {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      chatId: request.chatId,
    },
    request.userMessageId,
    {
      resumes:
        request.autoResume !== undefined ||
        request.deferredToolsReloadRequestId !== undefined,
    },
  );
  const resourceGuard =
    await getResourceMonitorService().reserveChatTurnStart();
  let advisorTurnRun: ChatTurnRunHandle | undefined;
  // Set once this send opens its observability chat turn.
  let observedTurnStarted = false;
  let preparedAgain = false;
  try {
    const deferredToolsReloadEnabledResources =
      request.deferredToolsReloadEnabledResources;
    const preferences = await readPreferencesFile();
    // Before anything shapes the session: a typed steer may join this turn
    // only while these still hold (CAN-8542).
    const sessionFlagsAtStart = readOrchestratorSessionFlags();
    const persistedDispatchMetadata = await readPersistedChatDispatchMetadata(
      request.projectId,
      request.worktreeId,
      request.chatId,
    ).catch(
      (): PersistedChatDispatchMetadata =>
        ({}) satisfies PersistedChatDispatchMetadata,
    );
    const persistedModel =
      request.model === undefined &&
      request.providerType === undefined &&
      persistedDispatchMetadata.model !== undefined
        ? persistedDispatchMetadata.model
        : undefined;
    // A chat that names no model starts on the Default Bot model with the
    // `bots` experiment on (BOTS-03); with it off, on the Orchestrator's
    // model exactly as before.
    const botStart =
      request.model === undefined &&
      persistedModel === undefined &&
      isBotsExperimentEnabled()
        ? await resolveBotChatStartSelection(preferences, request.projectId)
        : undefined;
    const selectedModel =
      request.model ??
      persistedModel ??
      botStart?.model ??
      preferences.appAdvisorModel;
    const laneSubstitutedProviderType = resolveLaneSubstitutedProviderType({
      explicitModel: request.model ?? persistedModel,
      requestedProviderType: request.providerType,
      selectedModel,
    });
    const selectedProviderType =
      laneSubstitutedProviderType ??
      (persistedModel !== undefined
        ? (persistedDispatchMetadata.providerType ??
          getProviderForModel(persistedModel))
        : undefined) ??
      request.providerType ??
      getProviderForModel(selectedModel);

    const thinkingLevel =
      request.thinkingLevel ??
      (persistedModel !== undefined
        ? persistedDispatchMetadata.thinkingLevel
        : undefined) ??
      botStart?.thinkingLevel ??
      preferences.appAdvisorThinkingLevel;
    // A custom Bot's own plugins (its `settings.json`); the default Bot's
    // stay `appAdvisorPluginSelections`.
    const selectedPluginSelections =
      request.pluginSelections ??
      (await readBotTurnPluginSelections(turnBotId, preferences));
    let activeSession = getActiveSessionInfos(
      request.projectId,
      request.worktreeId,
    ).find(({ chatId }) => chatId === request.chatId);
    const switchesActiveSessionProvider =
      activeSession !== undefined &&
      selectedProviderType !== undefined &&
      activeSession.providerType !== selectedProviderType;
    // A Cursor turn runs on the managed runtime; fail before any chat state
    // is written or a live session of another provider is torn down,
    // matching the worktree chat IPC and Home composer guards.
    if (
      selectedProviderType === 'cursor' &&
      !(await isCursorRuntimeAvailable())
    ) {
      throw new Error(
        'Connect Cursor in Settings to send with Cursor, or choose another model.',
      );
    }
    if (
      selectedProviderType === 'copilot' &&
      !(await isCopilotRuntimeAvailable())
    )
      throw new Error('Connect Copilot in Settings.');
    if (selectedProviderType === 'opencode')
      await assertOpenCodeSelectionAvailable({
        model: selectedModel,
        session: request,
      });
    if (selectedProviderType === 'copilot')
      await assertCopilotModelAvailable(selectedModel);
    // Before anything is saved or any session is torn down, including a
    // provider switch, so the composer keeps the draft (CAN-6701). The
    // session gate re-checks after saving.
    await assertTurnModelGatewayRoute(
      selectedModel,
      selectedProviderType,
      () =>
        resolveAiCreditsScopeOwner({
          kind: 'work',
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          chatId: request.chatId,
        }),
      'before-save',
      { deferToPolicy: true },
    );
    if (switchesActiveSessionProvider) {
      await destroySession(
        request.projectId,
        request.worktreeId,
        request.chatId,
      );
      activeSession = undefined;
    }
    // Hydration may replace a cold default before the first turn. Its old
    // persisted harness is not a conversation lock or an explicit user choice.
    const freshModelHarness =
      request.model !== undefined &&
      !activeSession &&
      persistedDispatchMetadata.hasConversation === false &&
      persistedDispatchMetadata.executionHarnessExplicitlyChosen !== true
        ? resolveFreshPinHarness(selectedModel, { intent: 'app-advisor' })
        : undefined;
    const authoritativeExecutionHarness =
      freshModelHarness ??
      // A cross-lane substitution invalidates every remembered harness: the
      // model that will actually run is the substituted one.
      (laneSubstitutedProviderType
        ? resolveFreshPinHarness(selectedModel, { intent: 'app-advisor' })
        : undefined) ??
      (persistedModel !== undefined
        ? (persistedDispatchMetadata.executionHarness ??
          resolveFreshPinHarness(persistedModel, { intent: 'app-advisor' }))
        : undefined) ??
      activeSession?.executionHarness ??
      persistedDispatchMetadata.executionHarness ??
      (persistedDispatchMetadata.model
        ? resolveFreshPinHarness(persistedDispatchMetadata.model, {
            intent: 'app-advisor',
          })
        : undefined) ??
      resolveFreshPinHarness(selectedModel, { intent: 'app-advisor' }) ??
      (selectedProviderType === 'codex' ? 'codex' : 'claude');
    // Only Claude routes every tool through the ambient gates (CAN-9801);
    // any other harness refuses the turn before anything runs. The chat was
    // already recorded as ambient above, on purpose: it stays restricted
    // until the owner's next ordinary turn, so keep this check after that
    // record.
    if (ambientTurn && authoritativeExecutionHarness !== 'claude') {
      throw new Error(SLACK_AMBIENT_UNAVAILABLE_REFUSAL);
    }
    // Bot modes (CAN-10155): Claude, Cursor, Copilot and OpenCode
    // (CAN-10173) check each tool call against the Bot's mode, so a Bot turn
    // on another harness runs only on Autopilot, and only when every Bot the
    // request carries is on it (CAN-10162).
    const harnessRefusal = await botModeHarnessRefusal(
      request,
      authoritativeExecutionHarness,
      // A Bot chat's own send (CAN-10162 C4).
      { chatTurn: true },
    );
    if (harnessRefusal !== null) throw new Error(harnessRefusal);
    if (
      request.executionHarness !== undefined &&
      request.executionHarness !== authoritativeExecutionHarness &&
      // Callers forward the tab's persisted harness, so a substituted turn
      // arrives holding the OLD lane's harness.
      laneSubstitutedProviderType === undefined
    ) {
      throw new Error(
        'App Advisor execution harness does not match host-owned routing',
      );
    }
    // A messaging channel tab's turn adds that channel's guidance between the
    // base prompt and the address (CAN-7608 for Slack, unchanged; CAN-9004
    // for every other channel); Global Instructions still come last.
    const slackTurnGuidance = await messagingTurnGuidanceFor(
      request.projectId,
      request.worktreeId,
      request.chatId,
    );
    // BOTS-25 phase 02c: a session keeps the memory tools and prompt it
    // started with. A new provider session captures the `bots` experiment
    // now; a live one keeps its record, and the same session resumed after
    // an app restart gets its stored record back while the experiment is on
    // (R7-D02). A harness without the memory tools (Copilot, OpenCode,
    // Cursor, Google) gets none of them.
    const startsNewProviderSession =
      (request.sdkSessionId === undefined ||
        laneSubstitutedProviderType !== undefined ||
        switchesActiveSessionProvider) &&
      !request.deferredToolsReloadRequestId;
    const botMemorySession = await prepareBotChatMemorySession({
      projectId: request.projectId,
      chatId: request.chatId,
      startsNewSession: startsNewProviderSession,
      sdkSessionId: request.sdkSessionId,
      experimentOn: isBotsExperimentEnabled(),
      memoryOn: preferences.localMemoryEnabled,
      // Only the Claude and Codex harnesses register the memory tools; the
      // paragraph, the block and the tools all follow this one record.
      executionHarness: authoritativeExecutionHarness,
    });
    const botMemoryPrompt = botMemoryPromptFor(botMemorySession);
    // Bot work: TrackWork, ListWork and Suggest, the work paragraph and the
    // open work lines ride on the Bot chat session's tools and the Bot work
    // switch, as RecordDecision does. A restricted Slack turn gets none: a
    // teammate's words must not write to the person's list or read it. Nor
    // does a turn in a tab a Gmail event reached (CAN-10502): anyone can send
    // email, and the gate already holds the three tools there, so the
    // paragraph and the person's open work stay out of it too.
    const botWorkTools =
      botMemorySession.tools &&
      isBotWorkEnabled() &&
      !ambientTurn &&
      !requestHoldsEgress(request) &&
      !(await readTabHoldsEgress({
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
      }));
    // With the `bots` experiment on, every Bot (the default one included)
    // gets the shared Bot rules after the base prompt and a generated
    // identity block at the start of each turn's message (BOTS-05). Off, the
    // prompt and the message are exactly as before (N1).
    // An ambient Slack turn gets no Bot mode lines: its own read-only
    // guidance decides (CAN-10153).
    const botIdentity = await resolveBotTurnIdentity(turnBotId, {
      ambientTurn,
      workTools: botWorkTools,
      ...(request.contextProjectId === undefined
        ? {}
        : { contextProjectId: request.contextProjectId }),
    });
    const appAdvisorSystemPrompt = [
      orchestratorPrompts().APP_ADVISOR_SYSTEM_PROMPT,
      ...(botIdentity === null ? [] : [botIdentity.systemPrompt]),
      ...(slackTurnGuidance === null ? [] : [slackTurnGuidance]),
      ...(botMemoryPrompt === null ? [] : [botMemoryPrompt]),
      ...(botWorkTools ? [BOT_WORK_PROMPT] : []),
      chatAddressPrompt({
        botId: turnBotId,
        taskId: request.worktreeId,
        chatId: request.chatId,
      }),
    ].join('\n\n');
    const runtime = await resolveAgentModelRuntime({
      projectId: request.projectId,
      model: selectedModel,
      systemPromptAppend: appAdvisorSystemPrompt,
      pluginSelections: selectedPluginSelections,
      providerType: selectedProviderType,
      executionHarness: authoritativeExecutionHarness,
    });
    const model = runtime.runtimeModel;
    const providerType = runtime.providerType;
    const executionHarness = authoritativeExecutionHarness;
    // Copilot and OpenCode reload after a native tool-result receipt.
    // Cursor does not yet provide that boundary.
    const deferredToolsAllowed =
      executionHarness !== 'cursor' &&
      (request.deferredToolsAllowed ??
        persistedDispatchMetadata.deferredToolsAllowed) !== false;
    const pluginSelections =
      runtime.pluginSelections ?? selectedPluginSelections;
    // Global Instructions (Instructions settings) — resolved per session context
    // into a "User Overall Preferences" block appended after the App Advisor
    // system prompt (and any Agent instructions). Reaches the provider only
    // when a session is created, never an already-live one.
    const chatGlobalInstructions = preferences.globalInstructions?.chats;
    const currentGlobalInstructionsBlock = chatGlobalInstructions
      ? buildUserOverallPreferencesBlock(chatGlobalInstructions, {
          harness: providerType,
          model: resolveModelAlias(model ?? ''),
          workspaceType: 'app-advisor',
        })
      : '';
    const resumingProviderSession =
      request.sdkSessionId !== undefined &&
      laneSubstitutedProviderType === undefined &&
      !switchesActiveSessionProvider;
    const globalInstructionsBlock = resumingProviderSession
      ? (request.globalInstructionsSnapshot ??
        getSessionGlobalInstructionsSnapshot(
          request.projectId,
          request.worktreeId,
          request.chatId,
        ) ??
        '')
      : currentGlobalInstructionsBlock;
    const systemPromptAppend =
      appendUserOverallPreferencesBlock(
        runtime.systemPromptAppend ?? appAdvisorSystemPrompt,
        globalInstructionsBlock,
      ) ?? appAdvisorSystemPrompt;
    const observedSystemPromptAppend = systemPromptAppend;
    const cwd = await resolveAppAdvisorCwd(turnBotId);
    const attachmentBaseDir = resolveAgentAttachmentsDir(
      request.projectId,
      request.worktreeId,
    );
    // A custom Bot's attachments sit in its own home (CAN-7410).
    await guardBotEntry(request.projectId, [attachmentBaseDir]);
    const visibleSubmittedText = buildSubmittedMessageText({
      text: request.text,
      fileReferences: request.fileReferences,
      attachmentPaths: request.attachmentPaths,
      attachmentPromptContexts: request.attachmentPromptContexts,
      attachmentBaseDir,
      cwd,
      inputMode: request.inputMode,
      pendingSystemInstructions: request.pendingSystemInstructions,
    });
    // The Bot-first memory block, only in a session that started with the
    // memory tools and only on a turn the person at this computer started,
    // the same rule as the tools (R8-D02); resolved once at turn admission
    // (BOTS-25 phase 02c).
    const botMemory =
      !ambientTurn &&
      botMemorySession.tools &&
      botChatTurnGetsMemoryBlock({
        projectId: request.projectId,
        chatId: request.chatId,
      })
        ? await import('../memory/local/prepare')
            .then(({ prepareBotMemoryContext }) =>
              prepareBotMemoryContext({
                userText: request.text,
                projectId: request.projectId,
                worktreeId: request.worktreeId,
              }),
            )
            .catch(() => null)
        : null;
    // CAN-8875: task results posted into this chat since the Bot's last
    // reply (no Bot turn ran for them) reach the Bot with this turn.
    const taskResultContext = await readChatTabsFile(
      request.projectId,
      request.worktreeId,
      { chatIds: [request.chatId], pageOnly: true },
    )
      .then((tabs) => {
        const tab = tabs.tabs.find(
          (candidate) => candidate.id === request.chatId,
        );
        return tab
          ? botTaskResultContextFrom(
              tab.messages,
              request.userMessageId,
              BRAND.displayName,
            )
          : null;
      })
      .catch(() => null);
    // An ambient turn's own guidance comes first, from this computer: the
    // message's note is the web's, and its text is someone else's.
    const hiddenContextText =
      [
        ambientTurn ? orchestratorPrompts().SLACK_AMBIENT_TURN_GUIDANCE : null,
        taskResultContext,
        request.hiddenContext?.text,
      ]
        .filter(
          (value): value is string =>
            typeof value === 'string' && value.length > 0,
        )
        .join('\n\n') || undefined;
    // The Bot identity block leads the turn's message (BOTS-05); the hidden
    // context and the memory block follow it, then the person's text.
    const providerSubmittedText = withBotIdentityTurnBlock(
      botMemory
        ? composeSubmittedText(
            visibleSubmittedText,
            hiddenContextText,
            botMemory.renderedBlock,
          )
        : hiddenContextText
          ? [hiddenContextText, '', visibleSubmittedText].join('\n')
          : visibleSubmittedText,
      botIdentity,
    );

    if (
      shouldRecreateSessionOnNextTurn(
        request.projectId,
        request.worktreeId,
        request.chatId,
      )
    ) {
      await destroySession(
        request.projectId,
        request.worktreeId,
        request.chatId,
      );
    }

    // Read before the approval below: a change from here to begin moves it,
    // and the turn then carries no launch (CAN-6995).
    const approvalRevision = chatTurnApprovalRevision(request);
    const turnApproval = await resolveChatTurnApprovalAuthority(request);
    let toolApprovalMode = turnApproval.approvalMode;
    const toolApprovalContext = {
      providerType,
      get approvalMode(): ApprovalMode {
        // Warm sessions retain this runtime, not the next dispatch's context.
        return session?.getAppliedApprovalMode?.() ?? toolApprovalMode;
      },
      sessionApprovalRules: turnApproval.sessionApprovalRules,
      pluginSelections,
      deferredToolsAllowed,
    };
    const appAdvisorRuntime = createAppAdvisorToolRuntime(
      options.toolSurfaces,
      {
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
      },
      toolApprovalContext,
    );
    const toolProfileHash = stableHash({
      mode: 'app-advisor',
      approvalMode: turnApproval.approvalMode,
      providerType,
      model,
      thinkingLevel,
      pluginSelections,
      deferredToolsAllowed,
      codexMultiAgentEnabled: preferences.codexMultiAgentAppAdvisorEnabled,
      codexMaxConcurrentSubagents: preferences.codexMaxConcurrentSubagents,
      // The memory tools are left out so every session's hash is the same
      // as before BOTS-25 phase 02c; a session's memory tools come from its
      // start-time record instead. RunCheck counts only while the Bot modes
      // switch is on, so turning it on starts sessions that list it.
      tools: Object.values(APP_ADVISOR_TOOL_REGISTRY)
        .filter(
          (tool) =>
            !isAppAdvisorBotChatToolKey(tool.canonicalKey) &&
            !isAppAdvisorDecisionToolKey(tool.canonicalKey) &&
            !isAppAdvisorWorkToolKey(tool.canonicalKey) &&
            (tool.canonicalKey !== 'run_check' || isBotModesEnabled()),
        )
        .map((tool) => ({
          key: tool.canonicalKey,
          claude: tool.claudeToolName,
          codex: tool.codexToolName,
        })),
    });
    const chatModelConfig = resolveProviderModelConfig(
      executionHarness,
      {
        thinkingLevel,
        modelConfig:
          request.modelConfig ??
          (persistedModel !== undefined
            ? persistedDispatchMetadata.modelConfig
            : undefined),
      },
      preferences.providerModelConfigDefaults,
    );
    if (chatModelConfig.thinkingLevel === 'persistent') {
      if (request.legacyCodexEffort)
        throw new Error(LEGACY_PERSISTENT_EFFORT_REFUSAL);
      if (request.modelSelectionMode === 'auto' || !model)
        throw new Error('Choose a specific Codex model to use Persistent.');
    }
    // A quick turn (voice mode's lookups) caps this turn only: the chat and
    // its session keep the chat's own settings.
    const modelConfig =
      request.quickTurn === true
        ? quickTurnModelConfig(chatModelConfig, executionHarness)
        : chatModelConfig;
    const beforeCommit =
      options.beforeCommit ?? options.authorization?.beforeCommit;
    const chatStateService = getChatStateService();
    // Trusted send's atomic compare-and-create has no chat command equivalent in Phase 0A.
    await chatStateService.ensureChatForTrustedSend(
      {
        ...request,
        approvalMode: turnApproval.chatApprovalMode,
        providerType,
        model: selectedModel,
        executionHarness,
        modelConfig: chatModelConfig,
        pluginSelections,
        deferredToolsAllowed,
      },
      options.canCommit,
      undefined,
      beforeCommit,
    );
    const isDeferredToolsReloadContinuation =
      request.deferredToolsReloadEnabledResources !== undefined;
    // A remote send, or a retry of a prompt already committed (perhaps by a
    // refused remote send, still marked), names the chat only after handoff.
    let namesAfterHandoff = options.canCommit !== undefined;
    // So does a hold-guarded send (CAN-9910): its hold may refuse the handoff.
    if (beforeCommit !== undefined) namesAfterHandoff = true;
    if (!isDeferredToolsReloadContinuation) {
      const promptTimestamp = Date.now();
      const promptCommitted = await chatStateService.ingestProviderEvent({
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
        data: buildAppAdvisorUserPromptEvent(
          request,
          providerType,
          buildPersistedAppAdvisorUserMessage(
            request,
            promptTimestamp,
            options.canCommit !== undefined,
          ),
        ),
        mutationId: `${request.chatId}:${request.userMessageId}:user-prompt`,
        providerType,
        turnUserMessageId: request.userMessageId,
        ...pairingCheckAtPublish(options.canCommit),
        // A hold check (CAN-9910) runs at the same publish, after pairing.
        ...(beforeCommit
          ? {
              beforePublish: (): void => {
                pairingCheckAtPublish(options.canCommit).beforePublish?.();
                beforeCommit();
              },
            }
          : {}),
      });
      if (!promptCommitted) namesAfterHandoff = true;
      if (!promptCommitted) {
        const accepted = await chatStateService.hasMutation(
          { projectId: request.projectId, worktreeId: request.worktreeId },
          `${request.chatId}:${request.userMessageId}:accepted`,
        );
        if (accepted) {
          options.onTurnAccepted?.();
          // Sent before, so no provider terminal follows this replay. Settle
          // it here, as a worktree replay does, to release its gate.
          endBotChatTurn({
            projectId: request.projectId,
            chatId: request.chatId,
          });
          getChatQueueService().onTurnTerminal(
            request,
            'complete',
            request.userMessageId,
          );
          return 'already_accepted';
        }
        // A replay whose prompt the queue removed after a refusal (possible
        // only because this send can be refused after its prompt commits)
        // would send a turn with no prompt in the chat: send it afresh.
        if (
          !(await chatStateService.hasTranscriptMessage(
            request,
            request.chatId,
            request.userMessageId,
          ))
        )
          throw classifyError(
            new ChatSendPromptWithdrawnError(),
            'input.not_accepted',
          );
      }
    }
    const scheduleSummary = (): void =>
      scheduleChatSummary({
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
        cwd,
        getWindow: options.getMainWindow,
        getAdditionalWindows: () => [options.getAppAdvisorWindow()],
        linkTarget: {
          page: 'main',
          kind: 'app-advisor',
          chatId: request.chatId,
        },
      });
    // A remote send's prompt reaches the title model only once its handoff
    // passed the pairing check, so a refused send reaches no provider.
    if (!isDeferredToolsReloadContinuation && !namesAfterHandoff)
      scheduleSummary();
    let executionUserMessageId = request.userMessageId;
    const botWorkChat = {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      chatId: request.chatId,
    };
    // The quiet rule reads whether this turn reported anything at its end.
    if (botIdentity !== null)
      beginBotWorkTurn(botWorkChat, executionUserMessageId);
    const rejectedTurnRoots = new Map<
      string,
      ChatQueueRevivalLease | undefined
    >();
    let codexRootThreadId = request.sdkSessionId;
    let eventCommitTail = Promise.resolve();
    // Commits this send's `:accepted` receipt and its chat start.
    let commitAcceptance: (() => Promise<void>) | undefined;
    // Set once the send is handed off: its acceptance, retried before each
    // provider event until it lands, so it precedes the turn's output.
    let acceptanceAfterHandoff: (() => Promise<void>) | undefined;
    const retainedObservation = advisorChatObservations.get(request.chatId);
    let observation =
      isDeferredToolsReloadContinuation &&
      retainedObservation?.sourceInputId === request.userMessageId
        ? retainedObservation
        : undefined;
    const settledInputs = new Set<string>();
    const inputObservations = new Map<
      string,
      Promise<AdvisorChatObservation | undefined>
    >();
    if (observation) {
      inputObservations.set(
        observation.sourceInputId,
        Promise.resolve(observation),
      );
    }
    // A continuation revives the settled turn only until it settles again;
    // later frames (such as Claude's command lifecycle) must not reopen it.
    let continuationSettled = false;
    let eventSequence = 0;
    const sessionBeforeDispatch = getLiveRoutedSession(request);
    setLiveApprovalMode(
      request.projectId,
      request.worktreeId,
      request.chatId,
      turnApproval.chatApprovalMode,
    );
    const sessionOptions: AgentSessionOptions = {
      cwd,
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      chatId: request.chatId,
      planMode: false,
      approvalMode: turnApproval.approvalMode,
      sessionApprovalRules: turnApproval.sessionApprovalRules,
      thinkingLevel: chatModelConfig.thinkingLevel,
      modelConfig: chatModelConfig,
      model,
      selectedModel,
      // A provider's session id is meaningless to the other one, and
      // `getOrCreateSession` has no provider-change guard — see
      // `worktree-chat-turn.ts`.
      ...(laneSubstitutedProviderType || switchesActiveSessionProvider
        ? {}
        : {
            sdkSessionId: request.sdkSessionId,
            // An independent fork (StartForkedAgent) must branch the source
            // Claude session rather than resume it, as on the worktree path.
            ...(request.claudeForkSession ? { claudeForkSession: true } : {}),
            ...(request.claudeForkSession && request.claudeForkResumeAt
              ? { claudeForkResumeAt: request.claudeForkResumeAt }
              : {}),
            ...(request.claudeForkSession &&
            request.claudeForkResumeAt &&
            request.claudeForkToolResults?.length
              ? { claudeForkToolResults: request.claudeForkToolResults }
              : {}),
          }),
      ...(request.claudeForkStartsFresh ? { claudeForkStartsFresh: true } : {}),
      pluginSelections,
      deferredToolsAllowed,
      systemPromptAppend: runtime.systemPromptAppend ?? appAdvisorSystemPrompt,
      globalInstructionsBlock,
      globalInstructionsSnapshot: resumingProviderSession
        ? globalInstructionsBlock
        : undefined,
      providerType,
      executionHarness,
      codexAppServerIdleTimeoutMinutes:
        agentProcessIdleTimeoutMinutes(preferences),
      codexMultiAgentEnabled: preferences.codexMultiAgentAppAdvisorEnabled,
      codexMaxConcurrentSubagents: preferences.codexMaxConcurrentSubagents,
      // Claude and Cursor both rewrite shell commands through the bundled
      // RTK hook; Codex has no rewrite seam.
      rtkEnabled:
        executionHarness === 'claude' ||
        executionHarness === 'cursor' ||
        executionHarness === 'copilot' ||
        executionHarness === 'opencode'
          ? preferences.rtkEnabled
          : false,
      assistantMode: 'app-advisor',
      toolProfileHash,
      appAdvisorRuntime,
      ...(botMemorySession.tools ? { appAdvisorMemoryTools: true } : {}),
      // RecordDecision (CAN-10156) rides on the Bot chat session's tools and
      // the Bot modes switch as this session starts or resumes.
      ...(botMemorySession.tools && isBotModesEnabled()
        ? { appAdvisorDecisionTool: true }
        : {}),
      ...(botWorkTools ? { appAdvisorWorkTools: true } : {}),
    };
    const turnRun = await beginChatTurnRun({
      scope: {
        workspaceId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
      },
      turnId: executionUserMessageId,
      eventNamespace: request.deferredToolsReloadRequestId
        ? deferredReloadEventNamespace(request.deferredToolsReloadRequestId)
        : 'initial',
      providerId: providerType,
      model: model ?? null,
      initiationSource: request.initiationSource ?? 'user',
      settleOn: 'root-terminal',
      codexRootThreadId,
      launch: {
        surface: 'app_advisor',
        options: sessionOptions,
        approvalRevision,
        // Only the person's own message crosses; a turn whose provider is
        // sent more carries no launch (CAN-6995).
        prompt:
          !request.deferredToolsReloadRequestId &&
          providerSubmittedText === request.text
            ? request.text
            : null,
      },
    });
    advisorTurnRun = turnRun;
    const acquireSession = (): Promise<AgentSession> =>
      turnRun.execute(() =>
        getOrCreateRoutedSession(
          sessionOptions,
          turnRun.observe(
            (
              data: unknown,
              markPersistenceSettled?: () => void,
            ): Promise<void> => {
              const receiptClassification = classifyProviderRunEvent(data, {
                projectId: request.projectId,
                worktreeId: request.worktreeId,
                chatId: request.chatId,
              });
              const isLateAtReceipt = receiptClassification.kind !== 'ordinary';
              // Router acceptance metadata is held against the original routed event.
              // A deferred-tools continuation clone below cannot carry that metadata.
              const turnRootAcceptance = getTurnRootAcceptance(data);
              if (!isLateAtReceipt) {
                const initSessionId = readCodexRootThreadId(data);
                codexRootThreadId = initSessionId ?? codexRootThreadId;
                // The provider session's root `system/init` names it (a Claude
                // session or a Codex thread): a Bot chat session with memory
                // is stored under it, to keep its memory across a restart.
                if (
                  initSessionId !== undefined &&
                  isRecord(data) &&
                  typeof data.parent_tool_use_id !== 'string'
                )
                  void bindBotChatMemorySession({
                    projectId: request.projectId,
                    chatId: request.chatId,
                    providerSessionId: initSessionId,
                  });
              }
              const occurredAt = new Date(Date.now()).toISOString();
              let pickupObservation:
                | Promise<AdvisorChatObservation | undefined>
                | undefined;
              if (
                isRecord(data) &&
                data.type === 'canopy_input_delivery' &&
                data.phase === 'picked-up' &&
                data.startsTurn === true &&
                data.turnRootAccepted !== false &&
                typeof data.userMessageId === 'string'
              ) {
                pickupObservation =
                  inputObservations.get(data.userMessageId) ??
                  captureAdvisorChatObservation(request, data.userMessageId);
                inputObservations.set(data.userMessageId, pickupObservation);
              }
              const forkSessionId =
                !isLateAtReceipt && request.claudeForkSession
                  ? claudeForkSessionIdFromInit(data)
                  : null;
              if (forkSessionId) {
                void consumePersistedClaudeForkSessionMarker({
                  workspaceId: request.projectId,
                  worktreeId: request.worktreeId,
                  chatId: request.chatId,
                  sessionId: forkSessionId,
                }).catch(() => undefined);
              }
              // Capture the terminal's role before queued persistence. The reload
              // coordinator can finish starting the continuation while this event
              // waits for disk, but the old terminal must still keep its timer open.
              const preserveRemoteControlTimerForDeferredReload =
                !isLateAtReceipt &&
                isTerminalRuntimeChatEvent(data) &&
                deferredToolsReloadCoordinator.hasActiveReload({
                  projectId: request.projectId,
                  worktreeId: request.worktreeId,
                  chatId: request.chatId,
                });
              const providerEvent =
                isDeferredToolsReloadContinuation &&
                !continuationSettled &&
                isRecord(data) &&
                !isLateAtReceipt
                  ? copyProviderRunProvenance(data, {
                      ...data,
                      canopy_turn_revival: true,
                    })
                  : data;
              if (
                !isLateAtReceipt &&
                isDeferredToolsReloadContinuation &&
                isRootTerminalChatEventData(data, codexRootThreadId)
              ) {
                continuationSettled = true;
              }
              // The turn ended: its Bot memory admission ends with it (R8-D02).
              // A deferred-tools reload continues the same turn and keeps it.
              if (
                !isLateAtReceipt &&
                isRootTerminalChatEventData(data, codexRootThreadId) &&
                !preserveRemoteControlTimerForDeferredReload
              )
                endBotChatTurn({
                  projectId: request.projectId,
                  chatId: request.chatId,
                });
              const eventData = isRecord(providerEvent) ? providerEvent : null;
              const isStartingPickup = Boolean(
                eventData &&
                eventData.type === 'canopy_input_delivery' &&
                eventData.phase === 'picked-up' &&
                eventData.startsTurn === true &&
                typeof eventData.userMessageId === 'string',
              );
              // At receipt, before the commit tail: a cancel still awaiting its
              // lookup must already see that a newer turn began.
              if (isStartingPickup) bumpRemoteControlTurnEpoch(request.chatId);
              const sequence = eventSequence;
              eventSequence += 1;
              eventCommitTail = eventCommitTail
                .then(async () => {
                  await acceptanceAfterHandoff?.().catch((error: unknown) =>
                    logMainProcessError(
                      'Failed to commit a Bot acceptance before a provider event',
                      error,
                    ),
                  );
                  const providerRunClassification = classifyProviderRunEvent(
                    providerEvent,
                    {
                      projectId: request.projectId,
                      worktreeId: request.worktreeId,
                      chatId: request.chatId,
                    },
                  );
                  if (providerRunClassification.kind === 'reject') {
                    const descriptor = getProviderRunDescriptor(providerEvent);
                    recordChatEventDropped({
                      projectId: request.projectId,
                      worktreeId: request.worktreeId,
                      chatId: request.chatId,
                      providerType,
                      gate: 'canonical_admission_rejected',
                      reason: providerRunClassification.reason,
                      data: providerEvent,
                      turnUserMessageId:
                        descriptor?.executionUserMessageId ??
                        executionUserMessageId,
                    });
                    markPersistenceSettled?.();
                    return;
                  }
                  if (providerRunClassification.kind === 'transcript_only') {
                    await chatStateService.ingestProviderEventWithResult({
                      projectId: request.projectId,
                      worktreeId: request.worktreeId,
                      chatId: request.chatId,
                      data: providerEvent,
                      mutationId: request.deferredToolsReloadRequestId
                        ? `${request.chatId}:${request.userMessageId}:deferred-reload:${request.deferredToolsReloadRequestId}:provider:${sequence}`
                        : `${request.chatId}:${request.userMessageId}:provider:${sequence}`,
                      providerType,
                      turnUserMessageId:
                        providerRunClassification.run.executionUserMessageId,
                    });
                    markPersistenceSettled?.();
                    return;
                  }
                  const taggedRootId =
                    eventData &&
                    typeof eventData.canopy_turn_user_message_id === 'string'
                      ? eventData.canopy_turn_user_message_id
                      : undefined;
                  const isIdleStatusEvent =
                    eventData?.type === 'system' &&
                    eventData.subtype === 'status' &&
                    eventData.status === 'idle';
                  // A delegate's snapshot keeps the tag of the turn that started
                  // it, so it is delivered even when that root was rejected.
                  if (
                    taggedRootId &&
                    rejectedTurnRoots.has(taggedRootId) &&
                    !isStartingPickup &&
                    !isOwnedDelegationEvent(eventData)
                  ) {
                    const rejectedLease = rejectedTurnRoots.get(taggedRootId);
                    if (
                      rejectedLease &&
                      isRootTerminalChatEventData(eventData, codexRootThreadId)
                    ) {
                      // Retry cleanup only with the exact rejected lease. A newer
                      // same-id acceptance has a different epoch and is untouched.
                      getChatQueueService().rollbackTurnRevival(
                        request,
                        rejectedLease,
                      );
                    }
                    if (isIdleStatusEvent) {
                      // Idle is lifecycle-only for a rejected root. Session activity
                      // listeners also reconcile, but wake reconciliation here when
                      // this tagged provider frame is the only idle signal.
                      getChatQueueService().reconcileSessionActivity();
                    }
                    markPersistenceSettled?.();
                    return;
                  }

                  // A Bot turn's end is checked for `[SILENCE]` on the turn's
                  // committed messages (BOTS-05), then a check-in turn that
                  // reported nothing gets the separate quiet stamp. The turn's
                  // messages are read once for both. A stamped copy keeps the
                  // event's provider-run provenance. Off, the event is unchanged.
                  let turnEvent = providerEvent;
                  if (
                    botIdentity !== null &&
                    eventData !== null &&
                    isRootTerminalChatEventData(eventData, codexRootThreadId)
                  ) {
                    const target = {
                      projectId: request.projectId,
                      worktreeId: request.worktreeId,
                      chatId: request.chatId,
                      userMessageId: executionUserMessageId,
                    };
                    let turnMessages: ReturnType<
                      typeof chatStateService.turnOpeningAndReplies
                    > | null = null;
                    const readTurnOnce = (
                      turnTarget: typeof target,
                    ): ReturnType<
                      typeof chatStateService.turnOpeningAndReplies
                    > =>
                      (turnMessages ??=
                        chatStateService.turnOpeningAndReplies(turnTarget));
                    const silent = await stampBotSilentTurn(
                      eventData,
                      target,
                      readTurnOnce,
                    );
                    const quiet = await stampQuietCheckIn(
                      silent,
                      target,
                      readTurnOnce,
                      takeBotWorkTurnReported(
                        botWorkChat,
                        executionUserMessageId,
                      ),
                    );
                    turnEvent = copyProviderRunProvenance(eventData, quiet);
                    void recordCheckInTurnEnd(turnBotId, quiet, () =>
                      readTurnOnce(target),
                    );
                  }
                  const ingestResult =
                    await chatStateService.ingestProviderEventWithResult({
                      projectId: request.projectId,
                      worktreeId: request.worktreeId,
                      chatId: request.chatId,
                      data: turnEvent,
                      mutationId: request.deferredToolsReloadRequestId
                        ? `${request.chatId}:${request.userMessageId}:deferred-reload:${request.deferredToolsReloadRequestId}:provider:${sequence}`
                        : `${request.chatId}:${request.userMessageId}:provider:${sequence}`,
                      providerType,
                      turnUserMessageId: executionUserMessageId,
                      // A Bot turn's `[SILENCE]` reply is marked in its own
                      // write, before the turn's end can show it (BOTS-05).
                      ...(botIdentity !== null
                        ? { botTurnOpeningMessageId: executionUserMessageId }
                        : {}),
                    });
                  markPersistenceSettled?.();
                  if (
                    isStartingPickup &&
                    eventData &&
                    typeof eventData.userMessageId === 'string' &&
                    turnRootAcceptance?.accepted === true &&
                    turnRootAcceptance.lease
                  ) {
                    const pickupRootId = eventData.userMessageId;
                    const isCurrentExecutionRoot =
                      pickupRootId === executionUserMessageId;
                    if (
                      ingestResult.pickup === 'accepted' ||
                      ingestResult.pickup === 'already-accepted'
                    ) {
                      const confirmed =
                        getChatQueueService().confirmTurnRevival(
                          request,
                          turnRootAcceptance.lease,
                        );
                      if (confirmed) {
                        if (!isCurrentExecutionRoot) {
                          executionUserMessageId = pickupRootId;
                          if (botIdentity !== null)
                            beginBotWorkTurn(
                              botWorkChat,
                              executionUserMessageId,
                            );
                        }
                        rejectedTurnRoots.delete(pickupRootId);
                        observation = await pickupObservation;
                        if (observation)
                          advisorChatObservations.set(
                            request.chatId,
                            observation,
                          );
                      } else if (!isCurrentExecutionRoot) {
                        getChatQueueService().rollbackTurnRevival(
                          request,
                          turnRootAcceptance.lease,
                        );
                        if (!rejectedTurnRoots.has(pickupRootId)) {
                          rejectedTurnRoots.set(
                            pickupRootId,
                            turnRootAcceptance.lease,
                          );
                        }
                      } else {
                        getChatQueueService().rollbackTurnRevival(
                          request,
                          turnRootAcceptance.lease,
                        );
                      }
                    } else if (!isCurrentExecutionRoot) {
                      getChatQueueService().rollbackTurnRevival(
                        request,
                        turnRootAcceptance.lease,
                      );
                      if (!rejectedTurnRoots.has(pickupRootId)) {
                        rejectedTurnRoots.set(
                          pickupRootId,
                          turnRootAcceptance.lease,
                        );
                      }
                    }
                  }
                  // A router refusal remains a false-stamped presentation event even
                  // when canonical pickup observation rejects it. Other rejected
                  // provider events must not be observed or delivered.
                  const routerRefusal =
                    isStartingPickup && turnRootAcceptance?.accepted === false;
                  if (
                    ingestResult.outcome === 'not-applied' &&
                    !routerRefusal
                  ) {
                    return;
                  }
                  getExecutionObservabilityIngest().observeChatEvent(
                    request.projectId,
                    request.worktreeId,
                    request.chatId,
                    turnEvent,
                  );
                  sendAppAdvisorChatEvent(
                    options.getMainWindow,
                    options.getAppAdvisorWindow,
                    request.projectId,
                    request.worktreeId,
                    request.chatId,
                    turnEvent,
                    {
                      providerType,
                      model,
                    },
                  );
                  if (
                    eventData &&
                    isRootTerminalChatEventData(eventData, codexRootThreadId)
                  ) {
                    if (preserveRemoteControlTimerForDeferredReload) {
                      return;
                    }
                    const status = getChatTurnAuditStatus(eventData);
                    getChatQueueService().onTurnTerminal(
                      request,
                      status === 'success'
                        ? 'complete'
                        : status === 'failure'
                          ? 'error'
                          : 'cancelled',
                      executionUserMessageId,
                    );
                    const error =
                      eventData.type === 'error'
                        ? typeof eventData.error === 'string'
                          ? eventData.error
                          : 'Unknown error'
                        : eventData.is_error === true &&
                            typeof eventData.result === 'string'
                          ? eventData.result
                          : undefined;
                    clearPresentationTurn(
                      presentationChatKey(presentationOrigin),
                      executionUserMessageId,
                    );
                    getExecutionObservabilityIngest().completeChatTurn(
                      request.projectId,
                      request.worktreeId,
                      request.chatId,
                      status,
                      error,
                    );
                    // Resolve the root here, inside the ordered commit stream. A
                    // pickup queued before this terminal must win, but a later
                    // pickup must not steal this terminal while disk is blocked.
                    const terminalObservation = observation;
                    if (
                      ingestResult.outcome === 'applied' &&
                      terminalObservation &&
                      terminalObservation.sourceInputId ===
                        executionUserMessageId &&
                      !settledInputs.has(executionUserMessageId)
                    ) {
                      settledInputs.add(executionUserMessageId);
                      const hasVisibleOutput =
                        await hasCanonicalTurnVisibleOutput(
                          request,
                          executionUserMessageId,
                        );
                      await getAppAdvisorWatcherService().handleCanonicalChatTerminalEvent(
                        {
                          kind: 'terminal',
                          eventId: `canonical-chat:${stableHash(terminalObservation.address)}:${executionUserMessageId}:terminal`,
                          ...terminalObservation,
                          occurredAt,
                          observedAt: new Date(Date.now()).toISOString(),
                          disposition: getCanonicalChatTerminalDisposition(
                            eventData,
                            status,
                            hasVisibleOutput,
                          ),
                        },
                      );
                      if (
                        advisorChatObservations.get(request.chatId) ===
                        terminalObservation
                      ) {
                        advisorChatObservations.delete(request.chatId);
                      }
                    }
                  }
                })
                .catch((error: unknown) => {
                  markPersistenceSettled?.();
                  logMainProcessError(
                    `Failed to durably commit App Advisor event for ${request.worktreeId}/${request.chatId}`,
                    error,
                  );
                });
              return eventCommitTail;
            },
          ),
          windowAgentInterfacePort(
            () => options.getAppAdvisorWindow() ?? options.getMainWindow(),
          ),
          {
            turnUserMessageId: executionUserMessageId,
            // An admitted dispatch is a pending destination, so a wake already
            // running keeps its output (as on the worktree path).
            ...(options.authorization
              ? {
                  dispatchOwner: options.authorization.dispatchOwner,
                  operationEpoch: options.authorization.operationEpoch,
                }
              : {}),
            acceptTurnRoot: async (turnUserMessageId) => {
              await eventCommitTail;
              return getChatQueueService().acceptTurnRevival(
                request,
                turnUserMessageId,
              );
            },
            drainEventsBeforeRemoval: () => eventCommitTail,
          },
        ),
      );
    let session = await acquireSession();
    // A quick turn also runs on a faster model when the session it reused
    // can switch in place (see the worktree dispatch).
    const quickModel =
      request.quickTurn === true
        ? await admittedQuickTurnModel({
            model,
            harness: executionHarness,
            chat: request,
            sessionReused: session === sessionBeforeDispatch,
            speed: modelConfig.speed,
            workOwner: () => resolveSessionWorkOwner(request),
          })
        : undefined;
    const turnQuickModel = (): ChatModel | undefined =>
      session === sessionBeforeDispatch ? quickModel : undefined;
    const authoritativeGlobalInstructionsSnapshot =
      getSessionGlobalInstructionsSnapshot(
        request.projectId,
        request.worktreeId,
        request.chatId,
      ) ?? globalInstructionsBlock;
    if (
      request.globalInstructionsSnapshot !==
        authoritativeGlobalInstructionsSnapshot ||
      globalInstructionsSnapshotSaveFailed(request)
    ) {
      const current = await commitGlobalInstructionsSnapshot(
        chatStateService,
        request,
        {
          sdkSessionId: request.sdkSessionId,
          // The provider this send saved on the chat, after any lane fallback.
          providerType,
        },
        authoritativeGlobalInstructionsSnapshot,
        () =>
          getSessionGlobalInstructionsSnapshot(
            request.projectId,
            request.worktreeId,
            request.chatId,
          ),
      );
      if (current)
        sendAppAdvisorChatEvent(
          options.getMainWindow,
          options.getAppAdvisorWindow,
          request.projectId,
          request.worktreeId,
          request.chatId,
          {
            type: GLOBAL_INSTRUCTIONS_SNAPSHOT_EVENT_TYPE,
            globalInstructionsSnapshot: authoritativeGlobalInstructionsSnapshot,
          },
        );
    }

    deferredToolsReloadCoordinator.registerResumeHandler(
      {
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
      },
      async (reloadRequest) => {
        reloadRequest.signal.throwIfAborted();
        // CAN-10533: the reload tears this turn's session down, which clears
        // its record (session-manager teardown). Put back the source this
        // same send recorded, for this same turn only, so the continuation
        // (which reads the record) stays as much the person's as it was.
        if (
          capturePresentationTurn(presentationOrigin) === undefined &&
          reloadRequest.userMessageId === request.userMessageId
        )
          recordPresentationTurn(
            presentationChatKey(presentationOrigin),
            request.userMessageId,
            presentationSource,
          );
        const continuationOrigin = capturePresentationTurn(presentationOrigin);
        // This turn consumed its capability. The continuation is admitted
        // through the hold the reload took at its interruption, once its
        // predecessor's end commits.
        const admission =
          await getChatQueueService().admitDirectDispatchWhenAllowed(
            {
              projectId: request.projectId,
              worktreeId: request.worktreeId,
              chatId: request.chatId,
            },
            reloadRequest.userMessageId,
            reloadRequest.signal,
            reloadRequest.requestId,
          );
        reloadRequest.signal.throwIfAborted();
        if (!admission)
          throw new Error('The reload could not continue this chat.');
        // The host owns the continuation: it runs under its fresh admission,
        // never under the original sender's pairing check.
        const {
          authorization: _consumedAuthorization,
          canCommit: _senderPairingCheck,
          ...continuationOptions
        } = options;
        void _consumedAuthorization;
        void _senderPairingCheck;
        try {
          await getChatStateService().runWithScopeActivity(
            {
              projectId: request.projectId,
              worktreeId: request.worktreeId,
            },
            () =>
              dispatchAppAdvisorChatMessage(
                {
                  ...request,
                  userMessageId: reloadRequest.userMessageId,
                  text: reloadRequest.continuationText,
                  ...claudeContinuationSession(request, {
                    requestedSessionId: reloadRequest.sdkSessionId,
                    providerSessionId: session.getProviderSessionId?.(),
                  }),
                  providerType: reloadRequest.providerType ?? providerType,
                  pluginSelections:
                    reloadRequest.pluginSelections ?? pluginSelections,
                  hiddenContext: undefined,
                  agentSent: undefined,
                  agentSenderProvenance: undefined,
                  fileReferences: undefined,
                  attachmentPaths: undefined,
                  attachmentPromptContexts: undefined,
                  deferredToolsReloadEnabledResources:
                    reloadRequest.enabledResources,
                  deferredToolsReloadRequestId: reloadRequest.requestId,
                  initiationSource:
                    continuationOrigin?.turnId === reloadRequest.userMessageId
                      ? continuationOrigin.source
                      : undefined,
                },
                {
                  ...continuationOptions,
                  ...(admission.authorization
                    ? { authorization: admission.authorization }
                    : {}),
                },
              ),
          );
        } catch (error) {
          admission.release();
          throw error;
        }
        admission.handedOff();
        if (reloadRequest.signal.aborted) {
          await destroySession(
            request.projectId,
            request.worktreeId,
            request.chatId,
          );
          reloadRequest.signal.throwIfAborted();
        }
      },
    );

    // Apply the exact requested Codex speed before any turn effect (audit
    // turn, portal frames, acceptance, provider send). A session that cannot
    // receive Ultra fast rejects the send here instead of running at another
    // speed; the in-session admission runs again right before `turn/start`.
    const applyModelSettings = async (): Promise<void> => {
      await applyAgentSessionCodexSpeed(session, modelConfig.speed);
      await applyQuickTurnModel(session, {
        quick: turnQuickModel(),
        chat: model,
      });
      await applyQuickTurnThinking(session, request.quickTurn === true, {
        turn: modelConfig.thinkingLevel,
        chat: chatModelConfig.thinkingLevel,
      });
      await session.setContextWindow?.(modelConfig.contextWindow);
    };
    await applyModelSettings();
    // A wake that started while the prompt was prepared keeps the foreground,
    // and the prompt parks behind it (contracts §3), before its audit turn.
    // A wake needs an earlier turn on this session, as on the worktree path.
    const currentParkingOwner = (): AuthorizedChatDispatch | undefined =>
      executionHarness === 'codex' || session === sessionBeforeDispatch
        ? options.authorization
        : undefined;
    const parkingOwner = currentParkingOwner();
    const parkedEarly = parkingOwner && wakeParkingOutcome(parkingOwner);
    if (parkedEarly) await parkBehindWake(request, parkedEarly);

    const startObservedTurn = (): void => {
      observedTurnStarted = true;
      getExecutionObservabilityIngest().startChatTurn({
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
        provider: providerType,
        // The model this turn runs on: a quick turn's, or the chat's.
        model: turnQuickModel() ?? model,
        requestedModel: selectedModel,
        modelSource: getModelSource(turnQuickModel() ?? model),
        executionHarness,
        serviceTier:
          executionHarness === 'codex'
            ? codexServiceTierForModelConfig(modelConfig)
            : undefined,
        aiCreditsRouted: isSessionAiCreditsRouted(
          request.projectId,
          request.worktreeId,
          request.chatId,
        ),
        accountProxyRouted: isSessionAccountProxyRouted(
          request.projectId,
          request.worktreeId,
          request.chatId,
        ),
        originalUserText: request.text,
        submittedText: visibleSubmittedText,
        fileReferences: request.fileReferences,
        planMode: false,
        systemPromptAppend: observedSystemPromptAppend,
        userMessageId: request.userMessageId,
        isStandalone: false,
        assistantMode: 'app-advisor',
        initiationSource: request.initiationSource ?? 'app_advisor',
      });
    };
    if (deferredToolsReloadEnabledResources) {
      getExecutionObservabilityIngest().recordInjectedPromptForOpenChatTurn(
        request.projectId,
        request.worktreeId,
        request.chatId,
        {
          kind: 'system_prompt_append',
          provider: providerType,
          applicationCondition: 'deferred_tools_reload_continuation',
          text: request.text,
          deferredToolsReload: buildDeferredToolsReloadMetadata(
            deferredToolsReloadEnabledResources,
          ),
        },
      );
    } else {
      startObservedTurn();
    }

    const applyRuntimeSettings = async (): Promise<void> => {
      await session.setPlanMode(false);
      if (
        (providerType === 'claude' ||
          providerType === 'cursor' ||
          providerType === 'copilot' ||
          providerType === 'opencode') &&
        session.setRtkEnabled
      ) {
        await session.setRtkEnabled(preferences.rtkEnabled);
      }
      if (session.setCodexAppServerIdleTimeoutMinutes) {
        await session.setCodexAppServerIdleTimeoutMinutes(
          agentProcessIdleTimeoutMinutes(preferences),
        );
      }
    };
    await applyRuntimeSettings();
    // The last wake check comes before the Portal frames.
    const parkBehindStartedWake = async (
      outcome: Parameters<typeof parkBehindWake>[1],
    ): Promise<void> => {
      if (!deferredToolsReloadEnabledResources)
        getExecutionObservabilityIngest().completeChatTurn(
          request.projectId,
          request.worktreeId,
          request.chatId,
          'interrupted',
        );
      await parkBehindWake(request, outcome);
    };
    const parked = parkingOwner && wakeParkingOutcome(parkingOwner);
    if (parked) await parkBehindStartedWake(parked);
    if (!isDeferredToolsReloadContinuation) {
      const occurredAt = new Date(Date.now()).toISOString();
      observation = await captureAdvisorChatObservation(
        request,
        request.userMessageId,
        occurredAt,
      );
      const acceptedObservation = observation;
      commitAcceptance = async (): Promise<void> => {
        const accepted = await chatStateService.ingestProviderEvent({
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          chatId: request.chatId,
          data: {
            type: 'canopy_user_prompt_accepted',
            canopy_turn_user_message_id: request.userMessageId,
          },
          mutationId: `${request.chatId}:${request.userMessageId}:accepted`,
          providerType,
          turnUserMessageId: request.userMessageId,
        });
        if (!accepted || !acceptedObservation) return;
        inputObservations.set(
          acceptedObservation.sourceInputId,
          Promise.resolve(acceptedObservation),
        );
        advisorChatObservations.set(request.chatId, acceptedObservation);
        try {
          if (
            await chatStateService.claimNewChatStarted({
              projectId: request.projectId,
              worktreeId: request.worktreeId,
              chatId: request.chatId,
              sourceInputId: request.userMessageId,
              occurredAt: acceptedObservation.sourceInputAcceptedAt,
            })
          ) {
            await getAppAdvisorWatcherService().handleCanonicalChatStartedEvent(
              {
                kind: 'started',
                eventId: `canonical-chat:${stableHash(acceptedObservation.address)}:${request.userMessageId}:started`,
                address: acceptedObservation.address,
                evidence: acceptedObservation.evidence,
                sourceInputId: acceptedObservation.sourceInputId,
                occurredAt: acceptedObservation.sourceInputAcceptedAt,
                observedAt: new Date(Date.now()).toISOString(),
              },
            );
          }
        } catch (error) {
          logMainProcessError(
            'Failed to publish App Advisor chat start',
            error,
          );
        }
      };
    }
    const applyLiveApproval = async (): Promise<void> => {
      const liveApprovalAuthority = await resolveChatTurnApprovalAuthority(
        request,
        { checkAdmission: false },
      );
      restrictSessionApprovalRules(
        request.projectId,
        request.worktreeId,
        request.chatId,
        liveApprovalAuthority.sessionApprovalRules,
      );
      // Provider sessions and retained Advisor runtimes share this array.
      const narrowedToolRules = turnSessionApprovalRules(
        toolApprovalContext.sessionApprovalRules,
        undefined,
        liveApprovalAuthority.sessionApprovalRules,
      );
      toolApprovalContext.sessionApprovalRules.splice(
        0,
        toolApprovalContext.sessionApprovalRules.length,
        ...narrowedToolRules,
      );
      toolApprovalMode = liveApprovalAuthority.approvalMode;
      setLiveApprovalMode(
        request.projectId,
        request.worktreeId,
        request.chatId,
        liveApprovalAuthority.chatApprovalMode,
      );
      await session.setApprovalMode(liveApprovalAuthority.approvalMode);
    };
    await applyLiveApproval();
    // The last awaits before the send: a policy or AI gateway change since the
    // session was acquired prepares it again (CAN-9961).
    const wakeOnSession = (): ReturnType<typeof wakeParkingOutcome> => {
      const owner = currentParkingOwner();
      return owner ? wakeParkingOutcome(owner) : undefined;
    };
    while (turnRun.awaitsNewSession() && !wakeOnSession()) {
      const replaced = session;
      preparedAgain = true;
      await turnRun.prepareAgain(async () => {
        // One may have started while the change was being applied.
        if (wakeOnSession()) return;
        session = await acquireSession();
        await applyModelSettings();
        await applyRuntimeSettings();
        await applyLiveApproval();
      });
      // Its billing and route labels come from the session.
      if (session !== replaced && observedTurnStarted) startObservedTurn();
    }
    // A wake on the old session is not cut off, and one that began on a kept
    // session keeps the foreground: the prompt parks behind it.
    const wake =
      preparedAgain || turnRun.awaitsNewSession() ? wakeOnSession() : undefined;
    if (wake) await parkBehindStartedWake(wake);
    options.admissionSignal?.throwIfAborted();
    turnRun.signal.throwIfAborted();
    // Checked before the route activates: nothing awaits from here to the
    // handoff, so a refusal leaves no live route for an unsent turn.
    assertChatPairingAuthorized(options.canCommit);
    beforeCommit?.();
    assertPersistentPromptDispatch(
      request,
      model,
      executionHarness,
      modelConfig.thinkingLevel,
    );
    // The destination activates at the send for every provider: a Claude
    // start carries no binding receipt, and a Codex start forks from it.
    if (options.authorization)
      activatePendingTurnRoute(
        request,
        options.authorization.dispatchOwner,
        options.authorization.operationEpoch,
      );
    // After every check (CAN-9910): a refused turn never moves the epoch.
    if (!isDeferredToolsReloadContinuation)
      bumpRemoteControlTurnEpoch(request.chatId);
    reservePromptBindingSlot(request, request.userMessageId);
    recordPresentationTurn(
      presentationChatKey(presentationOrigin),
      request.userMessageId,
      presentationSource,
    );
    let firstAcceptance: Promise<void> | undefined;
    try {
      turnRun.executeSync(() => {
        // The last check before the provider: a refusal ends the turn unsent.
        beforeCommit?.();
        handOffWithPairingCheck(options.canCommit, () =>
          session.sendMessage(providerSubmittedText, {
            ...(executionHarness === 'codex'
              ? { codexThinkingLevel: modelConfig.thinkingLevel }
              : {}),
            userInitiatedTurn: isDirectChatTurn(request, presentationSource),
            userMessageId: request.userMessageId,
            ...(executionHarness === 'opencode' &&
            request.attachmentPaths?.length
              ? {
                  attachments: {
                    baseDir: attachmentBaseDir,
                    paths: [...request.attachmentPaths],
                  },
                }
              : {}),
          }),
        );
        // A person's typed follow-up may join this turn only under the
        // rules its request and this dispatch record (CAN-8542).
        captureTypedSteerTurnModelConfig(
          session,
          executionUserMessageId,
          modelConfig,
          {
            ...request,
            globalInstructionsSnapshot: authoritativeGlobalInstructionsSnapshot,
          },
          orchestratorTypedSteerAdmission({
            flagsAtStart: sessionFlagsAtStart,
            preferences,
            messagingGuidance: slackTurnGuidance,
            executionHarness,
            botId: turnBotId,
            shownMode: botIdentity?.shownMode ?? null,
            botPluginsRead:
              request.pluginSelections === undefined
                ? selectedPluginSelections
                : undefined,
            recordRevision: botRecordRevision,
          }),
        );
      });
      turnRun.accepted();
      options.onTurnAccepted?.();
      if (commitAcceptance) {
        // Accepted only here, once the prompt is handed off: a check that
        // fails before it leaves no receipt, so a same-id retry is delivered
        // (CAN-8594, CAN-9964). Nothing after it fails the send. A crash
        // before it lands leaves an interrupted turn and no receipt.
        acceptanceAfterHandoff = retryableAcceptance(commitAcceptance);
        firstAcceptance = acceptanceAfterHandoff().catch((error: unknown) =>
          logMainProcessError('Failed to commit a Bot acceptance', error),
        );
      }
    } catch (error) {
      clearPresentationTurn(
        presentationChatKey(presentationOrigin),
        request.userMessageId,
      );
      throw error;
    }
    if (
      !isDeferredToolsReloadContinuation &&
      session.isDisposed?.() !== true &&
      (presentationSource === 'user' || presentationSource === 'portal')
    ) {
      for (const id of handoffsAtSend) browserHandoffs.release(id);
    }
    if (!isDeferredToolsReloadContinuation && namesAfterHandoff) {
      // The handoff passed the check: the prompt may now be used for naming.
      // Off the send path; if the receipt fails, no title is scheduled.
      void chatStateService
        .recordUserMessageHandoff(
          {
            projectId: request.projectId,
            worktreeId: request.worktreeId,
            chatId: request.chatId,
          },
          request.userMessageId,
          request.text,
        )
        .then(scheduleSummary, (error: unknown) =>
          logMainProcessError(
            'Failed to record a remote Bot prompt handoff',
            error,
          ),
        );
    }
    // A local caller reads the receipt once this returns.
    if (options.canCommit === undefined) await firstAcceptance;
    return 'dispatched';
  } catch (error) {
    advisorTurnRun?.abandon(error);
    // A send refused for its pairing, or while its session was prepared
    // again, starts no provider turn, so nothing
    // else would close its observability turn.
    if (
      observedTurnStarted &&
      (preparedAgain || error instanceof ChatSendAuthorizationRevokedError)
    )
      getExecutionObservabilityIngest().completeChatTurn(
        request.projectId,
        request.worktreeId,
        request.chatId,
        'interrupted',
      );
    // A refused send's prepared route never activated; drop it.
    if (
      options.authorization &&
      error instanceof ChatSendAuthorizationRevokedError
    )
      await discardPendingTurnRoute(
        request,
        options.authorization.dispatchOwner,
        options.authorization.operationEpoch,
      ).catch(() => undefined);
    // A turn that failed to start keeps no Bot memory admission.
    endBotChatTurn({ projectId: request.projectId, chatId: request.chatId });
    throw error;
  } finally {
    resourceGuard.release();
  }
}

/** Whether the turn a Stop captured is still this chat's latest visible turn. */
export interface AppAdvisorSyntheticResultFence {
  readonly isCurrent: () => boolean;
}

export interface AppAdvisorSyntheticResultOptions {
  readonly fence: AppAdvisorSyntheticResultFence;
  /** The stopped turn; tags the synthetic result so it cannot settle a newer turn. */
  readonly userMessageId?: string;
  /** Caller's session check, for a newer send or wake that projected nothing yet. */
  readonly isCurrent?: () => boolean;
  /** The stopped chat's Bot project; the default Bot's when absent. */
  readonly projectId?: string;
}

/**
 * Capture synchronously, before any await. A newer turn counts as a
 * replacement of the stopped turn.
 */
export function captureAppAdvisorSyntheticResultFence(
  chatId: string,
): AppAdvisorSyntheticResultFence {
  const epoch = remoteControlTurnEpochs.get(chatId);
  return {
    isCurrent: (): boolean => remoteControlTurnEpochs.get(chatId) === epoch,
  };
}

/**
 * Fan out the synthetic un-stream event a cancel needs (CAN-2565). Provider
 * cancellation is authoritative in the session manager, but the renderer's
 * visible turn only closes on a terminal chat event — the same ordered
 * `result` record `emitHostQueueForcedCancellation` sends for worktree chats.
 * Routed through {@link sendAppAdvisorChatEvent} so both desktop windows
 * observe it on the same path as live provider events.
 */
export async function emitAppAdvisorSyntheticResultEvent(
  chatId: string,
  surfaces: AppAdvisorToolRuntimeSurfaces,
  options?: AppAdvisorSyntheticResultOptions,
): Promise<void> {
  const fence = options?.fence ?? captureAppAdvisorSyntheticResultFence(chatId);
  // Emitted for the stopped chat's own Bot, so a custom Bot's view closes it.
  const projectId = options?.projectId ?? APP_ADVISOR_PROJECT_ID;
  if (!isBotProjectId(projectId))
    throw new Error('App Advisor chat must use a Bot project id.');
  const { entryId } = await resolveWorkEntryForChat(projectId, chatId);
  if (!entryId) {
    return;
  }
  // A real terminal or a newer turn replaced the stopped turn while the lookup
  // awaited; its frame and timer are no longer this cancel's to close. Nothing
  // async runs between this check and the fan-out below.
  if (!fence.isCurrent() || options?.isCurrent?.() === false) {
    return;
  }
  sendAppAdvisorChatEvent(
    surfaces.getMainWindow,
    surfaces.getAppAdvisorWindow,
    projectId,
    entryId,
    chatId,
    {
      type: 'result',
      is_error: false,
      result: 'Cancelled',
      ...(options?.userMessageId
        ? { canopy_turn_user_message_id: options.userMessageId }
        : {}),
    },
  );
}

/**
 * A check-in turn ended (CAN-10696): open Work panels read the record again,
 * and telemetry records whether it was quiet (it reported nothing). Other
 * turns do nothing; a failed read records nothing.
 */
async function recordCheckInTurnEnd(
  botId: string,
  event: unknown,
  readTurn: () => Promise<{
    readonly opening: { readonly watcherFired?: { readonly kind: string } };
  } | null>,
): Promise<void> {
  try {
    const turn = await readTurn();
    if (turn?.opening.watcherFired?.kind !== BOT_CHECK_IN_NOTICE_KIND) return;
    // The delivery's record (next checks, a host pause) has landed by now:
    // open Work panels read it again.
    notifyBotWorkWritten();
    // Quiet: the quiet stamp, or a [SILENCE] reply's silent stamp.
    recordBotCheckInTurnEnd(
      botId,
      readBotQuietTurnStamp(event) !== null ||
        readBotSilentTurnStamp(event) !== null,
    );
  } catch {
    // Telemetry never affects the turn.
  }
}
