import { randomUUID } from 'node:crypto';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
} from '@canopy/core-runtime/runtime/errors';
import type {
  ChatCommandExecutionOptions,
  ChatCommandRequest,
  ChatCommandResult,
  ChatSendMessageRequest,
  ChatStateSnapshot,
  McpQuestionAnswer,
  PersistedPendingQuestion,
} from '@canopy/desktop-shared/types';
import type {
  CanopyCallerDescriptor,
  CoreChatQuestionRespondParamsSchema,
  CoreChatTurnLaunchIntent,
} from '@canopy/protocol/canopy-core';
import { isTerminalBackedInterfaceMode } from '@canopy/desktop-shared/types';
import { CORE_CHAT_HOSTED_TURN_BASE_FIELDS } from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { readCodexSpeedRecord } from '@canopy/execution-engine/lib/codex-speed';
import type { z } from 'zod';
import {
  dismissOutcome,
  dismissResult,
  lostReply,
  NONE_SAVED,
  refusalReason,
  refusedResult,
  SETTINGS_MOVED,
  wireAnswers,
  type QuestionCommandOptions,
  type QuestionCommandRequest,
} from './daemon-async-question-answer';
import { daemonRunsBotTurns } from './daemon-bot-turns-switch';
import { remoteBridgeOfCaller } from './desktop-ipc-caller';
import { mainHeldChatQuestion } from './main-held-questions';
import {
  assertChatPairingAuthorized,
  CHAT_ANSWER_AUTHORIZATION_REVOKED_MESSAGE,
  CHAT_ANSWER_WAIT_CLOSED_MESSAGE,
} from '../services/chat-dispatch-authorization';

type RespondParams = Omit<
  z.input<typeof CoreChatQuestionRespondParamsSchema>,
  'scope'
>;
type PairedSender = NonNullable<RespondParams['pairedSender']>;

const PAIRED_OPTION_KEYS: ReadonlySet<string> = new Set([
  'remoteController',
  'oneWindowController',
  'legacyCodexEffort',
  'remoteInput',
  'remoteSenderLabel',
  'remoteHoldOwner',
  'canCommitSend',
  'canCommitSettings',
  'canCommitCreate',
] satisfies (keyof ChatCommandExecutionOptions)[]);

interface PairedController {
  readonly controllerDeviceId: string;
  readonly bridgeId: number;
  readonly canCommit: () => boolean;
}

export function pairedQuestionController(
  request: ChatCommandRequest,
  caller: CanopyCallerDescriptor | undefined,
  options: ChatCommandExecutionOptions | undefined,
): PairedController | undefined {
  const bridge = caller && remoteBridgeOfCaller(caller);
  if (
    !bridge ||
    bridge.bridgeId === null ||
    caller.interfaceKind !== 'desktop' ||
    !caller.grants.includes('core.chat.write') ||
    request.origin === 'portal' ||
    request.expectedRevision !== undefined ||
    request.expectedTabRevision !== undefined ||
    (isBotProjectId(request.projectId) &&
      (!daemonRunsBotTurns() ||
        !('questionId' in request.command) ||
        mainHeldChatQuestion(
          request.command.questionId,
          request.command.chatId,
        ) !== undefined)) ||
    options?.remoteController !== true ||
    options.remoteInput !== true ||
    !options.canCommitSend ||
    !Object.keys(options).every((key) => PAIRED_OPTION_KEYS.has(key))
  )
    return undefined;
  return {
    controllerDeviceId: bridge.controllerDeviceId,
    bridgeId: bridge.bridgeId,
    canCommit: options.canCommitSend,
  };
}

async function pairedSenderOf({
  controllerDeviceId,
  bridgeId,
  canCommit,
}: PairedController): Promise<PairedSender> {
  const [{ initiatingBridge }, { remoteBridgeSenderLabel }] = await Promise.all(
    [
      import('./daemon-chat-main-hosted-bridge'),
      import('../remote-control/host/remote-sender-label'),
    ],
  );
  const bridge = await initiatingBridge(canCommit);
  if (
    bridge.bridgeId !== bridgeId ||
    bridge.controllerDeviceId !== controllerDeviceId
  )
    throw canopyCapabilityUnavailableError();
  const senderLabel = remoteBridgeSenderLabel({ id: bridge.bridgeId });
  return { ...bridge, ...(senderLabel && { senderLabel }) };
}

const PERSISTENT_EFFORT_REFUSAL =
  'This chat uses Persistent effort. Choose another effort on the paired computer.';

