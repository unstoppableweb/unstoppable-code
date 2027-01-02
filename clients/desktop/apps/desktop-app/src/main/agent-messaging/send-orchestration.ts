import {
  AgentChatSendAttempt,
  AgentTurnUnconfirmedError,
} from '../canopy-runtime/agent-chat-send-attempt';
import {
  asOneSend,
  readRepeatingWhileBusy,
} from '../canopy-runtime/service-overload-repeat';
import {
  assertCoworkChatRootPresent,
  CoworkFolderMissingError,
} from '../lib/cowork-folder-guard';
import { randomUUID } from 'node:crypto';
import { ChatTurnBusyError } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { BotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import {
  parseChatSendAction,
  type AgentSendAcceptanceFacts,
  type InlineChatWatcherReservation,
} from '@canopy/desktop-shared/lib/chat-send-actions';
import {
  STANDALONE_CHAT_PROJECT_ID,
  type ChatCommandEnvelope,
  type ChatCreateTabCommand,
  type ChatSendAutomationDispatch,
  type ChatSendMessageRequest,
  type ChatSendTurnOverride,
} from '@canopy/desktop-shared/types';
import {
  botIdForProjectId,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import {
  buildAgentSenderRequest,
  sendingTurnBotModeOrigins,
  sendingTurnBotRecord,
  buildPipelineSenderRequest,
  changesAuthority,
  revalidateAgentSenderRequest,
  revalidatePipelineAgentOrigin,
  revalidatePipelineAuthorTarget,
  isAgentSenderContextError,
  type PipelineSenderSource,
} from './sender-context';
import { isAutomationRunSource } from './automation-run-source';
import { workflowBotChatRead } from './workflow-bot-chat-read';
import {
  AuthorizedChatNotFoundError,
  resolveAuthorizedChatTarget,
} from '../project-discovery/chat-target';
import { acceptsAgentInput } from '../project-discovery/runtime-state';
import type { BotChatAddress } from '@canopy/desktop-shared/lib/bot-discovery';
import { mergeAgentModelConfig } from '@canopy/execution-engine/lib/codex-speed';
import type { ChatReadScope } from '../project-discovery/chat-target';
import type { ProjectDiscoveryCaller } from '../project-discovery';
import { DiscoveryError } from '../project-discovery/errors';
import {
  ensureBotRegistryLoaded,
  requireBot,
  requireBotWorkspace,
  requireBotWorkspaceReady,
} from '../project-discovery/bots/registry';
import {
  admitBotEffect,
  captureBotEffectAdmission,
  resolveBotEffectTarget,
  runResolvedBotEffect,
  type BotEffectAdmission,
} from '../bots/bot-effect-admission';
import { getActiveDesktopRuntime } from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import {
  createChatCommandDispatchOptions,
  dispatchTrustedChatCommand,
} from '../canopy-runtime/core-chat-command-adapter';
import {
  automationDispatchRequestFields,
  isCreationSeed,
  withAutomationInitiation,
} from './automation-dispatch';
import { forgetFirstSenderFacts } from './first-sender-facts';
import { MessageSavedWithoutTurnError } from './message-saved-error';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getChatStateCommandPort } from '../ipc/chat-state';
import {
  withChatSendAdmission,
  type ChatSendAdmissionCheck,
} from '../services/chat-send-admission';
import {
  ChatSendCommitRefusedError,
  type ChatSendBeforeCommitCheck,
} from '../services/chat-dispatch-authorization';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import type {
  AcceptedInputReceipt,
  AgentSendRefusalCode,
  HeldInputReceipt,
  ChatSendAction,
  InlineChatWatcherReservationPort,
} from '@canopy/desktop-shared/lib/chat-send-actions';
import type {
  AppAdvisorWatcherDestination,
  ApprovalMode,
} from '@canopy/desktop-shared/types';
import type { AppAdvisorToolRuntimeSurfaces } from '../app-advisor/runtime';
import type { HostedBotSendAnswer } from '../app-advisor/hosted-bot-senders';
import type { AgentSenderRuntimeSource } from './sender-context';
import type { HeldMessage } from '../bots/bot-held-starts';
import { BackgroundExecutionRefusedError } from '../services/background-execution-refusal';
import { WatcherRegistrationRollbackError } from '../app-advisor/watcher-registration-errors';
import {
  isBotPrimaryScopeTask,
  NO_PRIMARY_CHAT_MESSAGE,
  resolveBotPrimaryAddress,
  type BotPrimary,
} from '../bots/primary-chat';

type ChatCommandPort = NonNullable<ReturnType<typeof getChatStateCommandPort>>;

function chatCommandPort(): ChatCommandPort | null {
  return getChatStateCommandPort() ?? null;
}

export type TrustedSendCaller =
  | { kind: 'project_root'; source: AgentSenderRuntimeSource }
  | { kind: 'app_advisor'; source: AgentSenderRuntimeSource }
  | { kind: 'pipeline'; source: PipelineSenderSource };

export async function authorizeAgentChatBots(
  target: { botId: string } | { projectId: string },
  trusted: TrustedSendCaller,
  caller: ProjectDiscoveryCaller,
  unknownTargetBot: 'typed' | 'hidden' = 'hidden',
): Promise<BotEffectAdmission | undefined> {
  if ('projectId' in target && isBotProjectId(target.projectId))
    throw new AgentChatSendError(
      'not_found',
      'The target chat is not available.',
    );
  const targetBotId = 'botId' in target ? target.botId : null;
  const sourceProjectId =
    trusted.kind === 'pipeline'
      ? trusted.source.agentOrigin?.projectId
      : trusted.source.projectId;
  const sourceBotId = sourceProjectId
    ? botIdForProjectId(sourceProjectId)
    : null;
  if (!targetBotId && !sourceBotId) return;
  const capture = await captureBotEffectAdmission({ caller });
  await ensureBotRegistryLoaded();
  const { requireBotAccess } = await import('../project-discovery/bots/target');
  await requireBotAccess(caller);
  try {
    return await admitBotEffect(capture, () => {
      if (targetBotId) {
        try {
          requireBot(targetBotId);
        } catch (error) {
          if (
            unknownTargetBot === 'typed' &&
            error instanceof DiscoveryError &&
            error.code === 'unknown_bot'
          )
            throw new AgentChatSendError(error.code, error.message);
          throw error;
        }
      }
      if (sourceBotId) requireBot(sourceBotId);
      return capture.withBot(targetBotId ?? sourceBotId ?? undefined);
    });
  } catch (error) {
    if (
      sourceBotId &&
      trusted.kind === 'pipeline' &&
      trusted.source.agentOrigin &&
      error instanceof DiscoveryError &&
      error.code === 'unknown_bot'
    )
      await revalidatePipelineAgentOrigin(
        trusted.source.agentOrigin,
        trusted.source.owner,
        trusted.source.agentOrigin.projectId,
      );
    throw error;
  }
}

export async function requireReadyBotForAgent(
  botId: string,
  caller: ProjectDiscoveryCaller,
): Promise<ReturnType<typeof requireBot>> {
  const admission = await captureBotEffectAdmission({ caller });
  try {
    await admitBotEffect(admission, () =>
      requireBotWorkspaceReady(botId, admission),
    );
  } catch (error) {
    await admitBotEffect(admission, () => undefined);
    throw error;
  }
  return admitBotEffect(admission.withBot(botId), () =>
    requireBotWorkspace(botId),
  );
}

export type PipelineNewChatSeed = Pick<
  ChatCreateTabCommand,
  | 'model'
  | 'providerType'
  | 'modelConfig'
  | 'planMode'
  | 'approvalMode'
  | 'pluginSelections'
  | 'interfaceMode'
>;

export type PipelineNativeGrantSeed = Pick<
  PipelineNewChatSeed,
  'approvalMode' | 'pluginSelections' | 'model'
>;

export interface AgentSendFixedIds {
  commandId: string;
  userMessageId: string;
  tabId?: string;
  reusedTab?: true;
  createTabCommandId?: string;
  steerCommandId?: string;
}

export interface AgentSendAdmission {
  check: ChatSendAdmissionCheck;
  refusal(): AgentChatSendError | undefined;
}

export interface AgentChatSendContext {
  caller: TrustedSendCaller;
  admission?: (target: ChatReadScope) => Promise<AgentSendAdmission>;
  startAdmission?: (
    task: { workspaceId: string; worktreeId: string },
    firstMessage: boolean,
    newWorktree?: boolean,
  ) => Promise<{ approvalMode: ApprovalMode; selectedRepoId?: string }>;
  startPrecheck?: (targetWorkspaceId: string) => Promise<void>;
  watcherDestination?: AppAdvisorWatcherDestination;
  watcherChatTurn?: boolean;
  turnOverride?: ChatSendTurnOverride;
  composition?: Pick<
    ChatSendMessageRequest,
    | 'fileReferences'
    | 'attachmentPaths'
    | 'attachmentPromptContexts'
    | 'inputMode'
  >;
  fixedIds?: AgentSendFixedIds;
  heldBotModeOrigins?: BotModeOrigins;
  heldStartCommit?: (tab: object) => string | undefined;
  acceptsHeld?: true;
  startedChat?: true;
  newChatSeed?: PipelineNewChatSeed;
  nativeGrant?: PipelineNativeGrantSeed;
  onChatResolved?: (chat: {
    chatId: string;
    created: boolean;
  }) => Promise<void>;
  plannedTaskId?: string;
  toolUseId?: string;
  surfaces?: AppAdvisorToolRuntimeSurfaces;
  automationDispatch?: ChatSendAutomationDispatch;
  reuseStarterChat?: true;
  newChat?: true;
  primaryScopeTab?: true;
  ownTaskPrimaryTab?: true;
  watchers?: InlineChatWatcherReservationPort;
  beforeCommit?: ChatSendBeforeCommitCheck;
}

export class AgentChatSendError extends Error {
  constructor(
    readonly code: AgentSendRefusalCode,
    message: string,
    cause?: Error,
  ) {
    super(message);
    if (cause) Object.defineProperty(this, 'cause', { value: cause });
    this.name = 'AgentChatSendError';
  }
}

export function isAgentChatSendError(
  error: unknown,
): error is AgentChatSendError {
  return error instanceof AgentChatSendError;
}

const DEFINITE_REFUSALS: ReadonlySet<string> = new Set([
  'invalid_argument',
  'permission_denied',
  'failed_precondition',
  'capability_unavailable',
]);

export function isDefiniteOperationRefusal(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    DEFINITE_REFUSALS.has(error.payload.kind) &&
    error.payload.retry.kind === 'never'
  );
}

