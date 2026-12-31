import { z } from 'zod';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';
import { CORE_CHAT_INGEST_GRANT } from './ingest';
import { CoreChatScopeSchema } from './scope';

const id = z.string().min(1).max(512);
const segmentId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^:]+$/);

export const CORE_CHAT_OWED_HISTORY_MAX_CHARS = 410_000;

const turn = {
  scope: CoreChatScopeSchema,
  chatId: segmentId,
  turnRunId: id,
  userMessageId: id,
};

export const CoreChatTurnOwedHistoryRenderParamsSchema = z.strictObject({
  ...turn,
  continuation: z.boolean().optional(),
  contextWindowTokens: z.number().int().positive().optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreChatTurnOwedHistoryRenderParams = z.output<
  typeof CoreChatTurnOwedHistoryRenderParamsSchema
>;

export const CoreChatTurnOwedHistoryRenderResultSchema = z.discriminatedUnion(
  'owed',
  [
    z.strictObject({ owed: z.literal(false) }),
    z.strictObject({
      owed: z.literal(true),
      text: z.string().max(CORE_CHAT_OWED_HISTORY_MAX_CHARS),
      executionHarness: z.string().min(1).max(64).optional(),
    }),
  ],
);
export type CoreChatTurnOwedHistoryRenderResult = z.output<
  typeof CoreChatTurnOwedHistoryRenderResultSchema
>;

export const CoreChatTurnOwedHistoryClearParamsSchema = z.strictObject({
  ...turn,
  providerType: z.string().min(1).max(64),
  executionHarness: z.string().min(1).max(64).optional(),
  _meta: CanopyRequestMetadataSchema.extend({ idempotencyKey: id }),
});
export type CoreChatTurnOwedHistoryClearParams = z.output<
  typeof CoreChatTurnOwedHistoryClearParamsSchema
>;

export const CoreChatTurnOwedHistoryClearResultSchema = z.strictObject({
  outcome: z.enum(['cleared', 'already_clear', 'provider_changed']),
});
export type CoreChatTurnOwedHistoryClearResult = z.output<
  typeof CoreChatTurnOwedHistoryClearResultSchema
>;

const CODES = [
  'core.chat.scopeReadOnly',
  'core.chat.scope.deleting',
  'core.chat.scope.storageUnresolved',
  'core.chat.ingest.scopeUnserved',
  'core.chat.ingest.chatNotFound',
  'core.chat.ingest.turnNotHeld',
] as const;

const held = {
  plane: 'core',
  domain: 'chat',
  version: 1,
  placement: 'core-only',
  requiredGrants: [CORE_CHAT_INGEST_GRANT],
} as const;

export const CORE_CHAT_OWED_HISTORY_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.turn.owedHistory.render': defineCanopyInstruction({
      ...held,
      idempotency: 'inherent',
      params: CoreChatTurnOwedHistoryRenderParamsSchema,
      result: CoreChatTurnOwedHistoryRenderResultSchema,
      error: inherentOperationErrorSchema(CODES),
    }),
    'core.chat.turn.owedHistory.clear': defineCanopyInstruction({
      ...held,
      idempotency: 'keyed',
      params: CoreChatTurnOwedHistoryClearParamsSchema,
      result: CoreChatTurnOwedHistoryClearResultSchema,
      error: keyedOperationErrorSchema(CODES),
    }),
  });