async function storedLaunchIntent(
  state: ChatStateSnapshot,
  request: QuestionCommandRequest,
): Promise<CoreChatTurnLaunchIntent> {
  const { chatId } = request.command;
  const chat = {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    chatId,
    userMessageId: `answer-${request.commandId}`,
  };
  const [
    { desktopPeer },
    { readHostedTurnSettings },
    { resolveCommittedChatApprovalMode },
    { hasPersistentEffort },
  ] = await Promise.all([
    import('./daemon-chat-main-hosted-peer'),
    import('./daemon-chat-hosted-turn-settings'),
    import('../lib/chat-turn-approval-authority'),
    import('../remote-control/host/persistent-effort-compatibility'),
  ]);
  const read = await readHostedTurnSettings(chat, { askOnce: true });
  const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
  if (
    read.status !== 'read' ||
    !tab ||
    read.unreadable.length > 0 ||
    CORE_CHAT_HOSTED_TURN_BASE_FIELDS.some(
      (field) => !read.answered.includes(field),
    )
  )
    throw canopyCapabilityUnavailableError(
      "This chat's settings could not be read. Try again.",
    );
  if (read.model !== undefined && read.model !== (tab.model ?? null))
    throw canopyCapabilityUnavailableError(SETTINGS_MOVED);
  if (isTerminalBackedInterfaceMode(tab.interfaceMode))
    throw canopyCapabilityUnavailableError(
      'This chat runs in a terminal. Answer there.',
    );
  const { stored } = read;
  const speed = readCodexSpeedRecord(
    stored.modelConfig,
    stored.codexFastModeEnabled,
  );
  const message: ChatSendMessageRequest = {
    ...chat,
    text: '',
    model: tab.model,
    providerType: tab.providerType,
    executionHarness: tab.executionHarness,
    thinkingLevel: tab.thinkingLevel,
    planMode: tab.planMode,
    modelConfig:
      speed === undefined
        ? stored.modelConfig
        : { ...stored.modelConfig, speed },
    deferredToolsAllowed: stored.deferredToolsAllowed,
    selectedRepoId: stored.selectedRepoId,
    codexProposalMode: stored.proposalMode,
    codexReconstructionSeedId: stored.codexReconstructionSeedId,
    approvalMode: await resolveCommittedChatApprovalMode(chat, {
      askOnce: true,
    }),
  };
  if (hasPersistentEffort(message)) throw new Error(PERSISTENT_EFFORT_REFUSAL);
  return desktopPeer.intent(message);
}

function assertAnswersMatch(
  { questions }: PersistedPendingQuestion,
  answers: readonly McpQuestionAnswer[],
): void {
  if (answers.length !== questions.length)
    throw new Error('Answer every question before submitting');
  const keys = questions.map(({ id }, index) => id ?? String(index));
  if (
    new Set(keys).size !== keys.length ||
    answers.some(
      ({ questionId }, index) =>
        questionId !== undefined && questionId !== questions[index]?.id,
    )
  )
    throw new Error('Invalid question answer');
}

function openCard(
  state: ChatStateSnapshot,
  { type, chatId, questionId }: QuestionCommandRequest['command'],
): PersistedPendingQuestion | undefined {
  const open = (state.tabsFile.pendingQuestions ?? []).filter(
    (each) => each.chatId === chatId && each.answeredAt === undefined,
  );
  return (
    open.find(({ requestId }) => requestId === questionId) ??
    open.find(
      ({ toolUseId, delivery }) =>
        toolUseId === questionId &&
        (type === 'chat.dismiss_question' || delivery !== 'async'),
    )
  );
}

