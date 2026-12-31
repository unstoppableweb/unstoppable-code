import {
  ChatQueueService as CoreChatQueueService,
  type ChatQueueServiceDependencies,
  type ChatQueuePersistenceMutation,
  type ChatQueuePersistenceWrite,
} from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import { isMemoryHoldActive, subscribeMemoryHold } from '../lib/memory-hold';
import {
  ChatSendCommitRefusedError,
  type ChatSendBeforeCommitCheck,
} from '@canopy/core-runtime/node/chat/queue/chat-dispatch-authorization';
import {
  isWorkflowRunHeldNow,
  SCHEDULE_FAIL_CLOSED_RUN_MESSAGE,
  whenRollbackDisabledLoaded,
} from '../automations/schedule-fail-closed-hold';
import { canopyCapabilityUnavailableError } from '@canopy/core-runtime/runtime/errors';
import { StorageWriteRefusedError } from '@canopy/core-runtime/storage';
import { selectAgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import { BrowserWindow } from 'electron';
import {
  IPC_CHANNELS,
  isTerminalBackedInterfaceMode,
  getExecutionHarnessForModel,
  getProviderForChatModel,
  getProviderForModel,
} from '@canopy/desktop-shared/types';
import type {
  ChatSendMessageRequest,
  ChatQueueTarget,
  ChatQueueUpdatedEvent,
  PersistedHostQueuedMessage,
} from '@canopy/desktop-shared/types';
import {
  chatSurfaceUsesGlobalPluginDefaults,
  pluginSelectionsEqual,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { isDelegationDeliveryActive } from '@canopy/core-runtime/node/agent/session';
import { drainCurrentSessionEvents } from '@canopy/desktop-shared/node/agent/session/session-event-router';
import { isTypedSteerWorkspace } from '../lib/workspace-registry';
import { staleCoworkChatQueue } from './cowork-chat-queue-stale';
import { subscribePluginDefaultsRevision } from '../plugins/plugin-defaults-revision';
import {
  getSessionPluginSelections,
  getSessionTurnSettings,
  getSessionDeferredToolsAllowed,
  chatHasNativeBackgroundWork,
  subscribeChatSessionActivity,
  subscribeLiveBackgroundTasks,
} from '@canopy/core-runtime/node/agent/session';
import {
  getChatSessionLiveness,
  getSessionGlobalPluginDefaultsRevision,
  hasPendingCodexContinuation,
  hasLiveChatProviderSession,
} from '@canopy/desktop-shared/node/agent/session/session-manager';
import {
  chatHasLiveDelegations,
  subscribeDelegationActivity,
} from '@canopy/core-runtime/node/agent/session';
import { subscribeSteeringEligibility } from '@canopy/core-runtime/node/agent/session';
import { buildChatSessionKey } from '@canopy/core-runtime/node/agent/session';
import { hasPendingApprovalForSession } from '../approvals/pending-approvals';
import { hasPendingRequestForSession } from '../mcp/pending-requests';
import {
  getCodexTurnEvidence,
  observeCodexTurnTerminal,
} from '@canopy/desktop-shared/node/agent/provider-turn-evidence';
import { getInheritedPluginDefaultsRevision } from '../plugins/plugin-defaults-revision';
import { beginChatTurnPreparation } from '../lib/chat-turn-cancel';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { sendToWindow } from '../lib/window-send';
import { isAutoModelRoutingApplyError } from '../model-routing/apply-error';
import { isAutoModelRoutingInProgressError } from '../model-routing/in-progress-error';
import {
  RetiredChatScopeError,
  retiredChatScopeReason,
} from '../lib/retired-chat-scope-guard';
import { isChatScopeDeletingError } from './chat-scope-lifecycle';
import { isBackgroundServiceNotRunning } from '../agent-runs/background-service-refusal';
import { TaskChatSettingsUnservedError } from '@canopy/core-runtime/node/chat/host/turn-edges/discovery-errors';
import * as senderContextModule from '../agent-messaging/sender-context';
import {
  agentSendAcceptanceReceipt,
  reportAgentSendAccepted,
} from '../canopy-runtime/core-chat-message-command-adapter';
import { isAutomationRunInput } from '../agent-messaging/automation-run-source';
import { isTurnAuthPreflightRefusal } from '../lib/auth-preflight-error';
import { isModelGatewayRefusal } from '../lib/model-gateway-refusal';
import { findModelHarnessAssignmentsRefusal } from '../models/fresh-pin-harness';
import * as turnSessionReuse from '../lib/turn-session-reuse';
import { getObservabilityService } from '../observability';
import { startChatWaitOperation } from '../observability/chat-wait-diagnostics';
import { checkWatcherDeliveryIngress } from './active-chat-input';
import { randomUUID } from 'node:crypto';
import { getChatTurnOwnership } from './chat-turn-ownership';
import { registerDesktopAuthPauseBridge } from '../lib/auth-pause-bridge';
import type * as chatStateModule from './chat-state-service';
import type { MemoryComponentReading } from '@canopy/core-runtime/node/heap-guard';

export * from '@canopy/core-runtime/node/chat/queue/chat-queue-service';

async function chatStateService(): Promise<
  ReturnType<typeof chatStateModule.getChatStateService>
> {
  const { getChatStateService } = await import('./chat-state-service');
  return getChatStateService();
}

type CommittedPluginSelections = Pick<
  ChatSendMessageRequest,
  'pluginSelections' | 'deferredToolsAllowed'
>;

export async function readCommittedPluginSelections(
  target: ChatQueueTarget,
): Promise<CommittedPluginSelections | undefined> {
  const { routeTaskChatSettingsRead, taskChatSettingsReadByMain } =
    await import('../project-discovery/runtime-state');
  const route = await routeTaskChatSettingsRead(
    target.projectId,
    target.worktreeId,
    target.chatId,
    { askOnce: true },
  );
  if (route.kind === 'settings_unserved')
    throw new TaskChatSettingsUnservedError();
  if (route.kind !== 'main') return undefined;
  const { readChatTabsFile } = await import('../lib/chat-tabs-reader');
  const { tabs } = await readChatTabsFile(target.projectId, target.worktreeId);
  if (!taskChatSettingsReadByMain(target.projectId, target.worktreeId))
    throw new TaskChatSettingsUnservedError();
  const tab = tabs.find((candidate) => candidate.id === target.chatId);
  return (
    tab && {
      pluginSelections: tab.pluginSelections,
      deferredToolsAllowed: tab.deferredToolsAllowed,
    }
  );
}

function isTaskChatSettingsUnserved(error: unknown): boolean {
  return error instanceof TaskChatSettingsUnservedError;
}

async function readExistingTabComposerOptions(
  target: ChatQueueTarget,
): Promise<Partial<ChatSendMessageRequest>> {
  const { readExistingTabDispatch } = await import('./chat-service');
  const { tab, options: persistedOptions } = await readExistingTabDispatch(
    target.projectId,
    target.worktreeId,
    target.chatId,
  );

  const model = persistedOptions.model ?? tab.model;
  const persistedHarness =
    persistedOptions.executionHarness ?? tab.executionHarness;
  const persistedProvider = persistedOptions.providerType ?? tab.providerType;
  const executionHarness =
    persistedHarness ??
    (model ? getExecutionHarnessForModel(model) : undefined) ??
    (persistedProvider === 'codex' ||
    persistedProvider === 'cursor' ||
    persistedProvider === 'copilot'
      ? persistedProvider
      : 'claude');
  const modelProvider = model
    ? (getProviderForChatModel(model, executionHarness) ??
      getProviderForModel(model))
    : undefined;
  const providerType =
    executionHarness === 'cursor' || executionHarness === 'copilot'
      ? executionHarness
      : (persistedProvider ??
        modelProvider ??
        (executionHarness === 'claude' || executionHarness === 'codex'
          ? executionHarness
          : 'claude'));
  const { clampToLiveApprovalMode } =
    await import('../approvals/live-approval-modes');
  const { resolvePersistedApprovalMode } =
    await import('../lib/approval-mode-resolution');
  const approvalMode = await resolvePersistedApprovalMode(
    target.projectId,
    target.worktreeId,
    clampToLiveApprovalMode(
      target.projectId,
      target.worktreeId,
      target.chatId,
      tab.approvalMode,
    ),
  );
  return {
    ...persistedOptions,
    ...(model ? { model } : {}),
    ...(providerType ? { providerType } : {}),
    executionHarness,
    approvalMode,
  };
}

export function activeProviderDeferredToolsAllowed(
  target: ChatQueueTarget,
): boolean | undefined {
  const { projectId, worktreeId, chatId } = target;
  return (
    getSessionDeferredToolsAllowed(projectId, worktreeId, chatId) ??
    getSessionTurnSettings(projectId, worktreeId, chatId)?.deferredToolsAllowed
  );
}

async function defaultCancel(
  target: ChatQueueTarget,
  options?: { readonly beforeInterrupt?: () => void },
): Promise<void> {
  const { interruptChatTurnForQueuedMessage } =
    await import('../lib/chat-turn-cancel');
  await interruptChatTurnForQueuedMessage(target, options);
  const { clearActiveTurnUserMessageId } =
    await import('../lib/worktree-chat-turn');
  clearActiveTurnUserMessageId(
    target.projectId,
    target.worktreeId,
    target.chatId,
  );
}

function defaultBroadcast(event: ChatQueueUpdatedEvent): void {
  staleCoworkChatQueue(event.projectId);
  if (typeof BrowserWindow.getAllWindows !== 'function') return;
  for (const window of BrowserWindow.getAllWindows()) {
    sendToWindow(window, IPC_CHANNELS.chatQueueUpdated, event);
  }
}

async function defaultPersistRuntime(
  target: ChatQueueTarget,
  queuedMessageIds: readonly string[],
  turnActive: boolean,
  mutation?: ChatQueuePersistenceMutation,
  queuedMessages?: readonly PersistedHostQueuedMessage[],
  activeTurnUserMessageId?: string,
  inFlight?: PersistedHostQueuedMessage,
  write?: ChatQueuePersistenceWrite,
): Promise<void> {
  await (
    await chatStateService()
  ).reconcileHostQueue(
    target,
    queuedMessageIds,
    turnActive,
    mutation,
    queuedMessages,
    activeTurnUserMessageId,
    inFlight,
    write,
  );
}

async function defaultHasCommittedMessage(
  target: ChatQueueTarget,
  userMessageId: string,
): Promise<boolean> {
  return (await chatStateService()).hasTranscriptMessage(
    target,
    target.chatId,
    userMessageId,
  );
}

async function defaultIsCanonicalTurnOpen(
  target: ChatQueueTarget,
  turnUserMessageId: string,
): Promise<boolean> {
  return (await chatStateService()).isTurnOpen(
    target,
    target.chatId,
    turnUserMessageId,
  );
}

function defaultSchedule(
  callback: () => void,
  delayMs: number,
): ReturnType<typeof setTimeout> {
  return setTimeout(callback, delayMs);
}

function defaultHasActiveProviderTurn(target: ChatQueueTarget): boolean {
  return getChatSessionLiveness(
    target.projectId,
    target.worktreeId,
    target.chatId,
  ).foreground;
}

function defaultHasBackgroundWork(target: ChatQueueTarget): boolean {
  return (
    getChatSessionLiveness(target.projectId, target.worktreeId, target.chatId)
      .background ||
    chatHasLiveDelegations(target.projectId, target.worktreeId, target.chatId)
  );
}

function defaultHasPendingProviderContinuation(
  target: ChatQueueTarget,
): boolean {
  return hasPendingCodexContinuation(
    target.projectId,
    target.worktreeId,
    target.chatId,
  );
}

function defaultPendingUserDecisionKind(
  target: ChatQueueTarget,
): 'question' | 'approval' | undefined {
  const sessionKey = buildChatSessionKey(
    target.projectId,
    target.worktreeId,
    target.chatId,
  );
  if (hasPendingRequestForSession(sessionKey)) return 'question';
  if (hasPendingApprovalForSession(sessionKey)) return 'approval';
  return undefined;
}

function defaultHasPendingUserDecision(target: ChatQueueTarget): boolean {
  const sessionKey = buildChatSessionKey(
    target.projectId,
    target.worktreeId,
    target.chatId,
  );
  return (
    hasPendingApprovalForSession(sessionKey) ||
    hasPendingRequestForSession(sessionKey)
  );
}

async function withdrawRetainedTerminalAgentInput(
  request: ChatSendMessageRequest,
): Promise<void> {
  await (
    await chatStateService()
  ).cancelRetainedTerminalAgentInput(request, request.userMessageId);
}

async function defaultSettleCancelledTurn(
  target: ChatQueueTarget,
  turnUserMessageId?: string,
): Promise<void> {
  const { emitHostQueueForcedCancellation } = await import('./chat-service');
  await emitHostQueueForcedCancellation(target, turnUserMessageId);
}

function refuseQueuedSend(): Promise<never> {
  return Promise.reject(
    canopyCapabilityUnavailableError(
      'Queued chat messages run on the background service.',
    ),
  );
}

function mainQueueRefusal(): StorageWriteRefusedError {
  return new StorageWriteRefusedError(
    'chat_storage_v2',
    'electron_main',
    'daemon_owned',
  );
}

const IMPLICIT_DESKTOP_DEPENDENCIES: Partial<ChatQueueServiceDependencies> = {
  pluginSelectionsEqual,
  normalizePluginSelections,
  chatSurfaceUsesGlobalPluginDefaults,
  isDelegationDeliveryActive,
  checkTypedSteerWorkspace: isTypedSteerWorkspace,
  readCommittedPluginSelections,
  retiredChatScopeReason,
  isRetiredChatScopeError: (error: unknown) =>
    error instanceof RetiredChatScopeError,
  isBackgroundServiceNotRunning,
  isTaskChatSettingsUnserved,
  isChatScopeDeletingError,
  isTurnAuthPreflightRefusal,
  isModelGatewayRefusal,
  modelHarnessAssignmentsRefusalMessage: (error) =>
    findModelHarnessAssignmentsRefusal(error)?.message,
  isTurnHeldForBackgroundWorkError:
    turnSessionReuse.isTurnHeldForBackgroundWorkError,
  isAgentSenderContextError: (error: unknown) =>
    senderContextModule.isAgentSenderContextError(error),
  agentSendAcceptanceReceipt,
  reportAgentSendAccepted,
  revalidateAgentSteeringActor: (actor, targetProjectId, rowProvenance) =>
    senderContextModule.revalidateAgentSteeringActor(
      actor,
      targetProjectId,
      rowProvenance,
    ),
  isWorkflowAuthorLookupUnavailable: (error, request) =>
    senderContextModule.isWorkflowAuthorLookupUnavailable(error, request),
  isAutomationRunInput,
  revalidateAgentSenderRequest: (request) =>
    senderContextModule.revalidateAgentSenderRequest(request),
  agentSendTargetReadiness: (request) =>
    senderContextModule.agentSendTargetReadiness(request),
  withAgentSenderAuthority: <Result>(
    request: ChatSendMessageRequest,
    handoff: () => Result | Promise<Result>,
    validate?: (request: ChatSendMessageRequest) => Promise<void>,
  ) =>
    senderContextModule.withAgentSenderAuthority<Result>(
      request,
      handoff,
      validate,
    ),
  isAutoModelRoutingApplyError,
  isAutoModelRoutingInProgressError,
  logWarn: logMainProcessWarn,
  recordSessionDiagnostic: (record) =>
    getObservabilityService().recordSessionDiagnostic(record as never),
  startChatWaitOperation: startChatWaitOperation as never,
  isTerminalBackedChatMode: (request) =>
    isTerminalBackedInterfaceMode(request.interfaceMode),
  getCodexTurnEvidence,
  observeCodexTurnTerminal,
  withdrawRetainedTerminalAgentInput,
  releaseWatcherAuthority: (deliveryId) => {
    void import('../app-advisor/watchers')
      .then(({ getAppAdvisorWatcherService }) =>
        getAppAdvisorWatcherService().releaseChatDeliveryAuthority(deliveryId),
      )
      .catch((error: unknown) => {
        logMainProcessWarn(
          '[chat-queue] Failed to release watcher delivery authority:',
          error,
        );
      });
  },
  editRetainedTerminalAgentInput: async (
    request,
    guard,
    canCommit,
    remoteInput,
  ) => {
    return (await chatStateService()).editRetainedTerminalAgentInput(
      request,
      guard,
      canCommit,
      remoteInput,
    );
  },
  cancelRetainedTerminalAgentInput: async (
    target,
    entryId,
    guard,
    canCommit,
  ) => {
    return (await chatStateService()).cancelRetainedTerminalAgentInput(
      target,
      entryId,
      guard,
      canCommit,
    );
  },
  steerQueued: () => Promise.reject(mainQueueRefusal()),
  recoverHostRuntime: async (target) => {
    await (await chatStateService()).recoverHostRuntime(target);
  },
  hasMutation: async (target, mutationId) => {
    return (await chatStateService()).hasMutation(target, mutationId);
  },
};

function persistedAutomationHoldTarget(
  request: ChatSendMessageRequest,
): { scheduleId?: string; pipelineId?: string } | undefined {
  if (request.nativeAutomationScheduleId !== undefined)
    return { scheduleId: request.nativeAutomationScheduleId };
  const sender = request.agentSenderProvenance?.sender;
  if (sender?.kind !== 'pipeline') return undefined;
  const scheduleId = 'automationId' in sender ? sender.automationId : undefined;
  const pipelineId = 'pipelineId' in sender ? sender.pipelineId : undefined;
  if (scheduleId === undefined && pipelineId === undefined) return undefined;
  return { scheduleId, pipelineId };
}

export function hasPersistedAutomationHoldGuard(
  request: ChatSendMessageRequest,
): boolean {
  return (
    request.nativeAutomationRunInputId !== undefined ||
    persistedAutomationHoldTarget(request) !== undefined
  );
}

export async function resolvePersistedAutomationHoldGuard(
  request: ChatSendMessageRequest,
): Promise<ChatSendBeforeCommitCheck | undefined> {
  const target = persistedAutomationHoldTarget(request);
  if (!target) {
    if (request.nativeAutomationRunInputId === undefined) return undefined;
    return (): void => {
      throw new ChatSendCommitRefusedError(SCHEDULE_FAIL_CLOSED_RUN_MESSAGE);
    };
  }
  await whenRollbackDisabledLoaded();
  const initiator =
    target.scheduleId !== undefined
      ? ({ kind: 'automation', automationId: target.scheduleId } as const)
      : undefined;
  return (): void => {
    if (isWorkflowRunHeldNow(target.pipelineId, initiator)) {
      throw new ChatSendCommitRefusedError(SCHEDULE_FAIL_CLOSED_RUN_MESSAGE);
    }
  };
}

const DEFAULT_DEPENDENCIES: ChatQueueServiceDependencies = {
  ...IMPLICIT_DESKTOP_DEPENDENCIES,
  memoryHold: { isHeld: isMemoryHoldActive, subscribe: subscribeMemoryHold },
  hasBeforeCommitGuard: hasPersistedAutomationHoldGuard,
  resolveBeforeCommit: resolvePersistedAutomationHoldGuard,
  checkWatcherIngress: checkWatcherDeliveryIngress,
  steerGenerated: () => Promise.resolve({ status: 'fallback' }),
  readCreditFunding: async (target): Promise<boolean> => {
    const [{ getAiCreditsRoutingContext }, { resolveAiCreditsScopeOwner }] =
      await Promise.all([
        import('../agents/ai-credits-routing'),
        import('../agents/work-owner'),
      ]);
    const readOwner = (): ReturnType<typeof resolveAiCreditsScopeOwner> =>
      resolveAiCreditsScopeOwner(
        { kind: 'work', ...target },
        { askOnce: true },
      );
    const owner = await readOwner();
    if (!owner) return false;
    const context = await getAiCreditsRoutingContext({
      owner,
      forceRefresh: true,
    });
    const currentOwner = await readOwner();
    return (
      JSON.stringify(owner) === JSON.stringify(currentOwner) &&
      context?.creditsEligibilityKnown === true &&
      context.creditsEligible
    );
  },
  dispatch: refuseQueuedSend,
  beginTurnPreparation: beginChatTurnPreparation,
  cancel: defaultCancel,
  settleCancelledTurn: defaultSettleCancelledTurn,
  endUnsentTurn: async (request, startedAt, reason) =>
    (await chatStateService()).endUnsentTurn(request, startedAt, reason),
  hasActiveProviderTurn: defaultHasActiveProviderTurn,
  hasLiveProviderSession: (target) =>
    hasLiveChatProviderSession(
      target.projectId,
      target.worktreeId,
      target.chatId,
    ),
  getActiveProviderPluginSelections: (target) =>
    getSessionPluginSelections(
      target.projectId,
      target.worktreeId,
      target.chatId,
    ),
  getActiveProviderPluginDefaultsRevision: (target) =>
    getSessionGlobalPluginDefaultsRevision(
      target.projectId,
      target.worktreeId,
      target.chatId,
    ),
  getActiveProviderDeferredToolsAllowed: activeProviderDeferredToolsAllowed,
  getCurrentPluginDefaultsRevision: (target) =>
    chatSurfaceUsesGlobalPluginDefaults(target.projectId)
      ? getInheritedPluginDefaultsRevision(target)
      : undefined,
  drainProviderEvents: async (target): Promise<void> => {
    await drainCurrentSessionEvents(target);
  },
  endDiscardedTurns: async (target, requests): Promise<void> => {
    (await chatStateService()).endDiscardedQueuedTurns(target, requests);
  },
  hasPendingProviderContinuation: defaultHasPendingProviderContinuation,
  hasBackgroundWork: defaultHasBackgroundWork,
  hasNativeBackgroundWork: (target) =>
    chatHasNativeBackgroundWork(
      target.projectId,
      target.worktreeId,
      target.chatId,
    ),
  decideTurnSessionReuse: (request, options) =>
    turnSessionReuse.decideTurnSessionReuse(request, options),
  holdsForBackgroundWork: (target, decision) =>
    turnSessionReuse.holdsForBackgroundWork(target, decision),
  readPersistedTabOptions: readExistingTabComposerOptions,
  hasPendingUserDecision: defaultHasPendingUserDecision,
  pendingUserDecisionKind: defaultPendingUserDecisionKind,
  persistRuntime: defaultPersistRuntime,
  hasCommittedMessage: defaultHasCommittedMessage,
  isCanonicalTurnOpen: defaultIsCanonicalTurnOpen,
  broadcast: defaultBroadcast,
  createId: randomUUID,
  now: Date.now,
  schedule: defaultSchedule,
};

export class ChatQueueService extends CoreChatQueueService {
  constructor(dependencies?: ChatQueueServiceDependencies) {
    super(
      dependencies
        ? { ...IMPLICIT_DESKTOP_DEPENDENCIES, ...dependencies }
        : DEFAULT_DEPENDENCIES,
    );
  }
}

let chatQueueService: ChatQueueService | undefined;
export function chatQueuesMemoryReading(): MemoryComponentReading {
  const counts = chatQueueService?.queueCounts();
  return {
    bytes: 0,
    items: counts?.queuedMessages ?? 0,
    chats: counts?.chats ?? 0,
  };
}

export function isMainChatQueueAdmitted(): boolean {
  return selectAgentHostRoute() !== 'daemon';
}

export function getChatQueueService(): ChatQueueService {
  if (!chatQueueService) {
    if (!isMainChatQueueAdmitted()) throw mainQueueRefusal();
    const service = new ChatQueueService({
      ...DEFAULT_DEPENDENCIES,
      ownership: getChatTurnOwnership(),
    });
    chatQueueService = service;
    subscribeChatSessionActivity(() => {
      chatQueueService?.reconcileSessionActivity();
    });
    subscribeDelegationActivity(() => {
      chatQueueService?.reconcileSessionActivity();
    });
    subscribeLiveBackgroundTasks((sessionKey) => {
      chatQueueService?.onNativeBackgroundWorkChanged(sessionKey);
    });
    subscribePluginDefaultsRevision(() => {
      chatQueueService?.refreshGlobalPluginDefaults();
    });
    subscribeSteeringEligibility((sessionKey) => {
      chatQueueService?.notifySteeringEligibility(sessionKey);
    });
    registerDesktopAuthPauseBridge({
      releaseAuthenticationPauseForStop: (target, attemptId) => {
        if (attemptId === undefined)
          return chatQueueService?.releaseAuthenticationPauseForStop(target);
        chatQueueService?.releaseAuthenticationPause(target, attemptId);
        return attemptId;
      },
      releaseAuthenticationPause: (target, attemptId): void => {
        chatQueueService?.releaseAuthenticationPause(target, attemptId);
      },
    });
  }
  return chatQueueService;
}