export async function dispatchAgentChatSend(
  action: ChatSendAction,
  context: AgentChatSendContext & { acceptsHeld: true },
): Promise<AcceptedInputReceipt | HeldInputReceipt>;
export async function dispatchAgentChatSend(
  action: ChatSendAction,
  context: AgentChatSendContext & { acceptsHeld?: undefined },
): Promise<AcceptedInputReceipt>;
export async function dispatchAgentChatSend(
  action: ChatSendAction,
  context: AgentChatSendContext,
): Promise<AcceptedInputReceipt | HeldInputReceipt>;
export async function dispatchAgentChatSend(
  action: ChatSendAction,
  context: AgentChatSendContext,
): Promise<AcceptedInputReceipt | HeldInputReceipt> {
  try {
    return await asOneSend(() => sendReadingChangedApprovals(action, context));
  } catch (error) {
    if (error instanceof CoworkFolderMissingError)
      throw new AgentChatSendError(error.code, error.message, error);
    if (isAgentSenderContextError(error)) {
      const hidden =
        error.code === 'owner_boundary' ||
        error.code === 'authorization_conflict';
      throw new AgentChatSendError(
        hidden ? 'not_found' : error.code,
        hidden ? 'The target chat is not available.' : error.message,
        !hidden && error.cause instanceof Error ? error.cause : undefined,
      );
    }
    if (error instanceof DiscoveryError)
      throw new AgentChatSendError(
        error.code === 'advisor_access_disabled'
          ? 'advisor_access_disabled'
          : error.code === 'unsupported_action'
            ? 'unsupported_action'
            : 'not_found',
        error.code === 'unsupported_action'
          ? error.message
          : 'The target chat is not available.',
        error,
      );
    throw error;
  }
}

