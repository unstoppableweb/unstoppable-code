import { randomUUID } from 'node:crypto';
import { RETIRED_PLAN_CHAT_MESSAGE } from '@canopy/desktop-shared/lib/retired-chat-scopes';
import { LEGACY_PIPELINE_EDITOR_READ_ONLY_MESSAGE } from '../lib/retired-chat-scope-guard';
import { mainHeldChatQuestion } from '../canopy-runtime/main-held-questions';
import type {
  ChatCommandExecutionOptions,
  ChatCommandRequest,
  ChatCommandResult,
  ChatStateCommandPort,
  McpAnswerUserResponse,
  McpQuestionAnswer,
  PersistedPendingQuestion,
} from '@canopy/desktop-shared/types';
import type {
  ChatWaitLifecycle,
  ChatWaitScope,
} from '@canopy/core-runtime/node/agent/waits';
import {
  validateQuestionControlAnswers,
  type ExternalAgentSender,
} from '@canopy/protocol/remote-control/shell';
import { getDesktopChatWaits } from '../chat-waits/desktop-chat-waits';
import { pairedTaskOpen } from '../remote-control/host/paired-chat-access';
import {
  isQuestionForOtherOwner,
  isQuestionOwnerRefusal,
  OTHER_QUESTION_OWNER_MESSAGE,
  questionOwnerRejection,
} from './question-owner';
import {
  getChatStateCommandPort,
  getStoredChatQuestionScope,
} from '../ipc/chat-state';
import type { TrustedChatCommandExecutionOptions } from '../services/chat-state-service';
import {
  isPersonOnlyChatQuestion,
  isRemoteQuestionAnswerRefusal,
  REMOTE_QUESTION_ANSWER_REFUSAL,
  remoteQuestionAnswerRefused,
  remoteQuestionAnswerRejection,
} from './remote-answers';
import {
  CHAT_ANSWER_AUTHORIZATION_REVOKED_MESSAGE,
  CHAT_ANSWER_WAIT_CLOSED_MESSAGE,
  CHAT_SEND_AUTHORIZATION_REVOKED_MESSAGE,
} from '../services/chat-dispatch-authorization';

const SETTLED_QUESTION_SCOPE_LIMIT = 256;
const settledQuestionScopes = new Map<string, ChatWaitScope>();
const observedLifecycles = new WeakSet<ChatWaitLifecycle>();

function questionWaits(): ChatWaitLifecycle {
  const lifecycle = getDesktopChatWaits();
  if (observedLifecycles.has(lifecycle)) return lifecycle;
  observedLifecycles.add(lifecycle);
  lifecycle.observe({
    opened: (): void => undefined,
    settled: ({ waitId, kind, scope }): void => {
      if (kind !== 'question' || !scope) return;
      settledQuestionScopes.delete(waitId);
      settledQuestionScopes.set(waitId, scope);
      if (settledQuestionScopes.size <= SETTLED_QUESTION_SCOPE_LIMIT) return;
      const oldest = settledQuestionScopes.keys().next().value;
      if (oldest !== undefined) settledQuestionScopes.delete(oldest);
    },
  });
  return lifecycle;
}

export function trackSettledChatQuestions(): void {
  questionWaits();
}

export type ChatQuestionResponse =
  | { kind: 'answer'; answers: McpQuestionAnswer[] }
  | { kind: 'dismiss' };

export type QuestionCommandExecutionOptions = ChatCommandExecutionOptions & {
  agentSent?: ExternalAgentSender;
  answeredByPerson?: true;
  secretRequestSettlement?: true;
};

export interface RespondToChatQuestionRequest {
  scope: { projectId: string; worktreeId: string };
  chatId: string;
  questionId: string;
  response: ChatQuestionResponse;
  commandId: string;
  origin?: ChatCommandRequest['origin'];
  executionOptions?: QuestionCommandExecutionOptions;
  externalAgent?: ExternalAgentSender;
  port?: ChatStateCommandPort | null;
  dispatch?: (
    request: ChatCommandRequest,
    executionOptions?: QuestionCommandExecutionOptions,
  ) => Promise<ChatCommandResult>;
}

