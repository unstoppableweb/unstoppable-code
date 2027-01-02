import { z } from 'zod';
import { CanopyRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';
import { CoreChatScopeSchema } from './scope';

export const CORE_CHAT_CLI_GRANTS = {
  use: 'core.chat.cli.use',
  loginSession: 'core.chat.cli.loginSession',
} as const;

export const CORE_CHAT_CLI_REFUSED_CODE = 'core.chat.cli.refused';

export const CORE_CHAT_CLI_REFUSALS = [
  'login_session_required',
  'app_connected',
  'place_unsupported',
  'organization_work',
  'owner_unknown',
  'chat_unavailable',
  'agent_unsupported',
  'turn_unavailable',
  'not_accepted',
] as const;
export type CoreChatCliRefusal = (typeof CORE_CHAT_CLI_REFUSALS)[number];

const id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^:]+$/);
const message = { scope: CoreChatScopeSchema, chatId: id, messageId: id };
const _meta = CanopyRequestMetadataSchema.extend({
  idempotencyKey: z.string().min(1).max(512),
});

export const CoreChatCliSendParamsSchema = z.strictObject({
  ...message,
  text: z
    .string()
    .min(1)
    .max(512 * 1024),
  newChat: z.strictObject({ model: z.string().min(1).max(256) }).optional(),
  _meta,
});
export type CoreChatCliSendParams = z.output<
  typeof CoreChatCliSendParamsSchema
>;

export const CoreChatCliSendResultSchema = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.enum(['started', 'queued', 'unknown']) }),
  z.strictObject({
    outcome: z.literal('not_started'),
    message: z.string().min(1).max(4_096),
  }),
]);
export type CoreChatCliSendResult = z.output<
  typeof CoreChatCliSendResultSchema
>;

export const CoreChatCliStopParamsSchema = z.strictObject({
  ...message,
  _meta,
});
export type CoreChatCliStopParams = z.output<
  typeof CoreChatCliStopParamsSchema
>;

export const CoreChatCliStopResultSchema = z.strictObject({
  outcome: z.enum(['stopped', 'not_running', 'still_queued', 'unconfirmed']),
});
export type CoreChatCliStopResult = z.output<
  typeof CoreChatCliStopResultSchema
>;

export const CoreChatCliNewestTryParamsSchema = z.strictObject(message);
export type CoreChatCliNewestTryParams = z.output<
  typeof CoreChatCliNewestTryParamsSchema
>;

export const CORE_CHAT_CLI_RETRY_STATES = [
  'pending',
  'undecided',
  'none',
] as const;
export type CoreChatCliRetryState = (typeof CORE_CHAT_CLI_RETRY_STATES)[number];

export const CoreChatCliNewestTryResultSchema = z.strictObject({
  laterTries: z.array(id).max(64),
  retry: z.enum(CORE_CHAT_CLI_RETRY_STATES),
});
export type CoreChatCliNewestTryResult = z.output<
  typeof CoreChatCliNewestTryResultSchema
>;

const shared = {
  plane: 'core',
  domain: 'chat',
  version: 1,
  placement: 'core-only',
  requiredGrants: [CORE_CHAT_CLI_GRANTS.use],
} as const;
const errorCodes = [
  CORE_CHAT_CLI_REFUSED_CODE,
  'core.chat.scope.deleting',
  'core.chat.scope.storageUnresolved',
] as const;
const held = {
  ...shared,
  idempotency: 'keyed',
  error: keyedOperationErrorSchema(errorCodes),
} as const;

export const CORE_CHAT_CLI_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.chat.cli.newestTry.get': defineCanopyQuery({
      ...shared,
      idempotency: 'inherent',
      params: CoreChatCliNewestTryParamsSchema,
      result: CoreChatCliNewestTryResultSchema,
      error: inherentOperationErrorSchema(errorCodes),
    }),
  },
);

export const CORE_CHAT_CLI_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.cli.send': defineCanopyInstruction({
      ...held,
      params: CoreChatCliSendParamsSchema,
      result: CoreChatCliSendResultSchema,
    }),
    'core.chat.cli.stop': defineCanopyInstruction({
      ...held,
      params: CoreChatCliStopParamsSchema,
      result: CoreChatCliStopResultSchema,
    }),
  });
