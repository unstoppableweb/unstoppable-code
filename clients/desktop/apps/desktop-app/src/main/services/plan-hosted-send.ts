import { checkWindowSend } from '../canopy-runtime/window-send-admission';
import { randomUUID } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  getExecutionHarnessForModel,
  isAgentModel,
  isTerminalBackedInterfaceMode,
  type ChatCommand,
  type ChatCommandRequest,
  type ChatCommandResult,
  type ChatSendMessageRequest,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  PLAN_EXIT_APPROVAL_MESSAGE,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { classifyChatScopeProject } from '@canopy/protocol/chat-targets';
import {
  isRetryableForwardError,
  runningMainHostedTurn,
} from '../canopy-runtime/daemon-chat-provider-event-route';
import { isLostReply } from '../canopy-runtime/daemon-chat-send-launch';
import { isChatTabFieldRead } from '../canopy-runtime/daemon-chat-tab-fields';
import { isDaemonRoutableCaller } from '../canopy-runtime/daemon-routable-caller';
import {
  forgetPlanRefusal,
  notePlanRefusal,
} from '../canopy-runtime/window-plan-refusals';
import {
  PlanSendAttempt,
  runPlanSendAttempt,
} from '../canopy-runtime/plan-send-attempt';
import {
  asOneSend,
  isServiceBusy,
  SERVICE_BUSY_SEND_MESSAGE,
} from '../canopy-runtime/service-overload-repeat';
import {
  readChatTabsFile,
  withMainHostedChatReads,
} from '../lib/chat-tabs-reader';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  assertChatFreeOnDaemon,
  assertDaemonStartsPlan,
  daemonPlanSend,
  planOnDaemon,
  planPromptRefusal,
  PlanSendRefusal,
  REASON_PLAN_BUSY,
  REASON_PLAN_UNREAD,
  startPlanOnDaemon,
  type DaemonRoutedPlan,
} from './plan-daemon-send';
import { holdPlanApproval, settlePlanApproval } from './plan-approval-hold';

type SendCommand = Extract<ChatCommand, { type: 'chat.send_message' }>;

const CARRIED_FIELDS: ReadonlySet<string> = new Set([
  'type',
  'chatId',
  'userMessageId',
  'text',
  'planReviewApproval',
  'trackedPlanImplementation',
]);
const REASON_ELSEWHERE = 'Approve this plan on the computer running the chat.';

const WORDED_ERRORS: ReadonlySet<string> = new Set([
  'ChatTurnBusyError',
  'AgentModelSelectionError',
]);

function plainReason(error: unknown, otherwise: string): string {
  const worded =
    error instanceof CanopyOperationError
      ? error.payload.kind === 'capability_unavailable' || isServiceBusy(error)
      : error instanceof Error && WORDED_ERRORS.has(error.name);
  return worded ? (error as Error).message : otherwise;
}

export function isPersonsPlanSend(
  request: ChatCommandRequest,
  caller: CanopyCallerDescriptor,
  executionOptions: object | undefined,
): boolean {
  const { command } = request;
  return (
    command.type === 'chat.send_message' &&
    (command.planReviewApproval !== undefined ||
      command.trackedPlanImplementation !== undefined) &&
    request.origin === undefined &&
    executionOptions === undefined &&
    isDaemonRoutableCaller(caller) &&
    Object.entries(command).every(
      ([field, value]) => value === undefined || CARRIED_FIELDS.has(field),
    )
  );
}

function chatSettings(tab: PersistedChatTab): Partial<ChatSendMessageRequest> {
  if (isTerminalBackedInterfaceMode(tab.interfaceMode))
    throw new PlanSendRefusal(
      'Claude Code terminal chats cannot start a plan on the background service yet.',
    );
  const { providerType, model, executionHarness } = tab;
  const harness =
    executionHarness ??
    (model ? getExecutionHarnessForModel(model) : undefined) ??
    providerType;
  const modelConfig =
    harness === undefined ||
    harness === 'codex' ||
    isChatTabFieldRead(tab, 'modelConfig')
      ? tab.modelConfig
      : undefined;
  const thinkingLevel = modelConfig?.thinkingLevel ?? tab.thinkingLevel;
  if (thinkingLevel === 'persistent')
    throw new PlanSendRefusal(
      'Persistent effort cannot be confirmed on the background service yet.',
    );
  const sdkSessionId = isChatTabFieldRead(tab, 'sdkSessionId')
    ? tab.sdkSessionId
    : undefined;
  return {
    ...(providerType && { providerType }),
    ...(model && { model }),
    ...(tab.modelSelectionMode === 'auto' && {
      modelSelectionMode: 'auto' as const,
    }),
    ...(executionHarness && { executionHarness }),
    ...(modelConfig && { modelConfig }),
    ...(thinkingLevel && { thinkingLevel }),
    ...(tab.interfaceMode && { interfaceMode: tab.interfaceMode }),
    ...(sdkSessionId && { sdkSessionId }),
    deferredToolsAllowed: tab.deferredToolsAllowed ?? true,
  };
}

