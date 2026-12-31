import {
  CanopyOperationError,
  canopyUnavailableError,
} from '@canopy/core-runtime/runtime/errors';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type {
  ChatCommandRequest,
  ChatCommandResult,
  McpQuestionAnswer,
  PersistedPendingQuestion,
} from '@canopy/desktop-shared/types';
import { createCoreChatQuestionAdapter } from '../canopy-runtime/core-chat-question-adapter';
import { typedChatDaemonError } from '../canopy-runtime/daemon-chat-session';
import { daemonChatSnapshot } from '../canopy-runtime/daemon-chat-view';
import {
  daemonSession,
  QUESTION_NOT_FOUND,
  type ChatLiveTurnRouteOptions,
  type Handlers,
} from '../canopy-runtime/live-turns-route-session';
import {
  answerCanBeSaved,
  isChatQuestionSettled,
  settleHeldChatQuestion,
  mainHeldChatQuestion,
  takeLateAnswer,
  type ChatQuestionSettled,
  type MainHeldChatQuestion,
} from '../canopy-runtime/main-held-questions';
import { mayTakeRemoteAnswer } from '../canopy-runtime/daemon-chat-provider-event-route';
import { getDesktopChatWaits } from '../chat-waits/desktop-chat-waits';
import {
  canonicalDaemonChatScope,
  canonicalDaemonRoutedChatScope,
} from '../lib/cowork-migration-map';
import { retiredChatScopeReason } from '../lib/retired-chat-scope-guard';
import { assertWorkflowChatScopeAccess } from '../pipeline-editor/workflow-scope-access';
import { pairedTaskOpen } from '../remote-control/host/paired-chat-access';
import {
  CHAT_ANSWER_AUTHORIZATION_REVOKED_MESSAGE,
  CHAT_ANSWER_WAIT_CLOSED_MESSAGE,
} from '../services/chat-dispatch-authorization';
import {
  isQuestionForOtherOwner,
  OTHER_QUESTION_OWNER_MESSAGE,
} from './question-owner';
import {
  REMOTE_QUESTION_ANSWER_REFUSAL,
  remoteQuestionAnswerRefused,
} from './remote-answers';
import {
  answerValidationError,
  respondToChatQuestion,
  type ChatQuestionRespondOutcome,
  type QuestionCommandExecutionOptions,
  type RespondToChatQuestionRequest,
} from './respond';

const ANSWER_AFTER_STOP_MESSAGE =
  'The chat was stopped before the agent got this answer. Send it as a message to continue.';
const ANSWER_WITHDRAWN_MESSAGE =
  "The agent didn't receive this answer. It may ask again.";
const ANSWER_NOT_THIS_TURN_MESSAGE =
  'This chat has moved on to another turn. Answer at the computer running it.';
const QUESTION_DISMISSED_MESSAGE =
  'This question was dismissed. Send your answer as a message to continue.';
const SECRET_NEEDS_THIS_COMPUTER_MESSAGE =
  'Answer this secret prompt at the computer running the chat.';

function answersToParts(
  { requestId, questions }: PersistedPendingQuestion,
  answers: readonly McpQuestionAnswer[],
): McpQuestionAnswer[] | null {
  const taken = new Set<number>();
  const matched: McpQuestionAnswer[] = [];
  for (const [index, answer] of answers.entries()) {
    const { questionId, selectedOptions, freeformText } = answer;
    const byPlace =
      questionId === undefined ||
      questionId === questions[index]?.id ||
      (questionId === requestId &&
        questions.length === 1 &&
        questions[0]?.id === undefined);
    const place = byPlace
      ? index
      : questions.findIndex(({ id }) => id === questionId);
    const asked = questions[place];
    if (!asked || taken.has(place)) return null;
    taken.add(place);
    matched.push({
      ...(asked.id !== undefined && { questionId: asked.id }),
      question: asked.question,
      selectedOptions,
      ...(freeformText !== undefined && { freeformText }),
    });
  }
  return matched;
}