export type ChatQuestionRespondOutcome =
  | { status: 'applied'; result: ChatCommandResult }
  | { status: 'already_settled'; result: ChatCommandResult }
  | { status: 'not_found' }
  | { status: 'cancelled' }
  | { status: 'invalid'; message: string; knownRendererQuestion?: true }
  | { status: 'conflict' }
  | { status: 'unavailable' };

export function answerValidationError(
  record: PersistedPendingQuestion,
  answers: readonly McpQuestionAnswer[],
): string | undefined {
  if (record.delivery !== 'async')
    return validateQuestionControlAnswers(record.questions, answers);
  if (answers.length !== record.questions.length)
    return 'Answer every question before submitting';
  const invalid = record.questions.some((question, index) => {
    const answer = answers[index];
    return (
      !answer ||
      (answer.questionId !== undefined && answer.questionId !== question.id) ||
      answer.selectedOptions.length > 1 ||
      answer.selectedOptions.some(
        (option) => !question.options.includes(option),
      ) ||
      (!answer.selectedOptions.length && !answer.freeformText?.trim())
    );
  });
  return invalid ? 'Invalid question answer' : undefined;
}

export async function respondToChatQuestion(
  request: RespondToChatQuestionRequest,
): Promise<ChatQuestionRespondOutcome> {
  return settleChatQuestion(request);
}

