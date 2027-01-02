import { z } from 'zod';
import { CODEX_SPEEDS } from '../../../automations';
import { BOT_MODE_ORIGINS_MAX } from '../../../bots/bot-mode-origins';
import { CHAT_THINKING_LEVELS } from '../../../thinking';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyJsonValueSchema,
  CanopyQueryRetryDirectiveSchema,
  canopyJsonValueSchemaWithin,
} from '../../errors';
import {
  CoreApprovalModeSchema,
  CoreApprovalStoredRuleSchema,
} from '../approval/rules';
import { PlanReviewStatusSchema, PlanSourceSchema } from '../plan/schemas';
import { CoreWorkspacePluginSelectionsSchema } from '../workspace/guarded-commands';
import { CoreChatArchivedForkOriginSchema } from './archive-get';
import { CoreChatCopilotTurnSchema } from './copilot-turn';
import {
  CORE_CHAT_MAX_PENDING_SYSTEM_INSTRUCTIONS,
  CoreChatFileViewModeSchema,
} from './commands-lifecycle';
import { CoreChatTabsForkWorktreePluginTombstonesSchema } from './worktree-fork';

const id = z.string().min(1).max(512);

export const CORE_CHAT_HOSTED_TURN_MAX_SESSION_RULES = 1_024;
export const CORE_CHAT_HOSTED_TURN_INSTRUCTIONS_MAX_CHARS = 1_048_576;
export const CORE_CHAT_HOSTED_TURN_PLAN_VALUE_MAX_BYTES = 4 * 1024 * 1024;

export const CoreChatHostedTurnSettingsSchema = z.strictObject({
  providerType: z.string().min(1).max(64).optional(),
  approvalMode: CoreApprovalModeSchema.optional(),
  sessionApprovalRules: z
    .array(CoreApprovalStoredRuleSchema)
    .max(CORE_CHAT_HOSTED_TURN_MAX_SESSION_RULES)
    .optional(),
  deferredToolsAllowed: z.boolean().optional(),
  planMode: z.boolean().optional(),
  sdkSessionId: id.optional(),
  globalInstructionsSnapshot: z
    .string()
    .max(CORE_CHAT_HOSTED_TURN_INSTRUCTIONS_MAX_CHARS)
    .optional(),
  codexReconstructionSeedId: id.optional(),
  providerSwitchSeedPending: z.boolean().optional(),
  forkedFrom: CoreChatArchivedForkOriginSchema.optional(),
  claudeForkSessionOnNextSend: z.boolean().optional(),
  pluginSelections: CoreWorkspacePluginSelectionsSchema.extend({
    bundleIds: z.array(z.string()).max(1_000).optional(),
  }).optional(),
  disabledGlobalPluginSelections:
    CoreChatTabsForkWorktreePluginTombstonesSchema.optional(),
  inheritedPluginDefaultsVersion: z.number().int().min(0).optional(),
  selectedRepoId: id.optional(),
  proposalMode: z.enum(['optional', 'required']).optional(),
  aiCreditsRouting: z
    .strictObject({
      active: z.boolean(),
      scope: z.enum(['session', 'persistent']),
      activatedAt: z.number(),
      resetsAt: z.number().optional(),
      modelId: z.string().max(512).optional(),
    })
    .optional(),
  subscriptionBillingOverride: z.boolean().optional(),
  billingExplicitlyChosen: z.boolean().optional(),
  modelConfig: z
    .strictObject({
      thinkingLevel: z.enum(CHAT_THINKING_LEVELS).optional(),
      speed: z.enum(CODEX_SPEEDS).optional(),
      fastMode: z.boolean().optional(),
      contextWindow: z
        .union([
          z.enum(['model-default', 'standard-pricing', 'maximum']),
          z.number().int().min(128_000),
        ])
        .optional(),
    })
    .optional(),
  codexFastModeEnabled: z.boolean().optional(),
  scheduledSendDraft: z
    .strictObject({ runAt: z.string().min(1).max(64) })
    .optional(),
  pendingPlanExit: z
    .record(
      z.string(),
      canopyJsonValueSchemaWithin(CORE_CHAT_HOSTED_TURN_PLAN_VALUE_MAX_BYTES),
    )
    .optional(),
  pendingPlanExitRequestId: id.optional(),
  trackedPlanId: id.optional(),
  trackedPlanSource: PlanSourceSchema.optional(),
  trackedPlanReviewStatus: PlanReviewStatusSchema.optional(),
  hasOutstandingProposal: z.boolean().optional(),
  latestRevisionNumber: z.number().int().min(0).optional(),
  pendingSystemInstructions: z
    .array(
      z.strictObject({
        id,
        text: z.string().max(CORE_CHAT_HOSTED_TURN_INSTRUCTIONS_MAX_CHARS),
      }),
    )
    .max(CORE_CHAT_MAX_PENDING_SYSTEM_INSTRUCTIONS)
    .optional(),
});
export type CoreChatHostedTurnSettings = z.output<
  typeof CoreChatHostedTurnSettingsSchema
