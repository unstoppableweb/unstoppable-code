import {
  ChatQueueService as CoreChatQueueService,
  type ChatQueueServiceDependencies,
  type ChatQueuePersistenceMutation,
  type ChatQueuePersistenceWrite,
  type ChatQueueDispatchOptions,
} from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import {
  ChatDispatchOutcomeError,
  ChatSendCommitRefusedError,
  type AuthorizedChatDispatch,
  type ChatDispatchOutcome,
  type ChatSendBeforeCommitCheck,
} from '@canopy/core-runtime/node/chat/queue/chat-dispatch-authorization';
import {
  isWorkflowRunHeldNow,
  SCHEDULE_FAIL_CLOSED_RUN_MESSAGE,
  whenRollbackDisabledLoaded,
} from '../automations/schedule-fail-closed-hold';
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
  ChatQueueOrigin,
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
  getSession,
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

export * from '@canopy/core-runtime/node/chat/queue/chat-queue-service';

/** Lazily loads the chat state service, which imports this module back. */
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

/**
 * The chat's committed plugins (CAN-8630), read behind the s2f route gate
 * (CAN-10147): a daemon-served chat's plugins are not main's to read, so it
 * refuses with `TaskChatSettingsUnservedError`, which the queue parks rather
 * than retries. A served chat that is missing or archived answers no tab, as
 * main's own store does for a missing one; the send's own checks refuse it.
 */