async function settleChatQuestion(
  request: RespondToChatQuestionRequest,
  renderer?: { storedScopeFound: boolean; staleQuestionSettlement?: true },
): Promise<ChatQuestionRespondOutcome> {
  if (
    isPersonOnlyChatQuestion(request.questionId) &&
    ((request.externalAgent ?? request.executionOptions?.agentSent) !==
      undefined ||
      (request.response.kind === 'answer' &&
        request.executionOptions?.answeredByPerson !== true))
  ) {
    return {
      status: 'invalid',
      message: 'Only a person can answer this question.',
    };
  }
  const held = mainHeldChatQuestion(request.questionId);
  if (held) {
    const { settleMainHeldQuestion } = await import('./held-answer');
    return settleMainHeldQuestion(held, request, renderer !== undefined);
  }
  const port =
    request.port === undefined ? getChatStateCommandPort() : request.port;
  if (!port) return { status: 'unavailable' };
  const { scope, chatId, questionId, response } = request;
  const staleQuestionSettlement = renderer?.staleQuestionSettlement === true;

  let record: PersistedPendingQuestion | undefined;
  let secretRequestPending = false;
  let stateRevision: number;
  try {
    const state = await port.getState(scope);
    stateRevision = state.revision;
    record = state.tabsFile.pendingQuestions?.find(
      (question) =>
        question.requestId === questionId && question.chatId === chatId,
    );
    secretRequestPending =
      state.tabsFile.pendingQuestions?.some(
        (question) =>
          question.chatId === chatId &&
          (question.requestId === questionId ||
            question.toolUseId === questionId) &&
          question.questions.some((entry) => entry.secretRequest !== undefined),
      ) === true;
    if (
      request.executionOptions?.remoteController === true &&
      remoteQuestionAnswerRefused(
        state.tabsFile.pendingQuestions,
        chatId,
        questionId,
      )
    )
      return { status: 'invalid', message: REMOTE_QUESTION_ANSWER_REFUSAL };
  } catch {
    return { status: 'unavailable' };
  }
  const knownRendererQuestion =
    renderer !== undefined &&
    (renderer.storedScopeFound || record !== undefined);
  const invalid = (message: string): ChatQuestionRespondOutcome => ({
    status: 'invalid',
    message,
    ...(knownRendererQuestion ? { knownRendererQuestion: true } : {}),
  });
  if (knownRendererQuestion && !record) {
    if (response.kind === 'answer') return { status: 'unavailable' };
    return {
      status: 'already_settled',
      result: {
        commandId: request.commandId,
        outcome: 'already_applied',
        revision: stateRevision,
      },
    };
  }
  if (
    secretRequestPending &&
    request.executionOptions?.secretRequestSettlement !== true
  )
    return invalid('Answer this secret request in its form on this computer.');
  if (isQuestionForOtherOwner(record))
    return invalid(OTHER_QUESTION_OWNER_MESSAGE);
  if (
    response.kind === 'answer' &&
    record &&
    record.answeredAt === undefined &&
    record.delivery !== 'async' &&
    !staleQuestionSettlement &&
    !getDesktopChatWaits().isOpen(questionId)
  )
    return { status: 'cancelled' };
  if (response.kind === 'answer' && record && record.answeredAt === undefined) {
    const error = answerValidationError(record, response.answers);
    if (error !== undefined) return invalid(error);
  }

  const command: ChatCommandRequest = {
    schemaVersion: 1,
    commandId: request.commandId,
    projectId: scope.projectId,
    worktreeId: scope.worktreeId,
    ...(request.origin ? { origin: request.origin } : {}),
    command:
      response.kind === 'answer'
        ? {
            type: 'chat.answer_question',
            chatId,
            questionId,
            answers: response.answers,
          }
        : { type: 'chat.dismiss_question', chatId, questionId },
  };
  const dispatch =
    request.dispatch ??
    ((
      next: ChatCommandRequest,
      options?: TrustedChatCommandExecutionOptions,
    ): Promise<ChatCommandResult> =>
      options ? port.command(next, options) : port.command(next));
  let result: ChatCommandResult;
  try {
    const executionOptions = staleQuestionSettlement
      ? { ...request.executionOptions, staleQuestionSettlement: true as const }
      : request.executionOptions;
    result = executionOptions
      ? await dispatch(command, executionOptions)
      : await dispatch(command);
  } catch {
    return { status: 'unavailable' };
  }

  if (
    knownRendererQuestion &&
    (result.outcome === 'not_found' || result.outcome === 'conflict')
  ) {
    try {
      const current = await port.getState(scope);
      const pending = current.tabsFile.pendingQuestions?.find(
        (question) =>
          question.requestId === questionId && question.chatId === chatId,
      );
      if (isQuestionForOtherOwner(pending))
        return invalid(OTHER_QUESTION_OWNER_MESSAGE);
      if (
        pending?.answeredAt !== undefined ||
        (response.kind === 'dismiss' && !pending)
      )
        return {
          status: 'already_settled',
          result: {
            commandId: request.commandId,
            outcome: 'already_applied',
            revision: current.revision,
          },
        };
    } catch {
      return { status: 'unavailable' };
    }
    return { status: 'unavailable' };
  }

  switch (result.outcome) {
    case 'applied':
      return { status: 'applied', result };
    case 'already_applied':
      return { status: 'already_settled', result };
    case 'not_found':
      return { status: 'not_found' };
    case 'conflict':
      return { status: 'conflict' };
    case 'rejected':
      if (
        result.reason === CHAT_ANSWER_AUTHORIZATION_REVOKED_MESSAGE ||
        result.reason === CHAT_SEND_AUTHORIZATION_REVOKED_MESSAGE ||
        result.reason === OTHER_QUESTION_OWNER_MESSAGE ||
        result.reason === LEGACY_PIPELINE_EDITOR_READ_ONLY_MESSAGE ||
        result.reason === RETIRED_PLAN_CHAT_MESSAGE
      )
        return invalid(result.reason);
      if (knownRendererQuestion) return { status: 'unavailable' };
      if (result.reason === CHAT_ANSWER_WAIT_CLOSED_MESSAGE)
        return { status: 'cancelled' };
      return result.reason === undefined
        ? { status: 'cancelled' }
        : { status: 'unavailable' };
  }
}

export function chatQuestionScope(requestId: string): ChatWaitScope | null {
  return (
    questionWaits().scopeOf(requestId) ??
    settledQuestionScopes.get(requestId) ??
    null
  );
}

export function respondToLiveChatQuestion(
  requestId: string,
  response: ChatQuestionResponse,
  executionOptions?: QuestionCommandExecutionOptions,
): Promise<ChatQuestionRespondOutcome> {
  return respondToQuestionByRequestId(requestId, response, executionOptions);
}

