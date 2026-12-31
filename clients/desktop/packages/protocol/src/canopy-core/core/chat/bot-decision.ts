import { z } from 'zod';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import { CanopyErrorPayloadSchema } from '../shared';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../shared-messaging';
import { CoreChatTurnCancelErrorSchema } from './commands-messaging';

/*
 * CAN-9199 L2-2 (CAN-10156): `core.chat.botDecision.override`, the desktop
 * `bots:decision-override` channel: one Override per RecordDecision call,
 * checked and appended in one chat-state transaction (a repeat answers
 * `already`). Only Electron main's IPC calls it, never a relay or agent.
 */

const id = z.string().min(1).max(256);

export const CoreChatBotDecisionOverrideParamsSchema = z.strictObject({
  scope: z.strictObject({ workspaceId: id, worktreeId: id }),
  chatId: id,
  // Provider call IDs (`toolu_…`, `codex-…`) are not app IDs; bounded only.
  toolUseId: z.string().min(1).max(256),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreChatBotDecisionOverrideParams = z.output<
  typeof CoreChatBotDecisionOverrideParamsSchema
>;

const kind = z.enum(['undo', 'dont-repeat']);

export const CoreChatBotDecisionOverrideResultSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({ status: z.literal('recorded'), kind }),
    z.strictObject({ status: z.literal('already'), kind }),
    z.strictObject({ status: z.literal('not-found') }),
    z.strictObject({ status: z.literal('unavailable') }),
  ],
);
export type CoreChatBotDecisionOverrideResult = z.output<
  typeof CoreChatBotDecisionOverrideResultSchema
>;

export const CORE_CHAT_BOT_DECISION_OVERRIDE_ERROR_CODES = [
  'core.chat.scopeReadOnly',
] as const;

export const CORE_CHAT_BOT_DECISION_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.botDecision.override': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.write'],
      params: CoreChatBotDecisionOverrideParamsSchema,
      result: CoreChatBotDecisionOverrideResultSchema,
      error: CanopyErrorPayloadSchema.extend({
        code: z.enum(CORE_CHAT_BOT_DECISION_OVERRIDE_ERROR_CODES).optional(),
        retry: CoreChatTurnCancelErrorSchema.shape.retry,
      }),
    }),
  });
