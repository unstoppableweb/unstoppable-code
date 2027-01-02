import { AsyncLocalStorage } from 'node:async_hooks';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import {
  CoreChatQuestionRespondResultSchema,
  type CanopyInstructionResult,
  type CoreChatQuestionRespondParamsSchema,
  type CoreChatTurnLaunchIntent,
} from '@canopy/protocol/canopy-core';
import type { z } from 'zod';

type RespondParams = z.input<typeof CoreChatQuestionRespondParamsSchema>;
type SendResult = CanopyInstructionResult<'core.chat.message.send'>;

export interface HeldAgentAnswer {
  readonly message: Pick<
    ChatSendMessageRequest,
    'projectId' | 'worktreeId' | 'chatId' | 'userMessageId' | 'text'
  >;
  readonly connectionId: string;
  readonly questionId: string;
  readonly answers: NonNullable<RespondParams['answers']>;
  readonly agentAnswer: NonNullable<RespondParams['agentAnswer']>;
}

const sending = new AsyncLocalStorage<HeldAgentAnswer>();

export function holdAgentAnswer<T>(
  held: HeldAgentAnswer,
  send: () => Promise<T>,
): Promise<T> {
  return sending.run(held, send);
}

export function heldAgentAnswer(
  request: ChatSendMessageRequest,
): HeldAgentAnswer | undefined {
  const held = sending.getStore();
  const { agentSent } = request;
  return held &&
    held.message.userMessageId === request.userMessageId &&
    held.message.chatId === request.chatId &&
    held.message.worktreeId === request.worktreeId &&
    held.message.projectId === request.projectId &&
    held.message.text === request.text &&
    agentSent !== undefined &&
    'connectionId' in agentSent &&
    agentSent.connectionId === held.connectionId
    ? held
    : undefined;
}

export function agentAnswerParams(
  { message, questionId, answers, agentAnswer }: HeldAgentAnswer,
  launchIntent: CoreChatTurnLaunchIntent,
): RespondParams {
  return {
    chatId: message.chatId,
    questionId,
    answers,
    launchIntent,
    agentAnswer,
  };
}

export function agentAnswerAsSend(
  reply: unknown,
  { message }: HeldAgentAnswer,
  commandId: string,
): SendResult {
  const { revision, answerSend } =
    CoreChatQuestionRespondResultSchema.parse(reply);
  return {
    commandId,
    revision,
    messageId: answerSend?.messageId ?? message.userMessageId,
    outcome: answerSend?.outcome ?? 'already_applied',
    ...(answerSend?.launchReceipt && {
      launchReceipt: answerSend.launchReceipt,
    }),
  };
}