const unsentRefusals = new WeakSet<Error>();

export function isUnsentRefusal(error: unknown): boolean {
  return (
    error instanceof ChatSendCommitRefusedError ||
    isDefiniteOperationRefusal(error) ||
    (error instanceof Error && unsentRefusals.has(error))
  );
}

const CHANGED_APPROVALS_ATTEMPTS = 3;

const admissionRefusals = new WeakSet<AgentChatSendError>();

function admissionRefusal(error: AgentChatSendError): AgentChatSendError {
  admissionRefusals.add(error);
  return error;
}

async function sendReadingChangedApprovals(
  action: ChatSendAction,
  context: AgentChatSendContext,
): Promise<AcceptedInputReceipt | HeldInputReceipt> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await send(action, context);
    } catch (error) {
      if (
        attempt >= CHANGED_APPROVALS_ATTEMPTS ||
        action.type !== 'projects.send_message' ||
        !context.admission ||
        context.startedChat ||
        context.fixedIds ||
        !(error instanceof AgentChatSendError) ||
        !admissionRefusals.has(error) ||
        error.code !== 'stale_ui_state'
      )
        throw error;
      logMainProcessWarn(
        `[agent-send] ${error.message} Reading the approvals again (attempt ${attempt + 1} of ${CHANGED_APPROVALS_ATTEMPTS}).`,
      );
    }
  }
}

