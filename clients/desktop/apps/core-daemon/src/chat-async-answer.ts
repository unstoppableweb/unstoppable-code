import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  ChatTurnLaunchAttemptsSaturatedError,
  ChatTurnLaunchAttemptsView,
  type ChatTurnLaunchAttemptRecord,
} from './chat-host-ports';
import { questionIdIsShared } from './chat-host-queue';

type Mutation = Parameters<ChatStateV2Repository['transact']>[1][number];
type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type PendingQuestion = NonNullable<
  ChatState['tabsFile']['pendingQuestions']
>[number];
type Message = Extract<Mutation, { type: 'message.upserted' }>['message'];

export interface AsyncAnswer {
  readonly questionId: string;
  readonly answers: NonNullable<PendingQuestion['answers']>;
}

export function settleAsyncQuestion(
  pendingQuestions: readonly PendingQuestion[] | undefined,
  target: { readonly chatId: string; readonly messageId: string },
  { questionId, answers }: AsyncAnswer,
  answeredAt: number,
):
  | readonly Mutation[]
  | 'not_found'
  | 'already_applied'
  | 'question_shared'
  | 'conflict' {
  const stored = pendingQuestions?.find(
    (question) =>
      question.chatId === target.chatId && question.requestId === questionId,
  );
  if (!stored) return 'not_found';
  if (stored.answeredAt !== undefined) return 'already_applied';
  if (questionIdIsShared(pendingQuestions, questionId))
    return 'question_shared';
  if (
    stored.delivery !== 'async' ||
    stored.questions.length !== answers.length ||
    stored.questions.some(
      (question, index) => question.question !== answers[index]?.question,
    )
  )
    return 'conflict';
  const settled = {
    ...stored,
    answers: [...answers],
    answeredAt,
    answerUserMessageId: target.messageId,
  };
  return [{ type: 'pending_question.upserted', question: settled }];
}

export function asAsyncAnswer(
  prompt: Message,
  { questionId, answers }: AsyncAnswer,
): Message {
  return {
    ...prompt,
    blocks: prompt.blocks.map((block) =>
      block.type === 'text'
        ? {
            ...block,
            asyncQuestionAnswer: {
              requestId: questionId,
              startsTurn: true,
              answers: [...answers],
            },
          }
        : block,
    ),
  };
}

function stillNeeded(
  records: readonly ChatTurnLaunchAttemptRecord[],
  runtimes: ChatState['runtimeByChatId'],
  {
    chatId,
    state,
    queueEntryId,
    admissionGeneration,
  }: ChatTurnLaunchAttemptRecord,
): boolean {
  if (state !== 'admitted') return state === 'accepted';
  if (queueEntryId !== undefined)
    return (runtimes[chatId]?.queuedMessages ?? []).some(
      ({ id }) => id === queueEntryId,
    );
  return !records.some(
    (record) =>
      record.chatId === chatId &&
      record.admissionGeneration > admissionGeneration,
  );
}

export function ledgerTakesAnswer(
  view: ChatTurnLaunchAttemptsView,
  runtimes: ChatState['runtimeByChatId'],
): boolean {
  const copy = new ChatTurnLaunchAttemptsView(view.toLedger(), 0);
  try {
    copy.put({
      attemptRef: 'next-answer',
      admissionGeneration: copy.nextGeneration(),
      chatId: 'next-answer',
      messageId: 'next-answer',
      eventNamespace: 'initial',
      state: 'admitted',
    });
  } catch (error) {
    if (error instanceof ChatTurnLaunchAttemptsSaturatedError) return false;
    throw error;
  }
  const { records } = view.toLedger();
  return records.every(
    (record) =>
      copy.find(record.attemptRef) !== undefined ||
      !stillNeeded(records, runtimes, record),
  );
}
