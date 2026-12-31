import { runAgentHostWrite } from '@canopy/core-client';
import { formatAskUserAnswers } from '@canopy/desktop-shared/lib/ask-user-answers';
import type {
  ChatCommandRequest,
  ChatCommandResult,
  McpQuestionAnswer,
  PersistedPendingQuestion,
} from '@canopy/desktop-shared/types';
import { CORE_CHAT_QUESTION_RESPOND_AGENT_REVISION } from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  parseExternalAgentSender,
  type ExternalAgentSender,
} from '@canopy/protocol/remote-control/shell/external-agent-sender';
import {
  isPersonOnlyChatQuestion,
  REMOTE_QUESTION_ANSWER_REFUSAL,
} from '../chat-questions/remote-answers';
import { getDesktopChatWaits } from '../chat-waits/desktop-chat-waits';
import type { ChatQuestionRespondOutcome } from '../chat-questions/respond';
import { canonicalDaemonRoutedChatScope } from '../lib/cowork-migration-map';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { CHAT_ANSWER_AUTHORIZATION_REVOKED_MESSAGE } from '../services/chat-dispatch-authorization';
import { holdAgentAnswer } from './agent-async-answer';
import type { ElectronDaemonClient } from './electron-daemon-host';
import type { ChatLiveTurnRouteOptions } from './daemon-chat-live-turns-route';
import {
  openDaemonChatSession,
  typedChatDaemonError,
} from './daemon-chat-session';
import {
  isSecretItem,
  questionRespondRevision,
  agentAnswerOutcome,
  type KeyedAnswers,
  agentAnswerKeys,
  sentAnswerOutcome,
  AGENT_ANSWER_UNSERVED_REFUSAL,
} from './portal-answer-support';

export { AGENT_ANSWER_UNSERVED_REFUSAL } from './portal-answer-support';

export interface DaemonAgentAnswerRequest {
  readonly scope: { readonly projectId: string; readonly worktreeId: string };
  readonly chatId: string;
  readonly questionId: string;
  readonly answers: readonly McpQuestionAnswer[];
  readonly commandId: string;
  readonly agentSent: unknown;
  readonly canCommit?: () => boolean;
  readonly send?: (request: ChatCommandRequest) => Promise<ChatCommandResult>;
}

export const AGENT_ANSWER_SENDER_REFUSAL =
  "This agent's answer couldn't be checked against its sender. Nothing was sent.";
const AGENT_SECRET_ANSWER_REFUSAL =
  "Agents can't answer a secret question. Answer it on this computer.";
const PERSON_ONLY_ANSWER_REFUSAL = 'Only a person can answer this question.';
export const AGENT_ANSWER_NOT_SENT_REFUSAL =
  'The answer was not sent, and the question is still open. Answer it again.';
export const AGENT_ANSWER_PARTS_REFUSAL =
  "These answers don't match the question's parts. Nothing was sent.";

const AGENT_ANSWER_CLIENT = 'electron-main:chat-portal-answers';

async function sendAsyncAnswer(
  request: DaemonAgentAnswerRequest & {
    readonly send: NonNullable<DaemonAgentAnswerRequest['send']>;
  },
  agentSent: ExternalAgentSender,
  question: PersistedPendingQuestion,
  keyed: KeyedAnswers,
  agentAnswer: Parameters<typeof holdAgentAnswer>[0]['agentAnswer'],
): Promise<ChatQuestionRespondOutcome | undefined> {
  const { commandId, chatId, questionId, answers } = request;
  const { answerValidationError } = await import('../chat-questions/respond');
  const invalid = answerValidationError(question, answers);
  if (invalid !== undefined) return { status: 'invalid', message: invalid };
  const text = formatAskUserAnswers(
    question.questions.map(({ id, question: asked }, index) => ({
      questionId: id,
      question: asked,
      selectedOptions: answers[index]?.selectedOptions ?? [],
      freeformText: answers[index]?.freeformText,
    })),
  );
  const { projectId, worktreeId } = request.scope;
  const userMessageId = `answer-${commandId}`;
  try {
    const result = await holdAgentAnswer(
      {
        message: { projectId, worktreeId, chatId, userMessageId, text },
        connectionId: agentSent.connectionId,
        questionId,
        answers: keyed,
        agentAnswer,
      },
      () =>
        request.send({
          schemaVersion: 1,
          commandId,
          projectId,
          worktreeId,
          origin: 'portal',
          command: {
            type: 'chat.send_message',
            chatId,
            userMessageId,
            text,
            agentSent,
          },
        }),
    );
    return sentAnswerOutcome(result, commandId, questionId);
  } catch (error) {
    logMainProcessWarn(
      "[chat] What became of an agent's answer is not known. It is looked up.",
      error,
    );
    return undefined;
  }
}

async function saysNotSent(
  outcome: ChatQuestionRespondOutcome,
): Promise<boolean> {
  if (outcome.status !== 'invalid') return false;
  const { PAIRED_SEND_NEW_MESSAGE_REASON, PAIRED_SEND_NOT_SENT_REASON } =
    await import('./paired-send-answer');
  return (
    outcome.message === PAIRED_SEND_NOT_SENT_REASON ||
    outcome.message === PAIRED_SEND_NEW_MESSAGE_REASON
  );
}

