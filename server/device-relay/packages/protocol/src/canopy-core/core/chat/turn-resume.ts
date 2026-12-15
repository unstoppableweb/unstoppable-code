import { z } from 'zod';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  CanopyErrorPayloadSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../shared-messaging';
import { CoreChatTurnCancelErrorSchema } from './commands-messaging';

const id = z.string().min(1).max(512);

/**
 * `core.chat.turn.resume` (CAN-9199 B2-A): resume the turn a person stopped,
 * as the desktop `chat:resume-stopped-turn` channel does. A core resumes only
 * a turn it offered to resume after its own Stop, in its current process;
 * offers never survive a restart. The resumed turn runs on the chat's stored
 * settings, never on settings the caller sends.
 */
export const CoreChatTurnResumeParamsSchema = z.strictObject({
  scope: z.strictObject({ workspaceId: id, worktreeId: id }),
  chatId: id,
  /** The stopped turn's user message id. */
  userMessageId: id,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreChatTurnResumeParams = z.output<
  typeof CoreChatTurnResumeParamsSchema
>;

/** How a resume request ended, as the desktop channel answers it. */
export const CORE_CHAT_TURN_RESUME_DISPOSITIONS = [
  'dispatched',
  'already_dispatched',
  'in_progress',
  'stale',
  'failed',
] as const;

export const CoreChatTurnResumeResultSchema = z.strictObject({
  disposition: z.enum(CORE_CHAT_TURN_RESUME_DISPOSITIONS),
  /** A fixed, display-safe message for `failed`. */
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
