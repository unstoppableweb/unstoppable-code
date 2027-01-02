import { z } from 'zod';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import { canopyJsonValueSchemaNestedWithin } from '../../errors';
import { CanopyErrorPayloadSchema } from '../shared';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../shared-messaging';
import { CoreChatTurnCancelErrorSchema } from './commands-messaging';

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
        tab: z.record(z.string(), canopyJsonValueSchemaNestedWithin(64)),
      }),
      error: CanopyErrorPayloadSchema.extend({
        code: z.enum(CORE_CHAT_RESET_TO_POINT_ERROR_CODES).optional(),
        retry: CoreChatTurnCancelErrorSchema.shape.retry,
      }),
    }),
  });

export * from './adhoc-migrate';
export * from './worktree-fork';