export async function settleMainHeldQuestion(
  held: MainHeldChatQuestion,
  request: RespondToChatQuestionRequest,
  fromWindow: boolean,
): Promise<ChatQuestionRespondOutcome> {
  const { question } = held;
  const { requestId } = question;
  const { chatId, commandId, response, executionOptions } = request;
  const scope = canonicalDaemonChatScope(request.scope);
  if (
    question.chatId !== chatId ||
    held.projectId !== scope.projectId ||
    held.worktreeId !== scope.worktreeId
  )
    return { status: 'not_found' };
  const remote =
    executionOptions?.remoteInput === true ||
    executionOptions?.remoteController === true ||
    request.origin === 'portal';
  if (remote && !pairedTaskOpen(scope)) return { status: 'not_found' };
  const invalid = (message: string): ChatQuestionRespondOutcome => ({
    status: 'invalid',
    message,
    knownRendererQuestion: true,
  });
  const retired = retiredChatScopeReason(scope.projectId, scope.worktreeId);
  if (retired !== null) return invalid(retired);
  try {
    await assertWorkflowChatScopeAccess(scope.projectId, scope.worktreeId);
  } catch {
    return { status: 'unavailable' };
  }
  const agent = request.externalAgent ?? executionOptions?.agentSent;
  if (
    executionOptions?.remoteController === true &&
    remoteQuestionAnswerRefused([question], chatId, requestId)
  )
    return invalid(REMOTE_QUESTION_ANSWER_REFUSAL);
  if (isQuestionForOtherOwner(question))
    return invalid(OTHER_QUESTION_OWNER_MESSAGE);
  if (
    question.questions.some((entry) => entry.secret === true) &&
    (remote ||
      agent !== undefined ||
      (response.kind === 'answer' &&
        executionOptions?.answeredByPerson !== true))
  )
    return invalid(SECRET_NEEDS_THIS_COMPUTER_MESSAGE);
  const answers =
    response.kind === 'answer'
      ? answersToParts(question, response.answers)
      : [];
  if (!answers) return invalid('The answer does not match this question.');
  if (response.kind === 'answer') {
    const error = answerValidationError(question, answers);
    if (error !== undefined) return invalid(error);
    if (remote && !answerCanBeSaved(question, answers))
      return invalid(
        answers.length === 0
          ? 'Answer every question before submitting.'
          : 'This answer is too long to send from another device.',
      );
  }
  const mayStillAnswer = executionOptions?.canCommitSend;
  if (mayStillAnswer?.() === false)
    return invalid(CHAT_ANSWER_AUTHORIZATION_REVOKED_MESSAGE);
  if (
    response.kind === 'answer' &&
    remote &&
    !isChatQuestionSettled(requestId) &&
    getDesktopChatWaits().isOpen(requestId) &&
    !mayTakeRemoteAnswer({ ...scope, chatId }, held.askedBy)
  )
    return invalid(ANSWER_NOT_THIS_TURN_MESSAGE);
  const answeredBy =
    executionOptions?.answeredByPerson === true && !agent ? 'person' : 'agent';
  const receipt = JSON.stringify([
    commandId,
    agent ?? null,
    remote,
    response.kind,
    answers,
  ]);
  const settled = await settleHeldChatQuestion(
    requestId,
    response.kind === 'answer'
      ? {
          kind: 'answer',
          answers: answers.map((answer) => ({ ...answer, answeredBy })),
          remote,
          ...(mayStillAnswer && { mayStillAnswer }),
          receipt,
        }
      : { kind: 'dismiss', receipt },
  );
  return heldQuestionOutcome(settled, {
    requestId,
    commandId,
    answers: response.kind === 'answer',
    fromWindow,
    invalid,
  });
}

function heldQuestionOutcome(
  settled: ChatQuestionSettled,
  {
    requestId,
    commandId,
    answers,
    fromWindow,
    invalid,
  }: {
    readonly requestId: string;
    readonly commandId: string;
    readonly answers: boolean;
    readonly fromWindow: boolean;
    readonly invalid: (message: string) => ChatQuestionRespondOutcome;
  },
): ChatQuestionRespondOutcome {
  const done = (
    status: 'applied' | 'already_settled',
  ): ChatQuestionRespondOutcome => ({
    status,
    result: {
      commandId,
      outcome: status === 'applied' ? 'applied' : 'already_applied',
      revision: 0,
      entityId: requestId,
    },
  });
  switch (settled) {
    case 'settled':
      return done('applied');
    case 'already':
      return done('already_settled');
    case 'unsaved':
      return { status: 'unavailable' };
    case 'revoked':
      return invalid(CHAT_ANSWER_AUTHORIZATION_REVOKED_MESSAGE);
    case 'withdrawn':
      return invalid(ANSWER_WITHDRAWN_MESSAGE);
    case 'other':
      return fromWindow ? done('already_settled') : { status: 'conflict' };
    case 'over':
      if (!answers) return done('already_settled');
      return fromWindow
        ? invalid(QUESTION_DISMISSED_MESSAGE)
        : { status: 'cancelled' };
    case 'stopped':
      return fromWindow
        ? invalid(ANSWER_AFTER_STOP_MESSAGE)
        : { status: 'cancelled' };
    case 'closed':
      return fromWindow && answers && !takeLateAnswer(requestId)
        ? done('already_settled')
        : { status: 'cancelled' };
  }
}