type PlanChat = {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
};

async function admitPlanChat({
  projectId,
  worktreeId,
  chatId,
}: PlanChat): Promise<{
  readonly tab: PersistedChatTab;
  readonly settings: Partial<ChatSendMessageRequest>;
}> {
  if (classifyChatScopeProject(projectId) !== 'workspace')
    throw new PlanSendRefusal(
      'This chat cannot start a plan on the background service yet.',
    );
  const { tabs } = await readChatTabsFile(projectId, worktreeId);
  const tab = tabs.find(({ id }) => id === chatId);
  if (!tab || (tab.kind ?? 'chat') !== 'chat')
    throw new PlanSendRefusal('The chat is not available.', 'not_found');
  if (tab.readOnly) throw new PlanSendRefusal('This chat is read-only.');
  return { tab, settings: chatSettings(tab) };
}

export async function planPointer(
  target: { projectId: string; worktreeId: string },
  plan: { planId: string; revisionNumber: number },
): Promise<Pick<ChatSendMessageRequest, 'pendingSystemInstructions'>> {
  const { buildPlanFileSystemInstruction } =
    await import('../lib/plan-system-instructions');
  const pointer = await buildPlanFileSystemInstruction({
    projectId: target.projectId,
    worktreeId: target.worktreeId,
    planId: plan.planId,
    flush: false,
    skipEdited: true,
    revisionNumber: plan.revisionNumber,
  }).catch(() => null);
  return pointer ? { pendingSystemInstructions: [pointer] } : {};
}

async function prepare(
  request: ChatCommandRequest,
  command: SendCommand,
): Promise<{
  readonly send: ChatSendMessageRequest;
  readonly planId: string;
}> {
  const { projectId, worktreeId } = request;
  const { chatId, userMessageId, text, planReviewApproval } = command;
  const plan = planReviewApproval ?? command.trackedPlanImplementation;
  if (!plan) throw new Error('Expected a plan.');
  const { tab, settings } = await admitPlanChat({
    projectId,
    worktreeId,
    chatId,
  });
  const { resolveCommittedChatApprovalMode } =
    await import('../lib/chat-turn-approval-authority');
  const target = { projectId, worktreeId, chatId, userMessageId };
  return {
    send: {
      ...target,
      text,
      ...settings,
      planMode: planReviewApproval ? false : (tab.planMode ?? false),
      approvalMode: await resolveCommittedChatApprovalMode(target),
      initiationSource: 'user',
      ...(await planPointer(target, plan)),
    },
    planId: plan.planId,
  };
}

function closesApprovedReview(
  { command, origin }: ChatCommandRequest,
  caller: CanopyCallerDescriptor,
  executionOptions: object | undefined,
): boolean {
  return (
    command.type === 'chat.patch_tab_settings' &&
    command.patch.pendingPlanExit === null &&
    command.patch.trackedPlanReviewStatus === 'approved' &&
    command.expectedTrackedPlanRevision !== undefined &&
    origin === undefined &&
    executionOptions === undefined &&
    isDaemonRoutableCaller(caller)
  );
}

function approvesFromElsewhere(
  { command, origin }: ChatCommandRequest,
  caller: CanopyCallerDescriptor,
  executionOptions: object | undefined,
): boolean {
  return (
    command.type === 'chat.patch_tab_settings' &&
    command.patch.trackedPlanReviewStatus === 'approved' &&
    (origin !== undefined ||
      executionOptions !== undefined ||
      !isDaemonRoutableCaller(caller))
  );
}