async function settle(
  request: QuestionCommandRequest,
  controller: PairedController,
  read: () => Promise<ChatStateSnapshot>,
  state: ChatStateSnapshot,
): Promise<ChatCommandResult> {
  const { command, commandId } = request;
  const { chatId } = command;
  const dismissing = command.type === 'chat.dismiss_question';
  const [
    { REMOTE_QUESTION_ANSWER_REFUSAL, remoteQuestionAnswerRefused },
    { respondDaemonAsyncQuestion, settledDaemonQuestion },
    { hasMainHostedPeer },
  ] = await Promise.all([
    import('../chat-questions/remote-answers'),
    import('./daemon-chat-question-route'),
    import('./daemon-chat-main-hosted-peer'),
  ]);
  if (
    remoteQuestionAnswerRefused(
      state.tabsFile.pendingQuestions,
      chatId,
      command.questionId,
    )
  )
    throw new Error(REMOTE_QUESTION_ANSWER_REFUSAL);
  const pairedSender = await pairedSenderOf(controller);
  const question = openCard(state, command);
  if (!question) {
    if (dismissing)
      return (
        (await dismissOutcome(request)) ?? {
          commandId,
          revision: state.revision,
          outcome: 'not_found',
        }
      );
    const settled = await settledDaemonQuestion(request, command);
    return {
      commandId,
      revision: settled?.revision ?? state.revision,
      outcome: settled ? 'already_applied' : 'not_found',
    };
  }
  const questionId = question.requestId;
  const waits = question.delivery !== 'async';
  if (!waits && !dismissing && isBotProjectId(request.projectId)) {
    const { remoteUnbound } = await import('./daemon-chat-live-turns-support');
    throw remoteUnbound('core.chat.question.respond', ['remoteController']);
  }
  const params: RespondParams = { chatId, questionId, pairedSender };
  if (dismissing) params.dismissed = true;
  else {
    assertAnswersMatch(question, command.answers);
    params.answers = wireAnswers(command.answers, question.questions);
    if (!waits) {
      if (!hasMainHostedPeer()) throw canopyCapabilityUnavailableError();
      params.launchIntent = await storedLaunchIntent(state, request);
    }
  }
  const respond = async (): ReturnType<typeof respondDaemonAsyncQuestion> => {
    assertChatPairingAuthorized(
      controller.canCommit,
      CHAT_ANSWER_AUTHORIZATION_REVOKED_MESSAGE,
    );
    return respondDaemonAsyncQuestion(request, params, commandId);
  };
  const cardOpen = async (): Promise<boolean> => {
    const { tabsFile } = await read();
    return (
      tabsFile.pendingQuestions?.some(
        (each) =>
          each.chatId === chatId &&
          each.requestId === questionId &&
          each.answeredAt === undefined,
      ) === true
    );
  };
  const refusal = async (error: unknown): Promise<unknown> => {
    if (!waits || refusalReason(error) !== 'already_settled') return error;
    return (await cardOpen())
      ? new Error(CHAT_ANSWER_WAIT_CLOSED_MESSAGE)
      : error;
  };
  let answered: Awaited<ReturnType<typeof respond>>;
  try {
    answered = await respond();
  } catch (first) {
    if (!lostReply(first) && refusalReason(first) !== 'not_saved') {
      if (dismissing && refusalReason(first) === 'already_settled') {
        const now = await dismissOutcome(request, questionId).catch(
          () => undefined,
        );
        if (now) return now;
        if (!waits) throw new CanopyOutcomeUnknownError();
      }
      throw await refusal(first);
    }
    try {
      answered = await respond();
    } catch (second) {
      const settled = await settledDaemonQuestion(request, {
        chatId,
        requestId: questionId,
      }).catch(() => undefined);
      if (settled && dismissing)
        return dismissResult(request, settled, questionId);
      if (!settled) {
        if (lostReply(first)) throw first;
        if (lostReply(second)) throw second;
        const reason = refusalReason(second);
        if (
          reason === 'already_settled' ||
          NONE_SAVED.has(reason) ||
          (await cardOpen().catch(() => false))
        )
          throw await refusal(second);
        throw new CanopyOutcomeUnknownError();
      }
      return {
        commandId,
        revision: settled.revision,
        outcome: 'already_applied',
      };
    }
  }
  const { revision, answerSend } = answered;
  if (waits || dismissing)
    return { commandId, revision, outcome: 'applied', entityId: questionId };
  const messageId = `answer-${commandId}`;
  if (answerSend?.messageId !== messageId)
    throw canopyCapabilityUnavailableError();
  return {
    commandId,
    revision,
    outcome: answerSend.outcome,
    entityId: chatId,
    messageId,
  };
}

async function run(
  request: QuestionCommandRequest,
  controller: PairedController,
  port: QuestionCommandOptions['port'],
): Promise<ChatCommandResult> {
  const { projectId, worktreeId } = request;
  const read = (): Promise<ChatStateSnapshot> =>
    port.getState({ projectId, worktreeId });
  const state = await read();
  try {
    return await settle(request, controller, read, state);
  } catch (error) {
    const reason = refusalReason(error);
    if (reason === 'pairing_revoked')
      return refusedResult(
        new Error(CHAT_ANSWER_AUTHORIZATION_REVOKED_MESSAGE),
        request,
        state.revision,
      );
    if (reason === 'pairing_unchecked' && error instanceof Error)
      return refusedResult(new Error(error.message), request, state.revision);
    return refusedResult(error, request, state.revision);
  }
}

const running = new Map<string, Promise<ChatCommandResult>>();