async function send(
  input: ChatSendAction,
  context: AgentChatSendContext,
): Promise<AcceptedInputReceipt | HeldInputReceipt> {
  const parsed = parseChatSendAction(input);
  if (!parsed.ok)
    throw new AgentChatSendError('validation_failed', parsed.message);
  const action = parsed.action;
  const trusted = context.caller;
  const pipeline = trusted.kind === 'pipeline' ? trusted.source : undefined;
  let source: AgentSenderRuntimeSource | undefined;
  let caller: ProjectDiscoveryCaller;
  if (trusted.kind === 'pipeline') {
    if (action.watchers?.length)
      throw new AgentChatSendError(
        'unsupported_action',
        'A pipeline send cannot register completion watchers.',
      );
    caller = pipelineDiscoveryCaller(trusted.source);
  } else {
    source = await canonicalSource(trusted.source);
    if ((trusted.kind === 'app_advisor') !== isBotProjectId(source.projectId))
      throw new AgentChatSendError(
        'validation_failed',
        'The trusted sender runtime is inconsistent.',
      );
    caller =
      trusted.kind === 'app_advisor'
        ? { kind: 'app_advisor', chatId: source.chatId }
        : { kind: 'project_agent', ...source };
  }
  const effectTarget = resolveBotEffectTarget(action);
  if (effectTarget.kind === 'unresolved' && action.type !== 'bots.send_message')
    throw new AgentChatSendError(
      'not_found',
      'The target chat is not available.',
    );
  const botAdmission = await authorizeAgentChatBots(
    action,
    trusted,
    caller,
    'typed',
  );
  if (effectTarget.kind === 'unresolved')
    throw new AgentChatSendError(
      'not_found',
      'The target chat is not available.',
    );
  const override = context.turnOverride;
  if (pipeline?.agentOrigin && override && changesAuthority(override))
    throw new AgentChatSendError(
      'authorization_conflict',
      'An agent-originated run cannot change the target chat’s model, plan mode, plugins or approvals.',
    );
  if (override && !pipeline)
    throw new AgentChatSendError(
      'validation_failed',
      'Only a pipeline send carries per-turn settings.',
    );
  if (
    context.automationDispatch &&
    (pipeline === undefined || !isAutomationRunSource(pipeline))
  )
    throw new AgentChatSendError(
      'validation_failed',
      'Only an automation’s own send carries automation dispatch facts.',
    );
  const automationDispatch =
    context.automationDispatch && pipeline
      ? withAutomationInitiation(
          context.automationDispatch,
          pipeline,
          action.type === 'bots.send_message' ? 'bot' : 'project',
          isCreationSeed(context.newChatSeed),
        )
      : context.automationDispatch;
  const automationBotSettings =
    pipeline !== undefined &&
    isAutomationRunSource(pipeline) &&
    !pipeline.agentOrigin;
  if (
    override &&
    action.type === 'bots.send_message' &&
    !automationBotSettings &&
    !appliesToBotChat(override)
  )
    throw new AgentChatSendError(
      'unsupported_action',
      'Orchestrator chats accept only thinking effort, fast mode, plan mode and approval mode.',
    );
  const target = await (
    action.type === 'projects.send_message'
      ? resolveAuthorizedChatTarget(
          {
            projectId: action.projectId,
            taskId: action.taskId,
            chatId: action.chatId,
          },
          caller,
        )
      : resolveBotTarget(action, caller, botAdmission)
  ).catch(async (error: unknown) => {
    if (pipeline?.agentOrigin && error instanceof AuthorizedChatNotFoundError)
      await revalidatePipelineAuthorTarget(pipeline, action);
    throw error;
  });
  const sendAdmission =
    'primary' in target && target.primary !== undefined
      ? botAdmission?.withBot(target.address.botId, target.primary)
      : botAdmission;
  if (!target.acceptsInput)
    throw new AgentChatSendError(
      'not_found',
      'The target chat is not available.',
    );
  if (
    action.type === 'projects.send_message' &&
    target.projectType === 'cowork' &&
    action.queueForSetup !== undefined
  )
    throw new AgentChatSendError(
      'unsupported_action',
      'Setup queuing is only supported for code targets.',
    );
  await assertCoworkChatRootPresent(
    target.scope.workspaceId,
    target.scope.worktreeId,
  );
  if (
    source &&
    source.projectId === target.scope.workspaceId &&
    source.worktreeId === target.scope.worktreeId &&
    source.chatId === target.scope.chatId
  )
    throw new AgentChatSendError(
      'unsupported_action',
      'A chat cannot send a message to itself.',
    );
  if (
    trusted.kind === 'app_advisor' &&
    action.type === 'projects.send_message' &&
    context.heldStartCommit === undefined
  ) {
    const scope = target.scope;
    const brief =
      context.acceptsHeld &&
      source &&
      !action.watchers?.length &&
      !context.composition &&
      !context.fixedIds
        ? { source, action }
        : undefined;
    const held = await runResolvedBotEffect(effectTarget, sendAdmission, () =>
      holdBotSendToHeldTask(scope, brief),
    );
    if (held)
      return {
        address:
          'botId' in target.address
            ? {
                projectId: action.projectId,
                taskId: action.taskId,
                chatId: action.chatId,
              }
            : target.address,
        disposition: 'held',
        held: { reason: 'bot_work_limit', message: held },
      };
  }
  const userMessageId = context.fixedIds?.userMessageId ?? randomUUID();
  const commandId = context.fixedIds?.commandId ?? randomUUID();
  const port = chatCommandPort();
  if (!port)
    throw new AgentChatSendError(
      'target_not_ready',
      'Chat command dispatch is unavailable.',
    );
  const replayed = context.fixedIds
    ? (
        await port.getCommandReceipt?.({
          projectId: target.scope.workspaceId,
          worktreeId: target.scope.worktreeId,
          commandId,
        })
      )?.agentSendAcceptance
    : undefined;
  if (replayed) {
    if (replayed.acceptedInputId !== userMessageId)
      throw new AgentChatSendError(
        'validation_failed',
        'The replayed command belongs to another message.',
      );
    return await runResolvedBotEffect(effectTarget, botAdmission, () =>
      acceptedReceipt(target.address, replayed, []),
    );
  }
  const pipelineFields = pipeline
    ? await buildPipelineSenderRequest(
        pipeline,
        userMessageId,
        target.scope.workspaceId,
      )
    : undefined;
  const admission =
    action.type !== 'projects.send_message'
      ? undefined
      : context.admission && !context.startedChat
        ? await context.admission(target.scope).catch((error: unknown) => {
            throw error instanceof AgentChatSendError
              ? admissionRefusal(error)
              : error;
          })
        : context.heldStartCommit
          ? heldStartAdmission(context.heldStartCommit)
          : undefined;
  const fields =
    pipelineFields ??
    (source
      ? await buildAgentSenderRequest(
          source,
          userMessageId,
          target.scope.workspaceId,
          context.heldBotModeOrigins ?? (await sendingTurnBotRecord(source)),
        )
      : {});
  const composition = {
    ...(context.composition?.fileReferences
      ? { fileReferences: context.composition.fileReferences }
      : {}),
    ...(context.composition?.attachmentPaths
      ? { attachmentPaths: context.composition.attachmentPaths }
      : {}),
    ...(context.composition?.attachmentPromptContexts
      ? {
          attachmentPromptContexts:
            context.composition.attachmentPromptContexts,
        }
      : {}),
    ...(context.composition?.inputMode
      ? { inputMode: context.composition.inputMode }
      : {}),
  };
  const request: ChatSendMessageRequest = {
    projectId: target.scope.workspaceId,
    worktreeId: target.scope.worktreeId,
    chatId: target.scope.chatId,
    userMessageId,
    text: action.text,
    ...fields,
    ...composition,
    ...(action.type === 'projects.send_message' && action.queueForSetup
      ? {
          agentSendSetup: {
            version: 1 as const,
            ...(context.startedChat ? { startedChat: true as const } : {}),
          },
        }
      : {}),
  };
  await revalidateAgentSenderRequest(request);
  const envelope: ChatCommandEnvelope = {
    schemaVersion: 1,
    commandId,
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    command: {
      type: 'chat.send_message',
      chatId: request.chatId,
      userMessageId,
      text: request.text,
      ...fields,
      ...composition,
      ...(request.agentSendSetup
        ? { agentSendSetup: request.agentSendSetup }
        : {}),
      ...(override ? { turnOverride: override } : {}),
      ...(automationDispatch ? { automationDispatch } : {}),
    },
  };
  let acceptance: AgentSendAcceptanceFacts | undefined;
  const executionOptions = {
    onAgentSendAccepted: (facts: AgentSendAcceptanceFacts): void => {
      acceptance = facts;
    },
    ...(context.beforeCommit ? { beforeCommit: context.beforeCommit } : {}),
  };
  const watchers = action.watchers?.length
    ? (context.watchers ??
      (await import('../app-advisor/watchers')).getAppAdvisorWatcherService())
    : undefined;
  let reservation: InlineChatWatcherReservation | undefined;
  if (watchers) {
    const destination = context.watcherDestination;
    const chatTurn = context.watcherChatTurn;
    if (!destination || chatTurn === undefined)
      throw new AgentChatSendError(
        'validation_failed',
        'Completion watchers need the calling chat.',
      );
    let reserved: Awaited<
      ReturnType<typeof watchers.reserveInlineChatWatchers>
    >;
    try {
      reserved = await runResolvedBotEffect(effectTarget, sendAdmission, () =>
        watchers.reserveInlineChatWatchers({
          destination,
          recipient: { kind: 'root' },
          createdByToolUseId: context.toolUseId,
          target: target.address,
          entries: action.watchers ?? [],
          acceptedInputId: userMessageId,
          commandId,
          chatTurn,
        }),
      );
    } catch (error) {
      if (error instanceof BackgroundExecutionRefusedError)
        throw new AgentChatSendError(
          'policy_blocked',
          `Not sent. ${error.message}`,
          error,
        );
      throw error;
    }
    if (!reserved.ok)
      throw new AgentChatSendError(reserved.code, reserved.error);
    reservation = reserved.reservation;
  }
  const cancelReservation = async (): Promise<void> => {
    if (!reservation || !watchers) return;
    try {
      await watchers.cancelInlineChatWatchers(reservation.reservationId);
    } catch (error) {
      logMainProcessWarn(
        '[agent-send] The watchers of a refused message stay reserved:',
        error,
      );
    }
  };
  let definitelyRefused = false;
  let unconfirmedByBot = false;
  const throughHostedBot = async (
    deliver: (assertCurrent: () => void) => Promise<HostedBotSendAnswer>,
  ): Promise<void> => {
    const sent = await runResolvedBotEffect(
      effectTarget,
      sendAdmission,
      async (assertCurrent) => {
        const answer = await deliver(() => {
          context.beforeCommit?.();
          assertCurrent();
        });
        if (answer.kind === 'routed')
          executionOptions.onAgentSendAccepted({
            acceptedInputId: userMessageId,
            disposition: 'started',
            acceptedAt: new Date().toISOString(),
          });
        return answer;
      },
    );
    if (sent.kind === 'routed') return;
    const looksForIt =
      sent.kind === 'refused'
        ? context.fixedIds !== undefined
        : sent.kind === 'unconfirmed' && automationDispatch !== undefined;
    const held: boolean | 'unread' = looksForIt
      ? await agentSendHeld(request, { commandId, userMessageId }).catch(
          (error: unknown) => {
            logMainProcessWarn(
              `[agent-send] Whether chat ${request.chatId} already has message ${userMessageId} could not be read:`,
              error,
            );
            return 'unread' as const;
          },
        )
      : false;
    if (sent.kind === 'refused' && held === false) {
      forgetFirstSenderFacts(request);
      definitelyRefused = true;
      const refusal = hostedBotRefusal(sent.error);
      if (refusal instanceof Error) unsentRefusals.add(refusal);
      throw refusal;
    }
    unconfirmedByBot = true;
    if (sent.kind === 'saved' || (automationDispatch && held === true))
      throw new MessageSavedWithoutTurnError(userMessageId, sent.error);
    throw Object.assign(
      new Error(
        'Whether the Bot chat took this message could not be confirmed. Check the chat before sending it again.',
      ),
      { cause: sent.error },
    );
  };
  try {
    if (action.type === 'projects.send_message') {
      const dispatch = (): ReturnType<typeof dispatchTrustedChatCommand> =>
        dispatchTrustedChatCommand(envelope, {
          ...createChatCommandDispatchOptions(port, getActiveDesktopRuntime(), {
            principalId: 'local-desktop-user',
            clientInstanceId: 'agent-chat-send',
            authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
            interfaceKind: 'mcp',
            grants: ['core.chat.write'],
          }),
          executionOptions,
        });
      const result = admission
        ? await withChatSendAdmission(
            {
              projectId: request.projectId,
              worktreeId: request.worktreeId,
              chatId: request.chatId,
              userMessageId,
            },
            admission.check,
            dispatch,
          )
        : await dispatch();
      if (
        result.outcome !== 'applied' &&
        result.outcome !== 'already_applied'
      ) {
        definitelyRefused = true;
        const refusal = admission?.refusal();
        if (refusal) throw admissionRefusal(refusal);
        throw new AgentChatSendError(
          result.outcome === 'not_found' ? 'not_found' : 'target_not_ready',
          result.reason ?? 'The target refused this input.',
        );
      }
    } else if (source) {
      try {
        await runResolvedBotEffect(
          effectTarget,
          sendAdmission,
          () => undefined,
        );
      } catch (error) {
        definitelyRefused = true;
        throw error;
      }
      const { sendHostedBotCanopyAgent } =
        await import('../app-advisor/hosted-bot-senders');
      await throughHostedBot((assertCurrent) =>
        sendHostedBotCanopyAgent(request, assertCurrent),
      );
    } else {
      const { buildExistingTabDispatchOptions } =
        await import('../services/chat-service');
      const settings = await buildExistingTabDispatchOptions(
        request.projectId,
        request.worktreeId,
        request.chatId,
        workflowBotChatRead(pipeline),
      );
      const message = {
        ...request,
        ...settings,
        ...botTurnSettings(override, settings, automationBotSettings),
        ...automationDispatchRequestFields(automationDispatch),
      };
      try {
        await runResolvedBotEffect(
          effectTarget,
          sendAdmission,
          () => undefined,
        );
      } catch (error) {
        definitelyRefused = true;
        throw error;
      }
      const { sendHostedBotWorkflow } =
        await import('../app-advisor/hosted-bot-senders');
      await throughHostedBot((assertCurrent) =>
        sendHostedBotWorkflow(message, settings, assertCurrent),
      );
    }
    if (!acceptance)
      acceptance = (await port.getCommandReceipt?.(envelope))
        ?.agentSendAcceptance;
    if (!acceptance)
      throw new Error(
        'Agent send acceptance could not be confirmed; do not resend this input.',
      );
  } catch (error) {
    if (error instanceof ChatSendCommitRefusedError) {
      await cancelReservation();
      throw error;
    }
    if (
      unconfirmedByBot ||
      error instanceof AgentTurnUnconfirmedError ||
      error instanceof MessageSavedWithoutTurnError
    )
      throw error;
    if (!acceptance) {
      try {
        acceptance = (await port.getCommandReceipt?.(envelope))
          ?.agentSendAcceptance;
      } catch {}
    }
    if (
      !acceptance &&
      !definitelyRefused &&
      !(error instanceof AgentChatSendError) &&
      !(error instanceof ChatSendCommitRefusedError) &&
      !isAgentSenderContextError(error)
    ) {
      logMainProcessWarn(
        `[agent-send] Send ${commandId} to chat ${request.chatId} failed after dispatch; confirming from chat state:`,
        error,
      );
      acceptance = automationDispatch
        ? await settledAutomationSend(request)
        : await acceptanceFromChatState(request).catch(() => undefined);
    }
    if (!acceptance) {
      if (
        definitelyRefused ||
        error instanceof AgentChatSendError ||
        error instanceof CoworkFolderMissingError ||
        isAgentSenderContextError(error) ||
        isDefiniteOperationRefusal(error)
      )
        await cancelReservation();
      throw error;
    }
  }
  if (
    action.type === 'projects.send_message' &&
    automationDispatch?.presentation === 'foreground'
  )
    await activateAutomationTarget(port, request);
  const watcherReceipts =
    reservation && watchers
      ? await watchers
          .confirmInlineChatWatchers(reservation.reservationId, acceptance)
          .catch((error: unknown) => {
            if (error instanceof WatcherRegistrationRollbackError) throw error;
            logMainProcessWarn(
              '[agent-send] Watcher confirmation failed after input acceptance:',
              error,
            );
            return [];
          })
      : [];
  const accepted = acceptance;
  return await runResolvedBotEffect(
    effectTarget,
    action.type === 'bots.send_message' ? botAdmission : undefined,
    () => acceptedReceipt(target.address, accepted, watcherReceipts),
  );
}