export async function readCommittedPluginSelections(
  target: ChatQueueTarget,
): Promise<CommittedPluginSelections | undefined> {
  const { routeTaskChatSettingsRead, taskChatSettingsReadByMain } =
    await import('../project-discovery/runtime-state');
  const route = await routeTaskChatSettingsRead(
    target.projectId,
    target.worktreeId,
    target.chatId,
  );
  if (route.kind === 'settings_unserved')
    throw new TaskChatSettingsUnservedError();
  if (route.kind !== 'main') return undefined;
  const { readChatTabsFile } = await import('../lib/chat-tabs-reader');
  const { tabs } = await readChatTabsFile(target.projectId, target.worktreeId);
  // The route may have moved while main's file was read.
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

/** A queue error that means the chat's settings are served elsewhere. */
function isTaskChatSettingsUnserved(error: unknown): boolean {
  return error instanceof TaskChatSettingsUnservedError;
}

async function readExistingTabComposerOptions(
  target: ChatQueueTarget,
): Promise<Partial<ChatSendMessageRequest>> {
  const { readExistingTabDispatch } = await import('./chat-service');
  // One gated read answers both the options and the tab (CAN-10147).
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

/**
 * Whether the chat's provider session allows deferred tools: the registered
 * session's own setting, which a revived session keeps without a turn-settings
 * overlay, else the overlay's (CAN-8830).
 */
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
  // Before the window guard: controllers re-read with no window open.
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

/** The production dispatch dependency: host dispatch, refusals as outcomes. */
export async function dispatchQueuedChatMessage(
  request: ChatSendMessageRequest,
  origin: ChatQueueOrigin,
  fromQueue: boolean,
  authorization?: AuthorizedChatDispatch,
  options?: ChatQueueDispatchOptions,
): Promise<void | ChatDispatchOutcome> {
  const { dispatchHostQueuedWorktreeChatMessage } =
    await import('./chat-service');
  try {
    await dispatchHostQueuedWorktreeChatMessage(
      request,
      origin,
      fromQueue,
      authorization,
      options,
    );
  } catch (error) {
    if (error instanceof ChatDispatchOutcomeError) return error.outcome;
    throw error;
  }
}

/**
 * Desktop helpers that previously lived as direct module imports inside
 * `chat-queue-service.ts` before it moved to `@canopy/core-runtime`.
 * Provided as defaults whenever a caller passes custom dependencies, without
 * leaking optional host ports (such as `isCanonicalTurnOpen` or
 * `steerGenerated`) that isolated tests deliberately omit.
 */
const IMPLICIT_DESKTOP_DEPENDENCIES: Partial<ChatQueueServiceDependencies> = {
  pluginSelectionsEqual,
  normalizePluginSelections,
  chatSurfaceUsesGlobalPluginDefaults,
  isDelegationDeliveryActive,
  checkTypedSteerWorkspace: isTypedSteerWorkspace,
  readCommittedPluginSelections,
  // Error classifiers injected so core-runtime stays Electron-free.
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
  // Observability.
  recordSessionDiagnostic: (record) =>
    getObservabilityService().recordSessionDiagnostic(record as never),
  // ChatWaitOptions.record uses SessionDiagnosticRecord (desktop), dep type uses
  // Record<string,unknown> (portable). The parameter types are compatible at runtime.
  startChatWaitOperation: startChatWaitOperation as never,
  isTerminalBackedChatMode: (request) =>
    isTerminalBackedInterfaceMode(request.interfaceMode),
  getCodexTurnEvidence,
  observeCodexTurnTerminal,
  withdrawRetainedTerminalAgentInput,
  // Lazy-imported to break init cycles.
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
  steerQueued: async (
    request,
    getQueuedIds,
    receipt,
    claim,
    origin,
    deliveryType,
    pairingChecks,
    messageId,
    typed,
  ) => {
    return (await chatStateService()).inputDelivery.steerQueued(
      request,
      getQueuedIds,
      // receipt always has outcome:'applied' and entityId at this call site
      receipt as never,
      claim,
      origin,
      deliveryType,
      pairingChecks,
      messageId,
      typed ? typed : undefined,
    );
  },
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
  // A native automation send names its schedule (CAN-9910).
  if (request.nativeAutomationScheduleId !== undefined)
    return { scheduleId: request.nativeAutomationScheduleId };
  const sender = request.agentSenderProvenance?.sender;
  if (sender?.kind !== 'pipeline') return undefined;
  const scheduleId = 'automationId' in sender ? sender.automationId : undefined;
  const pipelineId = 'pipelineId' in sender ? sender.pipelineId : undefined;
  if (scheduleId === undefined && pipelineId === undefined) return undefined;
  return { scheduleId, pipelineId };
}

/** Exported for the chat-state golden (CAN-9910). */
export function hasPersistedAutomationHoldGuard(
  request: ChatSendMessageRequest,
): boolean {
  return (
    request.nativeAutomationRunInputId !== undefined ||
    persistedAutomationHoldTarget(request) !== undefined
  );
}

/**
 * The rollback hold check a recovered queued automation row is delivered
 * under. A native automation row whose hold scope wasn't kept, such as one an
 * older build queued, can't be checked, so it is refused (CAN-9910).
 */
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
  hasBeforeCommitGuard: hasPersistedAutomationHoldGuard,
  resolveBeforeCommit: resolvePersistedAutomationHoldGuard,
  checkWatcherIngress: checkWatcherDeliveryIngress,
  steerGenerated: async (
    request,
    origin,
    queuedIds,
    allowSteering,
    canSteerNow,
    claimed,
  ) => {
    return (await chatStateService()).inputDelivery.steerGenerated(
      request,
      queuedIds,
      origin,
      allowSteering,
      canSteerNow,
      claimed,
    );
  },
  releaseSteerRestoration: async (target, rowId) => {
    (await chatStateService()).inputDelivery.releaseSteerRestoration(
      target,
      rowId,
    );
  },
  retryHeldSteerRestores: async (target) => {
    await (
      await chatStateService()
    ).inputDelivery.retryHeldSteerRestores(target);
  },
  // Steering is always on in main's chat host (CAN-10532); core-daemon's
  // host passes nothing and queues.
  typedSteeringEnabled: () => true,
  readSteerBlockedReason: (target) =>
    getSession(
      target.projectId,
      target.worktreeId,
      target.chatId,
    )?.getSteeringCapabilities?.().steerBlockedReason,
  publishSteerBlockedReason: async (target) => {
    await (await chatStateService()).refreshSteerBlockedReason(target);
  },
  steerQueuedGenerated: async (
    request,
    origin,
    queuedIds,
    canSteerNow,
    claimed,
  ) => {
    return (await chatStateService()).inputDelivery.steerQueuedGenerated(
      request,
      queuedIds,
      origin,
      canSteerNow,
      claimed,
    );
  },
  readCreditFunding: async (target): Promise<boolean> => {
    const [{ getAiCreditsRoutingContext }, { resolveAiCreditsScopeOwner }] =
      await Promise.all([
        import('../agents/ai-credits-routing'),
        import('../agents/work-owner'),
      ]);
    const owner = await resolveAiCreditsScopeOwner({ kind: 'work', ...target });
    if (!owner) return false;
    const context = await getAiCreditsRoutingContext({
      owner,
      forceRefresh: true,
    });
    const currentOwner = await resolveAiCreditsScopeOwner({
      kind: 'work',
      ...target,
    });
    return (
      JSON.stringify(owner) === JSON.stringify(currentOwner) &&
      context?.creditsEligibilityKnown === true &&
      context.creditsEligible
    );
  },
  dispatch: dispatchQueuedChatMessage,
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
  persistRuntime: defaultPersistRuntime,
  hasCommittedMessage: defaultHasCommittedMessage,
  isCanonicalTurnOpen: defaultIsCanonicalTurnOpen,
  broadcast: defaultBroadcast,
  createId: randomUUID,
  now: Date.now,
  schedule: defaultSchedule,
};

/** Desktop-aware ChatQueueService with Electron deps wired by default. */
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

/**
 * CAN-9199 CQ-1: whether Electron main may run its own chat queue. Once the
 * compiled agent host rows hand chats to core-daemon, the daemon queue is the
 * only one: main never builds this queue, never subscribes it to session
 * events and never schedules a drain, so no second queue writer exists.
 * Compiled rows only, never a runtime opt-in; production stays in process.
 */
export function isMainChatQueueAdmitted(): boolean {
  return selectAgentHostRoute() !== 'daemon';
}

export function getChatQueueService(): ChatQueueService {
  if (!chatQueueService) {
    if (!isMainChatQueueAdmitted())
      throw new StorageWriteRefusedError(
        'chat_storage_v2',
        'electron_main',
        'daemon_owned',
      );
    chatQueueService = new ChatQueueService({
      ...DEFAULT_DEPENDENCIES,
      ownership: getChatTurnOwnership(),
    });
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
      releaseAuthenticationPauseForStop: (target) =>
        chatQueueService?.releaseAuthenticationPauseForStop(target),
      releaseAuthenticationPause: (target, attemptId): void => {
        chatQueueService?.releaseAuthenticationPause(target, attemptId);
      },
    });
  }
  return chatQueueService;
}

/**
 * Run a host dispatch that has no queue row under ordinary admission
 * (contracts §6): its D precedes the first prompt effect, and is released
 * unless `run` reports that its dispatch started.
 */
export function runAdmittedDirectDispatch(
  target: ChatQueueTarget,
  userMessageId: string,
  run: (authorization: AuthorizedChatDispatch | undefined) => Promise<boolean>,
): Promise<void> {
  return getChatQueueService().runDirectDispatch(target, userMessageId, run);
}