>;

export const CoreChatHostedTurnSettingFieldSchema =
  CoreChatHostedTurnSettingsSchema.keyof();
export type CoreChatHostedTurnSettingField = z.output<
  typeof CoreChatHostedTurnSettingFieldSchema
>;
export const CORE_CHAT_HOSTED_TURN_SETTING_FIELDS: readonly CoreChatHostedTurnSettingField[] =
  CoreChatHostedTurnSettingFieldSchema.options;

export const CORE_CHAT_HOSTED_TURN_BASE_FIELDS: readonly CoreChatHostedTurnSettingField[] =
  CORE_CHAT_HOSTED_TURN_SETTING_FIELDS.filter(
    (field) => field !== 'billingExplicitlyChosen',
  );

export const CORE_CHAT_TERMINAL_DELIVERIES_REVISION = 2;
export const CORE_CHAT_TERMINAL_DELIVERIES_LIMIT = 32;
const terminalPlanDelivery = z.strictObject({
  messageId: id,
  state: z.enum(['cancelled', 'uncertain']),
  reason: z.enum([
    'Not sent to the terminal.',
    'May have been sent to the terminal. Check the terminal.',
  ]),
});
export type CoreChatTerminalPlanDelivery = z.output<
  typeof terminalPlanDelivery
>;

export const CORE_CHAT_HOSTED_TURN_BILLING_REVISION = 4;

export const CORE_CHAT_COWORK_TURN_HOST_REVISION = 5;
export const CoreChatCoworkTurnHostSchema = z.enum(['worker', 'main']);
export type CoreChatCoworkTurnHost = z.output<
  typeof CoreChatCoworkTurnHostSchema
>;
export const CORE_CHAT_COWORK_STARTER_REVISION = 9;
export const CORE_CHAT_COWORK_OWED_HISTORY_REVISION = 14;
export const CoreChatCoworkStarterSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('bot'),
    botModeOrigins: z.array(id).min(1).max(BOT_MODE_ORIGINS_MAX),
  }),
  z.strictObject({ kind: z.literal('watcher') }),
]);
export type CoreChatCoworkStarter = z.output<
  typeof CoreChatCoworkStarterSchema
>;
export const CORE_CHAT_COWORK_CLAUDE_FOLDER_REVISION = 15;
export const CORE_CHAT_COWORK_AUTO_REVISION = 16;
export const CORE_CHAT_PERSONAL_TURN_REVISION = 7;
export const CORE_CHAT_FORK_TOOL_RESULTS_REVISION = 6;
export const CORE_CHAT_FORK_TOOL_RESULTS_LIMIT = 256;
export const CORE_CHAT_FORK_TOOL_RESULT_MAX_CHARS = 1_024;

