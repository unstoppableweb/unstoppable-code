import { z } from 'zod';
import { CoreWorkspacePluginSelectionsSchema } from '../workspace/guarded-commands';
import type { CoreChatDeleteParamsSchema } from './commands-lifecycle';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  CanopyErrorPayloadSchema,
  CanopyJsonValueSchema,
  CanopyQueryRetryDirectiveSchema,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../shared';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../shared-messaging';
import { CoreChatTurnCancelErrorSchema } from './commands-messaging';

export const CORE_CHAT_DAEMON_SEED_FIELDS = [
  'id',
  'messages',
  'title',
] as const;

const createCredits = z.strictObject({
  active: z.literal(true),
  scope: z.literal('persistent'),
  activatedAt: z.number().int().nonnegative(),
});

type CreateCredits = z.output<typeof createCredits>;

type CloseAction = z.output<typeof CoreChatDeleteParamsSchema>['action'];

type ResolvedReplacement = Omit<
  NonNullable<CloseAction['replacementTab']>,
  'aiCreditsRouting'
> & {
  aiCreditsRouting?: CreateCredits;
};

export function daemonChatCreateCredits(action: {
  readonly aiCreditsRouting?: unknown;
  readonly subscriptionBillingOverride?: boolean;
}): CreateCredits | false | undefined {
  const credits = createCredits.optional().safeParse(action.aiCreditsRouting);
  if (!credits.success || (credits.data && action.subscriptionBillingOverride))
    return false;
  return credits.data;
}

export function daemonChatReplacement(
  action: CloseAction,
): ResolvedReplacement | false | undefined {
  const tab = action.replacementTab;
  if (!tab) return undefined;
  if (
    tab.tabId !== action.replacementTabId ||
    tab.seedTab !== undefined ||
    tab.seedFileRef !== undefined ||
    tab.starter !== undefined ||
    (tab.pluginSelections !== undefined &&
      !CoreWorkspacePluginSelectionsSchema.safeParse(tab.pluginSelections)
        .success)
  )
    return false;
  const aiCreditsRouting = daemonChatCreateCredits(tab);
  return aiCreditsRouting === false ? false : { ...tab, aiCreditsRouting };
}

const id = z.string().min(1).max(512);
const scope = z.strictObject({ workspaceId: id, worktreeId: id });
const count = z.number().int().nonnegative();
const target = { scope, chatId: id };
const writeTarget = z.strictObject({
  ...target,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
const code = z.enum(['core.chat.scopeReadOnly']).optional();
const queryError = CanopyErrorPayloadSchema.extend({
  code,
  retry: CanopyQueryRetryDirectiveSchema,
});
const instructionError = CanopyErrorPayloadSchema.extend({
  code,
  retry: CoreChatTurnCancelErrorSchema.shape.retry,
});

export const CoreChatActiveSessionSchema = z.strictObject({
  chatId: id,
  providerType: z.string().max(64),
  executionHarness: z.string().max(64).optional(),
  model: z.string().max(512).optional(),
  turnActive: z.boolean(),
  createdAt: z.number().optional(),
  lastActivityAt: z.number().optional(),
  turnStartedAt: z.number().optional(),
  turnElapsedMs: z.number().optional(),
  turnCount: count.optional(),
  pendingMessageCount: count.optional(),
  activeBackgroundTaskCount: count.optional(),
  lastEventType: z.string().max(128).optional(),
  settingApplication: CanopyJsonValueSchema.optional(),
  turnSettings: CanopyJsonValueSchema.optional(),
});
export type CoreChatActiveSession = z.output<
  typeof CoreChatActiveSessionSchema
>;

export const CoreChatContextUsageSchema = z.strictObject({
  categories: z
    .array(
      z.strictObject({
        name: z.string().max(256),
        tokens: z.number().nonnegative(),
        kind: z.enum(['used', 'free', 'buffer', 'deferred']),
      }),
    )
    .max(256),
  totalTokens: z.number().nonnegative(),
  maxTokens: z.number().nonnegative(),
  percentage: z.number().nonnegative(),
});
export type CoreChatContextUsage = z.output<typeof CoreChatContextUsageSchema>;

export const CoreChatTransientRetryEntrySchema = z.strictObject({
  projectId: id,
  worktreeId: id,
  chatId: id,
  state: z.strictObject({
    provider: z.string().max(64),
    active: z.boolean(),
    attempt: count,
    maxAttempts: count,
    nextRetryAt: z.number().nullable(),
    exhausted: z.boolean(),
  }),
});
export type CoreChatTransientRetryEntry = z.output<
  typeof CoreChatTransientRetryEntrySchema
>;

export const CORE_CHAT_SESSION_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.chat.sessions.active.list': defineCanopyQuery({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.read'],
      params: z.strictObject({ scope }),
      result: z.strictObject({
        activeChatIds: z.array(id).max(4_096),
        sessions: z.array(CoreChatActiveSessionSchema).max(4_096),
      }),
      error: queryError,
    }),
    'core.chat.session.contextUsage.get': defineCanopyQuery({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.read'],
      params: z.strictObject(target),
      result: z.strictObject({ usage: CoreChatContextUsageSchema.nullable() }),
      error: queryError,
    }),
  },
);

export const CORE_CHAT_SESSION_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.session.destroy': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.write'],
      params: writeTarget,
      result: z.strictObject({ destroyed: z.boolean() }),
      error: instructionError,
    }),
  });

export const CORE_CHAT_RETRY_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.chat.transientRetry.snapshot.get': defineCanopyQuery({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.read'],
      params: z.strictObject({ scope: scope.optional() }),
      result: z.strictObject({
        entries: z.array(CoreChatTransientRetryEntrySchema).max(4_096),
      }),
      error: queryError,
    }),
  },
);

export const CORE_CHAT_TRANSIENT_RETRY_CANCEL_RESUME_REVISION = 2;

export const CORE_CHAT_RETRY_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.transientRetry.cancel': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.write'],
      params: writeTarget.extend({
        stop: z
          .strictObject({ expectedUserMessageId: id.optional() })
          .optional(),
        revision: z
          .literal(CORE_CHAT_TRANSIENT_RETRY_CANCEL_RESUME_REVISION)
          .optional(),
      }),
      result: z.strictObject({
        cancelled: z.boolean(),
        resumableTurn: z.strictObject({ userMessageId: id }).optional(),
      }),
      error: instructionError,
    }),
  });