async function holdBotSendToHeldTask(
  scope: { workspaceId: string; worktreeId: string; chatId: string },
  brief:
    | {
        source: AgentSenderRuntimeSource;
        action: Extract<ChatSendAction, { type: 'projects.send_message' }>;
      }
    | undefined,
): Promise<string | undefined> {
  const { BOT_HELD_BRIEF_MESSAGE, holdBotTaskMessage } =
    await import('../bots/bot-work-limit');
  let outcome: Awaited<ReturnType<typeof holdBotTaskMessage>>;
  try {
    outcome = await holdBotTaskMessage(
      scope.workspaceId,
      scope.worktreeId,
      brief &&
        (async (): Promise<HeldMessage> => ({
          source: brief.source,
          chatId: scope.chatId,
          text: brief.action.text,
          commandId: randomUUID(),
          userMessageId: randomUUID(),
          botModeOrigins: await sendingTurnBotModeOrigins(brief.source),
          ...(brief.action.queueForSetup
            ? { queueForSetup: true as const }
            : {}),
        })),
    );
  } catch {
    throw new AgentChatSendError(
      'target_not_ready',
      "Whether this task is waiting for a free slot couldn't be read. Try again shortly.",
    );
  }
  if (outcome === 'send') return undefined;
  if (outcome === 'held') return BOT_HELD_BRIEF_MESSAGE;
  throw new AgentChatSendError('target_not_ready', outcome.refused);
}

