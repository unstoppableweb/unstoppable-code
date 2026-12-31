import { z } from 'zod';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import { CanopyErrorPayloadSchema, CanopyJsonValueSchema } from '../shared';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../shared-messaging';
import { CoreChatTurnCancelErrorSchema } from './commands-messaging';

/*
 * CAN-9199 B3-E: `core.chat.resetToPoint`, the desktop `chat:reset-to-point`
 * channel. It rolls the worktree's Git state back to the snapshot taken
 * before a user message's turn and appends a `revert_info` row; the
 * transcript is otherwise unchanged. Only the desktop's proven peer calls it,
 * and the result is that desktop's own chat tab, as the channel answers.
 */

const id = z.string().min(1).max(512);

export const CoreChatResetToPointParamsSchema = z.strictObject({
  scope: z.strictObject({ workspaceId: id, worktreeId: id }),
  chatId: id,
  userMessageId: id,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreChatResetToPointParams = z.output<
  typeof CoreChatResetToPointParamsSchema
>;

export const CORE_CHAT_RESET_TO_POINT_ERROR_CODES = [
  'core.chat.scopeReadOnly',
  'core.chat.turnActive',
  'core.chat.resetToPoint.notFound',
  'core.chat.resetToPoint.noSnapshot',
  'core.chat.resetToPoint.unsupportedScope',
  'core.chat.resetToPoint.restoreFailed',
] as const;

export const CORE_CHAT_RESET_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.resetToPoint': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: ['core.chat.write'],
      params: CoreChatResetToPointParamsSchema,
      result: z.strictObject({
        /** The chat tab after the reset, full transcript. */
        tab: z.record(z.string(), CanopyJsonValueSchema),
      }),
      error: CanopyErrorPayloadSchema.extend({
        code: z.enum(CORE_CHAT_RESET_TO_POINT_ERROR_CODES).optional(),
        retry: CoreChatTurnCancelErrorSchema.shape.retry,
      }),
    }),
  });