export async function sendDaemonAgentAnswer(
  request: DaemonAgentAnswerRequest,
  options: ChatLiveTurnRouteOptions,
): Promise<ChatQuestionRespondOutcome | null> {
  const operation = 'core.chat.question.respond';
  const { chatId, questionId, answers, commandId } = request;
  const agentSent = parseExternalAgentSender(request.agentSent);
  if (!agentSent)
    return { status: 'invalid', message: AGENT_ANSWER_SENDER_REFUSAL };
  const revoked = (): ChatQuestionRespondOutcome | undefined =>
    request.canCommit?.() === true
      ? undefined
      : {
          status: 'invalid',
          message: CHAT_ANSWER_AUTHORIZATION_REVOKED_MESSAGE,
        };
  const before = revoked();
  if (before) return before;
  if (isPersonOnlyChatQuestion(questionId))
    return { status: 'invalid', message: PERSON_ONLY_ANSWER_REFUSAL };
  let client: Pick<ElectronDaemonClient, 'instruction' | 'query'>;
  type StoredQuestion = {
    readonly questions: unknown[];
    readonly [fact: string]: unknown;
  };
  let found: StoredQuestion | undefined;
  const openQuestion = async (
    from: Pick<ElectronDaemonClient, 'query'>,
  ): Promise<StoredQuestion | undefined> => {
    const { pendingQuestions } = await from.query('core.chat.snapshot.get', {
      scope,
    });
    return pendingQuestions?.find(
      (pending) =>
        pending.requestId === questionId && pending.chatId === chatId,
    );
  };
  const scope = canonicalDaemonRoutedChatScope({
    workspaceId: request.scope.projectId,
    worktreeId: request.scope.worktreeId,
  });
  const { chatQuestionScope } = await import('../chat-questions/respond');
  const asked = chatQuestionScope(questionId);
  if (asked) {
    const own = canonicalDaemonRoutedChatScope({
      workspaceId: asked.workspaceId,
      worktreeId: asked.worktreeId,
    });
    if (
      asked.chatId !== chatId ||
      own.workspaceId !== scope.workspaceId ||
      own.worktreeId !== scope.worktreeId
    )
      return { status: 'not_found' };
  }
  try {
    client = await (options.session?.() ??
      (options.openSession ?? openDaemonChatSession)(AGENT_ANSWER_CLIENT, [
        'core.chat.read',
        'core.chat.write',
        'core.chat.agentSend',
      ]));
    if (
      !asked &&
      questionRespondRevision(client) <
        CORE_CHAT_QUESTION_RESPOND_AGENT_REVISION
    )
      return { status: 'invalid', message: AGENT_ANSWER_UNSERVED_REFUSAL };
    found = await openQuestion(client);
  } catch (error) {
    return agentAnswerOutcome(typedChatDaemonError(error));
  }
  if (found?.questions.some(isSecretItem))
    return { status: 'invalid', message: AGENT_SECRET_ANSWER_REFUSAL };
  if (found?.personOnly !== undefined || found?.questionOwner !== undefined)
    return { status: 'invalid', message: PERSON_ONLY_ANSWER_REFUSAL };
  if (asked) {
    if (!found && getDesktopChatWaits().isOpen(questionId))
      return { status: 'invalid', message: REMOTE_QUESTION_ANSWER_REFUSAL };
    return revoked() ?? null;
  }
  const keyed = agentAnswerKeys(questionId, found?.questions, answers);
  if (!keyed) return { status: 'invalid', message: AGENT_ANSWER_PARTS_REFUSAL };
  const params = {
    chatId,
    questionId,
    answers: keyed,
    agentAnswer: {
      version: 1 as const,
      agentSent,
      commandId,
      scope: { workspaceId: scope.workspaceId, worktreeId: scope.worktreeId },
    },
  };
  let unheard = false;
  if (found?.delivery === 'async') {
    const { send } = request;
    if (!send || isBotProjectId(scope.workspaceId))
      return { status: 'invalid', message: AGENT_ANSWER_UNSERVED_REFUSAL };
    const outcome = await sendAsyncAnswer(
      { ...request, send },
      agentSent,
      found as unknown as PersistedPendingQuestion,
      keyed,
      params.agentAnswer,
    );
    if (outcome && (await saysNotSent(outcome))) {
      const ended = revoked();
      if (ended) return ended;
      try {
        const now = await openQuestion(client);
        return now && now.answeredAt === undefined
          ? { status: 'invalid', message: AGENT_ANSWER_NOT_SENT_REFUSAL }
          : { status: 'cancelled' };
      } catch {
        return outcome;
      }
    }
    if (outcome) return outcome;
    unheard = true;
  }
  let unsent: ChatQuestionRespondOutcome | undefined;
  try {
    await runAgentHostWrite({
      operation,
      daemon: async (attempt) => {
        attempt.markReached();
        unsent = revoked();
        if (unsent) return undefined;
        attempt.markDispatched();
        return client.instruction(operation, params);
      },
    });
  } catch (error) {
    return unheard
      ? { status: 'unavailable' }
      : agentAnswerOutcome(typedChatDaemonError(error));
  }
  if (unsent) return unheard ? { status: 'unavailable' } : unsent;
  return {
    status: 'applied',
    result: {
      commandId,
      revision: 0,
      outcome: 'applied',
      entityId: questionId,
    },
  };
}