function heldStartAdmission(
  check: (tab: object) => string | undefined,
): AgentSendAdmission {
  let refusal: string | undefined;
  return {
    check: (tab) => {
      refusal = check(tab);
      return refusal;
    },
    refusal: () =>
      refusal === undefined
        ? undefined
        : new AgentChatSendError('target_not_ready', refusal),
  };
}

export async function agentSendHeld(
  target: { projectId: string; worktreeId: string; chatId: string | null },
  ids: { commandId: string; userMessageId: string },
): Promise<boolean> {
  const port = chatCommandPort();
  if (!port) throw new Error('Chat command dispatch is unavailable.');
  const receipt = (
    await port.getCommandReceipt?.({
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      commandId: ids.commandId,
    })
  )?.agentSendAcceptance;
  if (receipt) return receipt.acceptedInputId === ids.userMessageId;
  if (target.chatId === null) return false;
  const request = {
    projectId: target.projectId,
    worktreeId: target.worktreeId,
    chatId: target.chatId,
    userMessageId: ids.userMessageId,
  };
  return (
    (await readRepeatingWhileBusy(() => acceptanceFromChatState(request))) !==
    undefined
  );
}

async function acceptanceFromChatState(
  request: Pick<
    ChatSendMessageRequest,
    'projectId' | 'worktreeId' | 'chatId' | 'userMessageId'
  >,
): Promise<AgentSendAcceptanceFacts | undefined> {
  const { findDaemonChatMessage } =
    await import('../canopy-runtime/daemon-chat-message-lookup');
  const found = await findDaemonChatMessage(request, request.userMessageId);
  if (!found) return undefined;
  const facts = {
    acceptedInputId: request.userMessageId,
    acceptedAt: new Date().toISOString(),
  };
  return found.kind === 'queued'
    ? {
        ...facts,
        disposition: 'queued',
        queuedMessageId: found.queuedMessageId,
      }
    : { ...facts, disposition: 'started' };
}