function respondToQuestionByRequestId(
  requestId: string,
  response: ChatQuestionResponse,
  executionOptions: QuestionCommandExecutionOptions | undefined,
  renderer?: { staleQuestionSettlement?: true },
): Promise<ChatQuestionRespondOutcome> {
  const live = chatQuestionScope(requestId);
  const local =
    renderer !== undefined &&
    executionOptions?.remoteController !== true &&
    executionOptions?.remoteInput !== true &&
    executionOptions?.canCommitSend === undefined;
  const stored =
    local && !live ? getStoredChatQuestionScope(requestId) : undefined;
  const target = live
    ? {
        projectId: live.workspaceId,
        worktreeId: live.worktreeId,
        chatId: live.chatId,
      }
    : stored;
  if (!target) return Promise.resolve({ status: 'not_found' });
  if (
    !pairedTaskOpen(target) &&
    (executionOptions?.remoteController === true ||
      executionOptions?.remoteInput === true ||
      executionOptions?.canCommitSend !== undefined)
  )
    return Promise.resolve({ status: 'not_found' });
  return settleChatQuestion(
    {
      scope: { projectId: target.projectId, worktreeId: target.worktreeId },
      chatId: target.chatId,
      questionId: requestId,
      response,
      commandId: randomUUID(),
      ...(executionOptions ? { executionOptions } : {}),
    },
    local ? { ...renderer, storedScopeFound: stored !== undefined } : undefined,
  );
}

export async function dismissChatQuestionFromRenderer(
  requestId: string,
  options: {
    remoteController?: true;
    remoteInput?: true;
    legacyCodexEffort?: true;
    canCommitSend?: () => boolean;
  } = {},
): Promise<void> {
  const remote = options.remoteController === true;
  const outcome = await respondToQuestionByRequestId(
    requestId,
    { kind: 'dismiss' },
    options,
    {},
  );
  if (outcome.status === 'applied' || outcome.status === 'already_settled')
    return;
  if (isQuestionOwnerRefusal(outcome)) throw questionOwnerRejection();
  if (outcome.status === 'invalid' && outcome.knownRendererQuestion)
    throw new Error(outcome.message);
  if (outcome.status === 'unavailable' && !remote)
    throw new Error('The chat state service is temporarily unavailable.');
  if (remote) {
    if (isRemoteQuestionAnswerRefusal(outcome))
      throw remoteQuestionAnswerRejection();
    if (outcome.status === 'unavailable')
      throw new Error('The chat state service is temporarily unavailable.');
    return;
  }
  if (outcome.status !== 'invalid')
    getDesktopChatWaits().cancel(requestId, { reason: 'cancelled' });
}

export async function answerChatQuestionFromRenderer(
  requestId: string,
  answers: McpQuestionAnswer[],
  options: {
    remoteController?: true;
    remoteInput?: true;
    legacyCodexEffort?: true;
    canCommitSend?: () => boolean;
  } = {},
): Promise<McpAnswerUserResponse> {
  const outcome = await respondToQuestionByRequestId(
    requestId,
    { kind: 'answer', answers },
    { answeredByPerson: true, ...options },
    { staleQuestionSettlement: true },
  );
  if (outcome.status === 'unavailable')
    throw new Error('The chat state service is temporarily unavailable.');
  if (isQuestionOwnerRefusal(outcome)) throw questionOwnerRejection();
  if (
    options.remoteController === true &&
    isRemoteQuestionAnswerRefusal(outcome)
  )
    throw remoteQuestionAnswerRejection();
  if (outcome.status === 'invalid' && outcome.knownRendererQuestion)
    throw new Error(outcome.message);
  if (
    outcome.status === 'applied' &&
    'sentAsMessage' in outcome.result &&
    outcome.result.sentAsMessage === true
  )
    return { accepted: true, sentAsMessage: true };
  return {
    accepted:
      outcome.status === 'applied' || outcome.status === 'already_settled',
  };
}