async function assertAgentCanRun(
  { projectId, worktreeId, chatId }: PlanChat,
  tab: PersistedChatTab,
  {
    model,
    modelSelectionMode,
    executionHarness,
  }: Partial<ChatSendMessageRequest>,
): Promise<void> {
  if (!model || !isAgentModel(model) || modelSelectionMode === 'auto') return;
  const { resolveSendModelPin } = await import('../agents/agent-default-model');
  await resolveSendModelPin(projectId, tab.model, model, {
    worktreeId,
    chatId,
    executionHarness,
  });
}

async function planStartRefusal(
  { projectId, worktreeId }: Pick<PlanChat, 'projectId' | 'worktreeId'>,
  chatId: string,
  fromDevice = false,
  keepsPlanMode = false,
): Promise<PlanSendRefusal | undefined> {
  const target = { projectId, worktreeId, chatId };
  try {
    return await withMainHostedChatReads(target, async () => {
      const { tab, settings } = await admitPlanChat(target);
      if (runningMainHostedTurn(target, { includePending: true }))
        return new PlanSendRefusal(REASON_PLAN_BUSY);
      await assertAgentCanRun(target, tab, settings);
      const send: ChatSendMessageRequest = {
        ...target,
        ...settings,
        userMessageId: randomUUID(),
        text: PLAN_EXIT_APPROVAL_MESSAGE,
        planMode: keepsPlanMode && tab.planMode === true,
        initiationSource: 'user',
      };
      const routed = await planOnDaemon(send, fromDevice);
      await assertChatFreeOnDaemon(target);
      await assertDaemonStartsPlan(routed);
      return undefined;
    });
  } catch (error) {
    if (error instanceof PlanSendRefusal) return error;
    logMainProcessWarn(
      `[plan-send] The plan of chat ${chatId} was not approved`,
      error,
    );
    return new PlanSendRefusal(plainReason(error, REASON_PLAN_UNREAD));
  }
}

const startsUntrackedPlan = (
  { command, origin }: ChatCommandRequest,
  caller: CanopyCallerDescriptor,
  executionOptions: object | undefined,
): boolean =>
  command.type === 'chat.patch_tab_settings' &&
  command.startsUntrackedPlan === true &&
  command.patch.pendingPlanExit === null &&
  command.patch.trackedPlanReviewStatus === undefined &&
  origin === undefined &&
  executionOptions === undefined &&
  isDaemonRoutableCaller(caller);

async function untrackedPlanRefusal(
  { projectId, worktreeId }: ChatCommandRequest,
  chatId: string,
): Promise<PlanSendRefusal | undefined> {
  const target = { projectId, worktreeId, chatId };
  try {
    const { tabs } = await withMainHostedChatReads(target, () =>
      readChatTabsFile(projectId, worktreeId),
    );
    const tab = tabs.find(({ id }) => id === chatId);
    if (!tab || isTerminalBackedInterfaceMode(tab.interfaceMode))
      return undefined;
    const { providerType, model, executionHarness, modelConfig } = tab;
    const refusal = await planPromptRefusal({
      ...target,
      userMessageId: randomUUID(),
      text: PLAN_EXIT_APPROVAL_MESSAGE,
      ...(providerType && { providerType }),
      ...(model && { model }),
      ...(executionHarness && { executionHarness }),
      ...(modelConfig && { modelConfig }),
      ...(tab.modelSelectionMode && {
        modelSelectionMode: tab.modelSelectionMode,
      }),
      deferredToolsAllowed: tab.deferredToolsAllowed ?? true,
      planMode: false,
      initiationSource: 'user',
    });
    return refusal === undefined ? undefined : new PlanSendRefusal(refusal);
  } catch (error) {
    logMainProcessWarn(
      `[plan-send] The unsaved plan of chat ${chatId} was not approved`,
      error,
    );
    return new PlanSendRefusal(plainReason(error, REASON_PLAN_UNREAD));
  }
}

export async function implementationRefusal(
  chat: PlanChat,
  caller: CanopyCallerDescriptor,
): Promise<string | undefined> {
  const { tabs } = await withMainHostedChatReads(chat, () =>
    readChatTabsFile(chat.projectId, chat.worktreeId),
  );
  const tab = tabs.find(({ id }) => id === chat.chatId);
  if (!tab || isTerminalBackedInterfaceMode(tab.interfaceMode))
    return undefined;
  const fromDevice = !isDaemonRoutableCaller(caller);
  return (await planStartRefusal(chat, chat.chatId, fromDevice, true))?.message;
}