async function settledAutomationSend(
  request: Parameters<typeof acceptanceFromChatState>[0],
): Promise<AgentSendAcceptanceFacts | undefined> {
  const { userMessageId } = request;
  const { settleHeldMessage } =
    await import('../services/schedule-message-daemon-send');
  const attempt = new AgentChatSendAttempt(userMessageId);
  await settleHeldMessage(request, attempt).catch((error: unknown) => {
    throw new MessageSavedWithoutTurnError(userMessageId, error);
  });
  return attempt.acceptance;
}

function hostedBotRefusal(error: unknown): unknown {
  return error instanceof CanopyOperationError ||
    error instanceof ChatTurnBusyError
    ? new AgentChatSendError('target_not_ready', error.message, error)
    : error;
}

function acceptedReceipt(
  address: AcceptedInputReceipt['address'],
  acceptance: AgentSendAcceptanceFacts,
  watcherReceipts: AcceptedInputReceipt['watcherReceipts'],
): AcceptedInputReceipt {
  const base = {
    address,
    acceptedAt: acceptance.acceptedAt,
    watcherReceipts,
  };
  if (acceptance.disposition === 'queued') {
    if (!acceptance.queuedMessageId)
      throw new Error('Queued acceptance is missing its host queue identity.');
    return {
      ...base,
      disposition: 'queued',
      queuedMessageId: acceptance.queuedMessageId,
      messageId: acceptance.acceptedInputId,
    };
  }
  return {
    ...base,
    disposition: 'started',
    messageId: acceptance.acceptedInputId,
  };
}

async function activateAutomationTarget(
  port: ChatCommandPort,
  request: Pick<ChatSendMessageRequest, 'projectId' | 'worktreeId' | 'chatId'>,
): Promise<void> {
  try {
    await dispatchTrustedChatCommand(
      {
        schemaVersion: 1,
        commandId: randomUUID(),
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        command: { type: 'chat.activate_tab', tabId: request.chatId },
      },
      createChatCommandDispatchOptions(port, getActiveDesktopRuntime(), {
        principalId: 'local-desktop-user',
        clientInstanceId: 'agent-chat-send',
        authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
        interfaceKind: 'mcp',
        grants: ['core.chat.write'],
      }),
    );
  } catch (error) {
    logMainProcessWarn(
      `[agent-send] Could not bring automation chat ${request.chatId} forward:`,
      error,
    );
  }
}