export async function settleHeldQuestionCommand(
  request: ChatCommandRequest,
  executionOptions?: QuestionCommandExecutionOptions,
): Promise<ChatCommandResult | null> {
  const { command, commandId } = request;
  if (
    command.type !== 'chat.answer_question' &&
    command.type !== 'chat.dismiss_question'
  )
    return null;
  const held = mainHeldChatQuestion(command.questionId, command.chatId);
  if (!held) return null;
  const outcome = await respondToChatQuestion({
    scope: { projectId: request.projectId, worktreeId: request.worktreeId },
    chatId: command.chatId,
    questionId: held.question.requestId,
    response:
      command.type === 'chat.answer_question'
        ? { kind: 'answer', answers: command.answers }
        : { kind: 'dismiss' },
    commandId,
    ...(request.origin && { origin: request.origin }),
    ...(executionOptions && { executionOptions }),
    port: null,
  });
  const refused = (
    result: 'not_found' | 'conflict' | 'rejected',
    reason?: string,
  ): ChatCommandResult => ({
    commandId,
    outcome: result,
    revision: 0,
    ...(reason !== undefined && { reason }),
  });
  switch (outcome.status) {
    case 'applied':
    case 'already_settled':
      return outcome.result;
    case 'not_found':
    case 'conflict':
      return refused(outcome.status);
    case 'cancelled':
      return refused('rejected', CHAT_ANSWER_WAIT_CLOSED_MESSAGE);
    case 'invalid':
      return refused('rejected', outcome.message);
    case 'unavailable':
      throw canopyUnavailableError('The answer could not be saved.', {
        kind: 'same_request',
        delayMs: 1_000,
      });
  }
}

export async function respondToHeldQuestion(
  { projectId, worktreeId, question }: MainHeldChatQuestion,
  { scope, ...params }: Parameters<Handlers['core.chat.question.respond']>[0],
  context: CanopyHandlerContext,
  options: ChatLiveTurnRouteOptions,
): Promise<Awaited<ReturnType<Handlers['core.chat.question.respond']>>> {
  const named = scope && canonicalDaemonRoutedChatScope(scope);
  if (
    named &&
    (named.workspaceId !== projectId || named.worktreeId !== worktreeId)
  )
    throw new CanopyOperationError({
      ...QUESTION_NOT_FOUND,
      code: 'core.chat.question.notFound',
    });
  let settled = false;
  const adapter = createCoreChatQuestionAdapter({
    liveScope: () => ({ projectId, worktreeId, chatId: question.chatId }),
    scopesForChat: () => Promise.resolve([]),
    getState: async () => {
      if (!settled)
        return {
          schemaVersion: 1,
          projectId,
          worktreeId,
          revision: 0,
          tabsFile: {
            version: 1,
            activeTabId: '',
            tabs: [],
            pendingQuestions: [question],
          },
          archives: [],
          runtimeByChatId: {},
          queue: [],
        };
      try {
        const client = await daemonSession(options, true);
        return daemonChatSnapshot(
          await client.query('core.chat.snapshot.get', {
            scope: { workspaceId: projectId, worktreeId },
          }),
        );
      } catch (error) {
        throw typedChatDaemonError(error);
      }
    },
    respond: async (request) => {
      const outcome = await respondToChatQuestion({ ...request, port: null });
      settled = outcome.status === 'applied';
      return outcome;
    },
  });
  return adapter['core.chat.question.respond'](
    { ...params, questionId: question.requestId },
    context,
  );
}
