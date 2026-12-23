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

/*
 * CAN-9199 B2-B: live chat sessions, context usage and transient retries.
 * Every result is portable. No host working directory, executable, session
 * file path or raw provider error crosses the wire.
 */

/**
 * The seed fields a daemon chat create serves (CAN-9199 B2-B): a plain seed
 * with an empty transcript. Any other seed stays with Electron main.
 */
export const CORE_CHAT_DAEMON_SEED_FIELDS = [
  'id',
  'messages',
  'title',
] as const;

// The renderer resolves one durable billing choice for a new empty chat.
// Session routing, quota state and other opaque JSON are not creation settings.
const replacementCredits = z.strictObject({
  active: z.literal(true),
  scope: z.literal('persistent'),
  activatedAt: z.number().int().nonnegative(),
});

type CloseAction = z.output<typeof CoreChatDeleteParamsSchema>['action'];

type ResolvedReplacement = Omit<
  NonNullable<CloseAction['replacementTab']>,
  'aiCreditsRouting'
> & {
  aiCreditsRouting?: z.output<typeof replacementCredits>;
};
/** A resolved empty tab, undefined for an ID-only close, or false for an unsupported create. */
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
  const billing = replacementCredits.optional().safeParse(tab.aiCreditsRouting);
  if (!billing.success || (billing.data && tab.subscriptionBillingOverride))
    return false;
  return { ...tab, aiCreditsRouting: billing.data };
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

/** One live session, as the desktop's `ChatActiveSessionInfo` minus its scope. */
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

/** What fills a chat's context window, as `ChatContextUsageBreakdown`. */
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

/** One chat's transient-error retry, as the core retry scheduler reports it. */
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

// Each definition is written out in full (no helper) so the core-daemon
// census reads it from the AST as a core contract.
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
    /** Without `scope`, every served scope's retries; workflow scopes never. */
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
        /** Only Stop targets a dispatched provider. Dismissal omits this field. */
        stop: z
          .strictObject({ expectedUserMessageId: id.optional() })
          .optional(),
      }),
      result: z.strictObject({ cancelled: z.boolean() }),
      error: instructionError,
    }),
  });