export function pipelineDiscoveryCaller(
  source: PipelineSenderSource,
): Extract<ProjectDiscoveryCaller, { kind: 'pipeline' }> {
  return {
    kind: 'pipeline',
    owner: source.owner,
    ...(source.agentOrigin ? { agentOrigin: source.agentOrigin } : {}),
  };
}

function appliesToBotChat(override: ChatSendTurnOverride): boolean {
  return (
    override.model === undefined &&
    override.providerType === undefined &&
    override.executionHarness === undefined &&
    override.resetRuntime === undefined &&
    override.pluginSelections === undefined
  );
}

function botTurnSettings(
  override: ChatSendTurnOverride | undefined,
  settings: Pick<ChatSendMessageRequest, 'modelConfig'>,
  automation: boolean,
): Partial<ChatSendMessageRequest> {
  if (!override) return {};
  if (automation)
    return {
      turnOverride: override,
      ...(override.resetRuntime
        ? {
            sdkSessionId: undefined,
            globalInstructionsSnapshot: undefined,
            codexReconstructionSeedId: undefined,
            claudeForkSession: undefined,
            claudeForkResumeAt: undefined,
            claudeForkStartsFresh: undefined,
            providerType: override.providerType,
            executionHarness: override.executionHarness,
          }
        : {}),
      ...(override.model ? { model: override.model } : {}),
      ...(override.modelConfig ? { modelConfig: override.modelConfig } : {}),
      ...(override.planMode !== undefined
        ? { planMode: override.planMode }
        : {}),
      ...(override.approvalMode ? { approvalMode: override.approvalMode } : {}),
      ...(override.pluginSelections
        ? { pluginSelections: override.pluginSelections }
        : {}),
    };
  return {
    turnOverride: override,
    ...(override.modelConfig
      ? {
          modelConfig: mergeAgentModelConfig(
            settings.modelConfig,
            override.modelConfig,
          ),
        }
      : {}),
    ...(override.planMode !== undefined ? { planMode: override.planMode } : {}),
    ...(override.approvalMode ? { approvalMode: override.approvalMode } : {}),
  };
}

export async function canonicalSource(
  source: AgentSenderRuntimeSource,
): Promise<AgentSenderRuntimeSource> {
  const projectId = resolveCoworkWorkspaceId(
    source.projectId === STANDALONE_CHAT_PROJECT_ID
      ? source.worktreeId
      : source.projectId,
  );
  if (projectId === source.projectId) return source;
  const { resolveWorkEntryForChat } =
    await import('../lib/cowork-work-entries');
  const owner = await resolveWorkEntryForChat(projectId, source.chatId);
  if (!owner.entryId || owner.archivedInEntryId)
    throw new AgentChatSendError(
      'not_found',
      'The sender chat is not available.',
    );
  return { projectId, worktreeId: owner.entryId, chatId: source.chatId };
}

async function resolveBotTarget(
  action: Extract<ChatSendAction, { type: 'bots.send_message' }>,
  caller: ProjectDiscoveryCaller,
  carriedAdmission: BotEffectAdmission | undefined,
): Promise<{
  address: BotChatAddress;
  projectType: 'cowork';
  scope: ChatReadScope;
  acceptsInput: boolean;
  primary?: BotPrimary;
}> {
  const { readBotEntries } = await import('../project-discovery/bots/target');
  const admission =
    carriedAdmission ??
    (await captureBotEffectAdmission({ caller, botId: action.botId }));
  const bot = await requireReadyBotForAgent(action.botId, caller);
  const resolved = resolveBotPrimaryAddress(action);
  if (resolved.kind === 'no_primary')
    throw new AgentChatSendError('not_found', NO_PRIMARY_CHAT_MESSAGE);
  const address = resolved.address;
  const taskIds = new Set(
    (await readBotEntries(bot.botId)).map((entry) => entry.id),
  );
  const targetAdmission = admission.withBot(
    bot.botId,
    resolved.kind === 'primary' ? resolved.primary : undefined,
  );
  await admitBotEffect(targetAdmission, () => undefined);
  const knownTask = (taskId: string): boolean =>
    isBotPrimaryScopeTask(bot.botId, taskId) || taskIds.has(taskId);
  if (!knownTask(action.taskId) || !knownTask(address.taskId))
    throw new AuthorizedChatNotFoundError('The target chat is not available.');
  const { readTaskRuntimeSnapshot } =
    await import('../project-discovery/runtime-state');
  const snapshot = await readTaskRuntimeSnapshot(bot.projectId, address.taskId);
  const tab = snapshot.tabsFile.tabs.find(
    (candidate) => candidate.id === address.chatId && candidate.kind !== 'file',
  );
  if (!tab)
    throw new AuthorizedChatNotFoundError('The target chat is not available.');
  return admitBotEffect(targetAdmission, () => ({
    address: { botId: bot.botId, taskId: address.taskId, chatId: tab.id },
    projectType: 'cowork' as const,
    scope: {
      workspaceId: bot.projectId,
      worktreeId: address.taskId,
      chatId: tab.id,
    },
    acceptsInput: acceptsAgentInput({
      kind: tab.kind,
      readOnly: tab.readOnly,
      stale: tab.staleSessionDetected !== undefined,
    }),
    ...(resolved.kind === 'primary' ? { primary: resolved.primary } : {}),
  }));
}