export async function settlePairedQuestionOnDaemon(
  request: QuestionCommandRequest,
  controller: PairedController,
  port: QuestionCommandOptions['port'],
): Promise<ChatCommandResult> {
  const { canonicalDaemonChatScope } =
    await import('../lib/cowork-migration-map');
  const scoped = canonicalDaemonChatScope(request);
  const { settleHeldQuestionCommand } =
    await import('../chat-questions/held-answer');
  const settledHere = isBotProjectId(scoped.projectId)
    ? undefined
    : await settleHeldQuestionCommand(scoped, {
        remoteController: true,
        remoteInput: true,
        answeredByPerson: true,
        canCommitSend: controller.canCommit,
      });
  if (settledHere) return settledHere;
  const key = JSON.stringify([
    controller.controllerDeviceId,
    controller.bridgeId,
    scoped.projectId,
    scoped.worktreeId,
    scoped.command,
    scoped.commandId,
  ]);
  const underWay = running.get(key);
  if (underWay) return underWay;
  const settled = run(scoped, controller, port).finally(() =>
    running.delete(key),
  );
  running.set(key, settled);
  return settled;
}

export async function settlePairedQuestionByRequestId(
  { requestId, answers, chats }: PairedQuestionByRequestId,
  caller: CanopyCallerDescriptor | undefined,
  executionOptions: ChatCommandExecutionOptions,
): Promise<void> {
  const [
    { getActiveDesktopRuntimeIfAccepting },
    { isChatScopeRefusal },
    { remoteUnbound },
    { questionOpenTwice, questionScopes },
    {
      isPersonOnlyChatQuestion,
      REMOTE_QUESTION_ANSWER_REFUSAL,
      remoteQuestionAnswerRejection,
    },
  ] = await Promise.all([
    import('./desktop-runtime'),
    import('./daemon-chat-session'),
    import('./daemon-chat-live-turns-support'),
    import('./live-turns-route-session'),
    import('../chat-questions/remote-answers'),
  ]);
  const unbound = (): CanopyOperationError =>
    remoteUnbound('core.chat.question.respond', ['remoteController']);
  if (isPersonOnlyChatQuestion(requestId))
    throw remoteQuestionAnswerRejection();
  const port = getActiveDesktopRuntimeIfAccepting()?.daemonChatStatePort;
  if (!port) throw unbound();
  let refused: CanopyOperationError | undefined;
  let held:
    | {
        readonly projectId: string;
        readonly worktreeId: string;
        readonly chatId: string;
      }
    | undefined;
  for (const scope of questionScopes(chats)) {
    const { workspaceId: projectId, worktreeId } = scope;
    let found: PersistedPendingQuestion | undefined;
    try {
      const { tabsFile } = await port.getState({ projectId, worktreeId });
      found = tabsFile.pendingQuestions?.find(
        (pending) =>
          pending.requestId === requestId && pending.answeredAt === undefined,
      );
    } catch (error) {
      if (
        !(error instanceof CanopyOperationError) ||
        !isChatScopeRefusal(error)
      )
        throw error;
      refused ??= error;
      continue;
    }
    if (!found) continue;
    if (held) throw questionOpenTwice(answers === undefined);
    held = { projectId, worktreeId, chatId: found.chatId };
    if (found.delivery !== 'async') break;
  }
  if (held) {
    const { projectId, worktreeId, chatId } = held;
    const request: QuestionCommandRequest = {
      schemaVersion: 1,
      commandId: randomUUID(),
      projectId,
      worktreeId,
      command: answers
        ? {
            type: 'chat.answer_question',
            chatId,
            questionId: requestId,
            answers: [...answers],
          }
        : { type: 'chat.dismiss_question', chatId, questionId: requestId },
    };
    const controller = pairedQuestionController(
      request,
      caller,
      executionOptions,
    );
    if (!controller) throw unbound();
    const { outcome, reason } = await settlePairedQuestionOnDaemon(
      request,
      controller,
      port,
    );
    if (outcome === 'applied' || outcome === 'already_applied') return;
    if (reason === REMOTE_QUESTION_ANSWER_REFUSAL)
      throw remoteQuestionAnswerRejection();
    throw new Error(reason ?? 'The question was not answered.');
  }
  if (refused) throw refused;
  throw new CanopyOperationError({
    kind: 'not_found',
    code: 'core.chat.question.notFound',
    message: 'The question was not found.',
    retry: { kind: 'never' },
  });
}

interface PairedQuestionByRequestId {
  readonly requestId: string;
  readonly answers?: readonly McpQuestionAnswer[];
  readonly chats: readonly {
    readonly projectId: string;
    readonly worktreeId: string;
  }[];
}