export const CORE_CHAT_HOSTED_TURN_ARCHIVED_REVISION = 18;

export const CORE_CHAT_HOSTED_TURN_MESSAGES_REVISION = 3;
export const CORE_CHAT_HOSTED_TURN_MESSAGES_MAX_BYTES = 128 * 1024 * 1024;

export const CoreChatHostedTurnSettingsGetParamsSchema = z.strictObject({
  scope: z.strictObject({ workspaceId: id, worktreeId: id }),
  chatId: id,
  fileTab: z.literal(true).optional(),
  includeTerminalPlanDeliveries: z.literal(true).optional(),
  includeBillingChoice: z.literal(true).optional(),
  includeForkToolResults: z.literal(true).optional(),
  checkPersonalTurn: z.literal(true).optional(),
  includeMessages: z.enum(['copied', 'full']).optional(),
  coworkTurn: z
    .strictObject({
      agent: z.string().min(1).max(64).nullable(),
      startedBy: CoreChatCoworkStarterSchema.optional(),
      unattended: z.literal(true).optional(),
      automatic: z.literal(true).optional(),
      leavesOwedHistory: z.literal(true).optional(),
      claudeFolder: z.string().min(1).max(4_096).nullable().optional(),
    })
    .optional(),
  checkCopilotTurn: z.literal(true).optional(),
  includeArchived: z.literal(true).optional(),
});

export const CoreChatHostedTurnSettingsGetResultSchema = z.strictObject({
  chat: z
    .strictObject({
      archived: z.literal(true).optional(),
      settings: CoreChatHostedTurnSettingsSchema,
      personalTurn: z.boolean().optional(),
      terminalPlanDeliveries: z
        .array(terminalPlanDelivery)
        .max(CORE_CHAT_TERMINAL_DELIVERIES_LIMIT)
        .optional(),
      answered: z
        .array(CoreChatHostedTurnSettingFieldSchema)
        .max(CORE_CHAT_HOSTED_TURN_SETTING_FIELDS.length),
      unreadable: z
        .array(CoreChatHostedTurnSettingFieldSchema)
        .max(CORE_CHAT_HOSTED_TURN_SETTING_FIELDS.length),
      model: z.string().nullable(),
      claudeForkResumeAt: id.optional(),
      claudeForkToolResults: z
        .array(
          z.strictObject({
            toolUseId: id,
            content: z.string().max(CORE_CHAT_FORK_TOOL_RESULT_MAX_CHARS),
          }),
        )
        .min(1)
        .max(CORE_CHAT_FORK_TOOL_RESULTS_LIMIT)
        .optional(),
      switchBackSettlesHistory: z.boolean().optional(),
      messages: canopyJsonValueSchemaWithin(
        CORE_CHAT_HOSTED_TURN_MESSAGES_MAX_BYTES,
      ).optional(),
    })
    .nullable(),
  fileTab: z
    .strictObject({
      filePath: z.string().optional(),
      fileViewMode: CoreChatFileViewModeSchema.optional(),
      fileDiffContext: CanopyJsonValueSchema.optional(),
    })
    .nullable()
    .optional(),
  coworkTurnHost: CoreChatCoworkTurnHostSchema.optional(),
  copilotTurn: CoreChatCopilotTurnSchema.optional(),
});
export type CoreChatHostedTurnSettingsGetResult = z.output<
  typeof CoreChatHostedTurnSettingsGetResultSchema
>;

export const CORE_CHAT_HOSTED_TURN_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.chat.hostedTurnSettings.get': defineCanopyQuery({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.read'],
      params: CoreChatHostedTurnSettingsGetParamsSchema,
      result: CoreChatHostedTurnSettingsGetResultSchema,
      error: CanopyErrorPayloadSchema.extend({
        code: z.enum(['core.chat.notFound']).optional(),
        retry: CanopyQueryRetryDirectiveSchema,
      }),
    }),
  });
