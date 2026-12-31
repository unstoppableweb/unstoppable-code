import { z } from 'zod';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  CanopyErrorPayloadSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../shared-messaging';
import { CoreChatTurnCancelErrorSchema } from './commands-messaging';
import { CoreChatTurnComposerBillingSchema } from './turn-billing';

const id = z.string().min(1).max(512);

export const CoreChatTurnResumeParamsSchema = z.strictObject({
  scope: z.strictObject({ workspaceId: id, worktreeId: id }),
  chatId: id,
  userMessageId: id,
  billing: CoreChatTurnComposerBillingSchema.optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreChatTurnResumeParams = z.output<
  typeof CoreChatTurnResumeParamsSchema
>;

export const CORE_CHAT_TURN_RESUME_DISPOSITIONS = [
  'dispatched',
  'already_dispatched',
  'in_progress',
  'stale',
  'failed',
] as const;

export const CoreChatTurnResumeResultSchema = z.strictObject({
  disposition: z.enum(CORE_CHAT_TURN_RESUME_DISPOSITIONS),
  error: z.string().max(512).optional(),
  retryable: z.boolean().optional(),
});
export type CoreChatTurnResumeResult = z.output<
  typeof CoreChatTurnResumeResultSchema
>;

export const CORE_CHAT_TURN_RESUME_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.turn.resume': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.write'],
      params: CoreChatTurnResumeParamsSchema,
      result: CoreChatTurnResumeResultSchema,
      error: CanopyErrorPayloadSchema.extend({
        code: z.enum(['core.chat.scopeReadOnly']).optional(),
        retry: CoreChatTurnCancelErrorSchema.shape.retry,
      }),
    }),
  });
