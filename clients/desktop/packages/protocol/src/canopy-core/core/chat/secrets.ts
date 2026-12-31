import { z } from 'zod';

import {
  AGENT_SECRET_NAME_PATTERN,
  AGENT_SECRET_VALUE_MAX_LENGTH,
} from '../../../agent-secrets/names';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import { boundedRecord } from '../../bounded-record';

const IdentifierSchema = z.string().min(1).max(512);

export const CoreChatSecretNameSchema = z
  .string()
  .regex(AGENT_SECRET_NAME_PATTERN);

export const CORE_CHAT_SECRET_REQUEST_MAX_SECRETS = 10;

const SecretValueSchema = z
  .string()
  .min(1)
  .max(AGENT_SECRET_VALUE_MAX_LENGTH)
  .meta({ writeOnly: true });

export const CoreChatSecretRequestSubmitParamsSchema = z.strictObject({
  chatId: IdentifierSchema,
  interactionId: IdentifierSchema,
  submissionId: z.uuid(),
  action: z.enum(['provide', 'decline']),
  values: boundedRecord(
    z.record(CoreChatSecretNameSchema, SecretValueSchema),
    CORE_CHAT_SECRET_REQUEST_MAX_SECRETS,
    `At most ${CORE_CHAT_SECRET_REQUEST_MAX_SECRETS} values.`,
  ).optional(),
});
export type CoreChatSecretRequestSubmitParams = z.output<
  typeof CoreChatSecretRequestSubmitParamsSchema
>;

const SecretStateSchema = z.enum(['provided', 'skipped', 'unavailable']);

export const CoreChatSecretRequestSubmitResultSchema = z.strictObject({
  chatId: IdentifierSchema,
  interactionId: IdentifierSchema,
  status: z.enum(['submitted', 'rejected']),
  secrets: z
    .array(
      z.strictObject({
        name: CoreChatSecretNameSchema,
        state: SecretStateSchema,
      }),
    )
    .max(CORE_CHAT_SECRET_REQUEST_MAX_SECRETS),
});
export type CoreChatSecretRequestSubmitResult = z.output<
  typeof CoreChatSecretRequestSubmitResultSchema
>;

export const CORE_CHAT_SECRET_REQUEST_ERROR_CODES = [
  'core.chat.secretRequest.notFound',
  'core.chat.secretRequest.alreadyResolved',
  'core.chat.secretRequest.invalid',
  'core.chat.secretRequest.signInRequired',
  'core.chat.secretRequest.unavailable',
] as const;

export const CoreChatSecretRequestSubmitErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(CORE_CHAT_SECRET_REQUEST_ERROR_CODES).optional(),
    details: z
      .strictObject({
        field: z.string().max(256),
        reason: z.string().max(256),
      })
      .optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const CoreChatSecretSummarySchema = z.strictObject({
  name: CoreChatSecretNameSchema,
  createdAt: z.iso.datetime({ offset: true }),
  lastUsedAt: z.iso.datetime({ offset: true }).nullable(),
  expiresAt: z.iso.datetime({ offset: true }),
});
export type CoreChatSecretSummary = z.output<
  typeof CoreChatSecretSummarySchema
>;

export const CoreChatSecretListParamsSchema = z.strictObject({
  chatId: IdentifierSchema,
});

export const CoreChatSecretListResultSchema = z.strictObject({
  chatId: IdentifierSchema,
  secrets: z.array(CoreChatSecretSummarySchema).max(256),
});
export type CoreChatSecretListResult = z.output<
  typeof CoreChatSecretListResultSchema
>;

export const CORE_CHAT_SECRET_ERROR_CODES = [
  'core.chat.secret.notFound',
  'core.chat.secret.signInRequired',
  'core.chat.secret.unavailable',
] as const;

export const CoreChatSecretListErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(CORE_CHAT_SECRET_ERROR_CODES).optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const CoreChatSecretRevokeParamsSchema = z.strictObject({
  chatId: IdentifierSchema,
  name: CoreChatSecretNameSchema,
});

export const CoreChatSecretRevokeResultSchema = z.strictObject({
  chatId: IdentifierSchema,
  name: CoreChatSecretNameSchema,
  revoked: z.literal(true),
});
export type CoreChatSecretRevokeResult = z.output<
  typeof CoreChatSecretRevokeResultSchema
>;

export const CoreChatSecretRevokeErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(CORE_CHAT_SECRET_ERROR_CODES).optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const CORE_CHAT_SECRET_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.chat.secret.list': defineCanopyQuery({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.read'],
      params: CoreChatSecretListParamsSchema,
      result: CoreChatSecretListResultSchema,
      error: CoreChatSecretListErrorSchema,
    }),
  },
);

export const CORE_CHAT_SECRET_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.secretRequest.submit': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.write'],
      params: CoreChatSecretRequestSubmitParamsSchema,
      result: CoreChatSecretRequestSubmitResultSchema,
      error: CoreChatSecretRequestSubmitErrorSchema,
    }),
    'core.chat.secret.revoke': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.write'],
      params: CoreChatSecretRevokeParamsSchema,
      result: CoreChatSecretRevokeResultSchema,
      error: CoreChatSecretRevokeErrorSchema,
    }),
  });