export async function pairedPlanStartRefusal(
  request: ChatCommandRequest,
  caller: CanopyCallerDescriptor,
): Promise<string | undefined> {
  const { command, projectId, worktreeId } = request;
  if (
    command.type !== 'chat.patch_tab_settings' ||
    command.patch.trackedPlanReviewStatus !== 'approved' ||
    command.expectedPendingPlanExitRequestId === undefined
  )
    return undefined;
  const chatId = command.tabId;
  const target = { projectId, worktreeId, chatId };
  const { readHostedTurnSettings } =
    await import('../canopy-runtime/daemon-chat-hosted-turn-settings');
  const read = await readHostedTurnSettings(target);
  if (read.status === 'missing') return undefined;
  if (read.status !== 'read')
    return read.busy ? SERVICE_BUSY_SEND_MESSAGE : REASON_PLAN_UNREAD;
  const { stored, answered } = read;
  if (!answered.includes('pendingPlanExitRequestId')) return REASON_PLAN_UNREAD;
  const source = stored.pendingPlanExit?.source;
  if (
    stored.pendingPlanExitRequestId !==
      command.expectedPendingPlanExitRequestId ||
    source === 'opencode' ||
    source === 'cursor' ||
    stored.trackedPlanId === undefined
  )
    return undefined;
  const { checkTerminalPlanTarget } = await import('./plan-terminal-send');
  const refusal =
    (await checkTerminalPlanTarget(target, caller, true, undefined).then(
      () => undefined,
      (error: unknown) =>
        error instanceof Error ? error.message : REASON_PLAN_UNREAD,
    )) ?? (await planStartRefusal(request, chatId, true))?.message;
  if (refusal === undefined) {
    if (stored.latestRevisionNumber !== undefined)
      holdPlanApproval(target, caller, {
        requestId: command.expectedPendingPlanExitRequestId,
        planId: stored.trackedPlanId,
        revisionNumber: stored.latestRevisionNumber,
        recordWas: { reviewStatus: 'pending' },
      });
    return undefined;
  }
  const { getTrackedPlan } = await import('../lib/plan-persistence');
  const plan = await getTrackedPlan(
    projectId,
    worktreeId,
    stored.trackedPlanId,
  ).catch(() => null);
  return plan?.reviewStatus === 'approved' && plan.linkedExecutionIds.length > 0
    ? undefined
    : refusal;
}

export async function takePlanCommand(
  request: ChatCommandRequest,
  caller: CanopyCallerDescriptor,
  executionOptions: object | undefined,
  releaseAdmission: () => void,
): Promise<ChatCommandResult | undefined> {
  const { command, commandId } = request;
  const chatId =
    command.type === 'chat.send_message'
      ? command.chatId
      : command.type === 'chat.patch_tab_settings'
        ? command.tabId
        : undefined;
  if (chatId !== undefined) forgetPlanRefusal(caller, request, chatId);
  if (isPersonsPlanSend(request, caller, executionOptions)) {
    releaseAdmission();
    const sent = await sendPlanOnce(request, caller);
    await settlePlanApproval(request, caller, sent);
    if (chatId === undefined || sent.outcome !== 'rejected' || !sent.reason)
      return sent;
    notePlanRefusal(caller, request, chatId, sent.reason);
    return { ...sent, outcome: 'conflict' };
  }
  if (command.type !== 'chat.patch_tab_settings') return undefined;
  const refusal = approvesFromElsewhere(request, caller, executionOptions)
    ? new PlanSendRefusal(REASON_ELSEWHERE)
    : closesApprovedReview(request, caller, executionOptions)
      ? await planStartRefusal(request, command.tabId)
      : startsUntrackedPlan(request, caller, executionOptions)
        ? await untrackedPlanRefusal(request, command.tabId)
        : undefined;
  if (!refusal) {
    const { expectedTrackedPlanRevision: plan } = command;
    if (plan && command.expectedPendingPlanExitRequestId !== undefined)
      holdPlanApproval({ ...request, chatId: command.tabId }, caller, {
        ...plan,
        requestId: command.expectedPendingPlanExitRequestId,
        recordWas: { reviewStatus: 'pending' },
      });
    return undefined;
  }
  notePlanRefusal(caller, request, command.tabId, refusal.message);
  return {
    commandId,
    revision: 0,
    outcome: refusal.outcome,
    entityId: command.tabId,
    reason: refusal.message,
  };
}

