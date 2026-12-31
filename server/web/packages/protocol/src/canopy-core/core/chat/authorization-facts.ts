import { z } from 'zod';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import { CoreWorkspacePluginSelectionsSchema } from '../workspace/guarded-commands';
import { CORE_CHAT_SCOPE_GRANTS } from './scope';

const id = z.string().min(1).max(512);

const storedSelections = CoreWorkspacePluginSelectionsSchema.extend({
  bundleIds: z.array(z.string()).max(1_000).optional(),
});

export const CoreChatAuthorizationFactsSchema = z.strictObject({
  model: z.string().max(512).optional(),
  executionContext: z.string().max(512).optional(),
  pluginSelections: storedSelections.optional(),
  disabledGlobalPluginSelections: storedSelections.partial().optional(),
  inheritedPluginDefaultsVersion: z.number().int().nonnegative().optional(),
});
export type CoreChatAuthorizationFacts = z.output<
  typeof CoreChatAuthorizationFactsSchema
>;

export const CoreChatAuthorizationFactsGetParamsSchema = z.strictObject({
  scope: z.strictObject({ workspaceId: id, worktreeId: id }),
  chatId: id,
});

export const CoreChatAuthorizationFactsGetResultSchema = z.strictObject({
  chat: CoreChatAuthorizationFactsSchema.nullable(),
});

export const CORE_CHAT_AUTHORIZATION_FACTS_ERROR_CODES = [
  'core.chat.notFound',
  'core.chat.authorizationFacts.damaged',
] as const;

export const CORE_CHAT_AUTHORIZATION_FACTS_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.chat.authorizationFacts.get': defineCanopyQuery({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.read', CORE_CHAT_SCOPE_GRANTS.host],
      params: CoreChatAuthorizationFactsGetParamsSchema,
      result: CoreChatAuthorizationFactsGetResultSchema,
      error: CanopyErrorPayloadSchema.extend({
        code: z.enum(CORE_CHAT_AUTHORIZATION_FACTS_ERROR_CODES).optional(),
        retry: CanopyQueryRetryDirectiveSchema,
      }),
    }),
  });
