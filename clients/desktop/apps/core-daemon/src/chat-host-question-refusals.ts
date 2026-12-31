import {
  CanopyOperationError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { asyncAnswerOwner } from './chat-host-queue';

type PendingQuestion = NonNullable<
  Awaited<
    ReturnType<ChatStateV2Repository['getState']>
  >['tabsFile']['pendingQuestions']
>[number];

export const ASYNC_ANSWER_REFUSAL_REASONS = [
  'already_settled',
  'answer_retired',
  'chat_read_only',
  'chat_changed',
  'key_reused',
  'not_saved',
  'send_refused',
  'pairing_revoked',
  'pairing_unchecked',
  'paired_answer_caller',
  'main_answer_caller',
  'person_here_required',
  'bot_chat',
  'chat_busy',
] as const;

export type AsyncAnswerRefusalReason =
  (typeof ASYNC_ANSWER_REFUSAL_REASONS)[number];

const SNAPSHOT = {
  kind: 'after_refresh',
  resource: 'core.chat.snapshot.get',
} as const;
const AGAIN = { kind: 'same_request', delayMs: 1_000 } as const;
const NEVER = { kind: 'never' } as const;

export function asyncAnswerRefusal(
  reason: AsyncAnswerRefusalReason,
  message: string,
  more: { readonly answerMessageId?: string; readonly dismissed?: true } = {},
): CanopyOperationError {
  const details = { reason, ...more };
  switch (reason) {
    case 'already_settled':
    case 'chat_busy':
      return new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.chat.question.invalidState',
        message,
        details,
        retry: SNAPSHOT,
      });
    case 'answer_retired':
    case 'chat_read_only':
    case 'send_refused':
    case 'bot_chat':
      return new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.chat.question.invalidState',
        message,
        details,
        retry: NEVER,
      });
    case 'chat_changed':
      return new CanopyOperationError({
        kind: 'conflict',
        code: 'core.chat.question.revisionConflict',
        message,
        details,
        retry: SNAPSHOT,
      });
    case 'key_reused':
      return new CanopyOperationError({
        kind: 'conflict',
        code: 'core.chat.question.revisionConflict',
        message,
        details,
        retry: NEVER,
      });
    case 'not_saved':
    case 'pairing_unchecked':
      return new CanopyOperationError({
        kind: 'unavailable',
        message,
        details,
        retry: AGAIN,
      });
    case 'pairing_revoked':
    case 'paired_answer_caller':
    case 'main_answer_caller':
    case 'person_here_required':
      return new CanopyOperationError({
        kind: 'permission_denied',
        message,
        details,
        retry: NEVER,
      });
  }
}

export function mayLearnAnswerOwner(
  { caller }: CanopyHandlerContext,
  pairedSender: unknown,
): boolean {
  return pairedSender === undefined && caller.grants.includes('core.chat.read');
}

export function alreadySettled(
  card: PendingQuestion | undefined,
  named: boolean,
): CanopyOperationError {
  const answerMessageId = card && named ? asyncAnswerOwner(card) : undefined;
  return asyncAnswerRefusal(
    'already_settled',
    'The question is already settled.',
    {
      ...(answerMessageId !== undefined && { answerMessageId }),
      ...(named && card?.dismissedAt !== undefined && { dismissed: true }),
    },
  );
}