const underWay = new Map<string, Promise<ChatCommandResult>>();

async function sendPlanOnce(
  request: ChatCommandRequest,
  caller: CanopyCallerDescriptor,
): Promise<ChatCommandResult> {
  const { command, commandId, projectId, worktreeId } = request;
  const key = JSON.stringify([projectId, worktreeId, command]);
  let sending = underWay.get(key);
  if (!sending) {
    sending = asOneSend(() => sendPlanOnDaemonRows(request, caller)).finally(
      () => underWay.delete(key),
    );
    underWay.set(key, sending);
  }
  return { ...(await sending), commandId };
}

const isSaved = ({
  outcome,
}: NonNullable<PlanSendAttempt['answer']>): boolean =>
  outcome === 'applied' || outcome === 'already_applied';

async function sendPlanOnDaemonRows(
  request: ChatCommandRequest,
  caller: CanopyCallerDescriptor,
): Promise<ChatCommandResult> {
  const { command, commandId, projectId, worktreeId } = request;
  if (command.type !== 'chat.send_message')
    throw new Error('Expected a chat message.');
  const { chatId, userMessageId } = command;
  const target = { projectId, worktreeId, chatId };
  const { planReviewApproval, trackedPlanImplementation } = command;
  const attempt = new PlanSendAttempt(userMessageId, {
    ...(planReviewApproval && { planReviewApproval }),
    ...(trackedPlanImplementation && { trackedPlanImplementation }),
  });
  const result = (
    outcome: ChatCommandResult['outcome'],
    reason?: string,
  ): ChatCommandResult => ({
    commandId,
    revision: attempt.answer?.revision ?? 0,
    outcome,
    entityId: chatId,
    messageId: userMessageId,
    ...(reason === undefined ? {} : { reason }),
  });
  let onDaemon: DaemonRoutedPlan | undefined;
  let launchAnswers = 0;
  const startOnDaemon = async (send: DaemonRoutedPlan): Promise<void> => {
    await startPlanOnDaemon(send, caller, () => {
      launchAnswers += 1;
    });
    attempt.started = true;
  };
  const start = async (): Promise<void> => {
    if (onDaemon) return startOnDaemon(onDaemon);
    const { send, planId } = await prepare(request, command);
    const running = runningMainHostedTurn(target, { includePending: true });
    if (running?.target.userMessageId === userMessageId) return;
    if (running) throw new PlanSendRefusal(REASON_PLAN_BUSY);
    onDaemon = await daemonPlanSend(await planOnDaemon(send), planId);
    checkWindowSend(userMessageId);
    return startOnDaemon(onDaemon);
  };
  const startAgain = async (first: unknown): Promise<void> => {
    const { answer } = attempt;
    const mayRun = answer !== undefined || isLostReply(first);
    const answersBefore = launchAnswers;
    try {
      await start();
    } catch (error) {
      const again = attempt.answer === answer ? undefined : attempt.answer;
      const answered =
        launchAnswers > answersBefore ||
        (again !== undefined && (onDaemon === undefined || !isSaved(again)));
      throw mayRun && !answered ? first : error;
    }
  };
  const accepted = (): ChatCommandResult =>
    result(
      attempt.answer?.outcome === 'applied' ? 'applied' : 'already_applied',
    );
  try {
    await withMainHostedChatReads(target, () =>
      runPlanSendAttempt(attempt, () =>
        start().catch((error: unknown) => {
          if (
            (attempt.answer !== undefined && onDaemon === undefined) ||
            !isRetryableForwardError(error)
          )
            throw error;
          return startAgain(error);
        }),
      ),
    );
    return accepted();
  } catch (error) {
    if (attempt.started) return accepted();
    if (error instanceof PlanSendRefusal)
      return result(error.outcome, error.message);
    const { answer } = attempt;
    if (answer && !isSaved(answer))
      return result(answer.outcome, answer.reason);
    if (isRetryableForwardError(error) || !(error instanceof Error))
      throw error;
    logMainProcessWarn(
      `[plan-send] Message ${userMessageId} to chat ${chatId} did not start`,
      error,
    );
    return result(
      'rejected',
      plainReason(error, 'The plan could not be started. Try again.'),
    );
  }
}
