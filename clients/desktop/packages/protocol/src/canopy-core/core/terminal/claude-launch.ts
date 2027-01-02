import { z } from 'zod';
import { CHAT_THINKING_LEVELS } from '../../../thinking';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import { CoreApprovalStoredRuleSchema } from '../approval/rules';
import { CoreChatTurnCancelErrorSchema } from '../chat/commands-messaging';
import { CanopyErrorPayloadSchema } from '../shared';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../shared-messaging';
import {
  CORE_TERMINAL_CLAUDE_LOST_UNSUPPORTED_CODE,
  CoreTerminalClaudeChatFactsSchema,
  CoreTerminalClaudeChatOutcomeSchema,
  CoreTerminalClaudeInputOutcomeSchema,
  CoreTerminalClaudeInputStatusSchema,
  CoreTerminalClaudeLostOutcomeSchema,
  CoreTerminalClaudeLostStatusSchema,
} from './claude-chat';
import { CoreWorkspacePluginSelectionsSchema } from '../workspace/guarded-commands';

export * from './claude-chat';

export const CORE_TERMINAL_CLAUDE_LAUNCH_GRANTS = {
  write: 'core.chat.write',
} as const;

export const CORE_TERMINAL_CLAUDE_LAUNCH_HANDOFF_MAX_CHARS = 16_000;

export const CORE_TERMINAL_CLAUDE_LAUNCH_MAX_SESSION_RULES = 256;

export const CORE_TERMINAL_CLAUDE_LAUNCH_ERROR_CODES = [
  'core.chat.scopeReadOnly',
  'core.terminal.claude.retiredScope',
  CORE_TERMINAL_CLAUDE_LOST_UNSUPPORTED_CODE,
] as const;

const id = z.string().min(1).max(256);

export const CoreTerminalClaudeTurnStateSchema = z.enum([
  'uninitialized',
  'starting',
  'idle',
  'running',
  'exited',
  'error',
  'cleaning_up',
]);
export type CoreTerminalClaudeTurnState = z.output<
  typeof CoreTerminalClaudeTurnStateSchema
>;

export const CoreTerminalClaudeRuntimeStateSchema = z.strictObject({
  terminalId: id.optional(),
  sessionKey: id.optional(),
  sdkSessionId: id.optional(),
  turnState: CoreTerminalClaudeTurnStateSchema,
  readyForInput: z.boolean().optional(),
  firstOutputAt: z.number().int().min(0).optional(),
  startedAt: z.number().int().min(0).optional(),
  lastHookAt: z.number().int().min(0).optional(),
  lastSyncAt: z.number().int().min(0).optional(),
  lastError: z.string().max(4096).optional(),
});
export type CoreTerminalClaudeRuntimeState = z.output<
  typeof CoreTerminalClaudeRuntimeStateSchema
>;

export const CoreTerminalClaudePluginSelectionsSchema =
  CoreWorkspacePluginSelectionsSchema.extend({
    bundleIds: z.array(z.string().min(1).max(256)).max(256).optional(),
  });
export type CoreTerminalClaudePluginSelections = z.output<
  typeof CoreTerminalClaudePluginSelectionsSchema
>;

export const CoreTerminalClaudeSeedBlockSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('text'),
    text: z.string().max(131_072),
  }),
  z.strictObject({
    type: z.literal('thinking'),
    text: z.string().max(131_072),
  }),
  z.strictObject({
    type: z.literal('compaction_info'),
    summary: z.string().max(32_768).optional(),
    reason: z.string().max(1024).optional(),
  }),
]);
export type CoreTerminalClaudeSeedBlock = z.output<
  typeof CoreTerminalClaudeSeedBlockSchema
>;

export const CoreTerminalClaudeSeedMessageSchema = z.strictObject({
  id,
  role: z.enum(['user', 'assistant']),
  timestamp: z.number().int().min(0),
  blocks: z.array(CoreTerminalClaudeSeedBlockSchema).max(256),
});
export type CoreTerminalClaudeSeedMessage = z.output<
  typeof CoreTerminalClaudeSeedMessageSchema
>;

export const CoreTerminalClaudeLaunchSeedTabSchema = z.strictObject({
  id,
  title: z.string().max(512),
  createdAt: z.string().min(1).max(128),
  model: z.string().min(1).max(256).optional(),
  providerType: z
    .enum(['claude', 'codex', 'cursor', 'opencode', 'ollama'])
    .optional(),
  thinkingLevel: z.enum(CHAT_THINKING_LEVELS).optional(),
  interfaceMode: z.enum(['canopy', 'claude-code', 'auto']).optional(),
  planMode: z.boolean().optional(),
  approvalMode: z.enum(['ask', 'auto', 'full-access']).optional(),
  sessionApprovalRules: z
    .array(CoreApprovalStoredRuleSchema)
    .max(CORE_TERMINAL_CLAUDE_LAUNCH_MAX_SESSION_RULES)
    .optional(),
  deferredToolsAllowed: z.boolean().optional(),
  pluginSelections: CoreTerminalClaudePluginSelectionsSchema.optional(),
  sdkSessionId: id.optional(),
  messages: z.array(CoreTerminalClaudeSeedMessageSchema).max(500),
});
export type CoreTerminalClaudeLaunchSeedTab = z.output<
  typeof CoreTerminalClaudeLaunchSeedTabSchema
>;

export const CoreTerminalClaudeLaunchParamsSchema = z.strictObject({
  scope: z.strictObject({ workspaceId: id, worktreeId: id }),
  chatId: id,
  sessionKey: id,
  assistantMode: z.enum(['default', 'app-advisor']).optional(),
  interfaceMode: z.enum(['auto', 'claude-code']).optional(),
  initialPromptPresent: z.boolean().optional(),
  hookPromptMessageId: id.optional(),
  initialPromptTurnId: id.optional(),
  initialPromptIdempotencyKey: id.optional(),
  preflightAuthReady: z.boolean().optional(),
  seedTab: CoreTerminalClaudeLaunchSeedTabSchema.optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreTerminalClaudeLaunchParams = z.output<
  typeof CoreTerminalClaudeLaunchParamsSchema
>;

export const CoreTerminalClaudeLaunchPreparedTabSchema = z.strictObject({
  model: z.string().min(1).max(256).optional(),
  providerType: z
    .enum(['claude', 'codex', 'cursor', 'opencode', 'ollama'])
    .optional(),
  thinkingLevel: z.enum(CHAT_THINKING_LEVELS).optional(),
  planMode: z.boolean(),
  approvalMode: z.enum(['ask', 'auto', 'full-access']).optional(),
  sessionApprovalRules: z
    .array(CoreApprovalStoredRuleSchema)
    .max(CORE_TERMINAL_CLAUDE_LAUNCH_MAX_SESSION_RULES),
  deferredToolsAllowed: z.boolean(),
  pluginSelections: CoreTerminalClaudePluginSelectionsSchema.optional(),
});
export type CoreTerminalClaudeLaunchPreparedTab = z.output<
  typeof CoreTerminalClaudeLaunchPreparedTabSchema
>;

export const CoreTerminalClaudeLaunchResultSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({
      status: z.literal('prepared'),
      sessionKey: id,
      sdkSessionId: id,
      existingSdkSessionId: id.optional(),
      persistForkHandoffAfterSpawn: z.boolean(),
      interfaceMode: z.enum(['auto', 'claude-code']),
      state: CoreTerminalClaudeRuntimeStateSchema,
      tab: CoreTerminalClaudeLaunchPreparedTabSchema,
      initialPlanImplementationId: id.optional(),
      isNativeAutomationInput: z.boolean(),
      hasRetainedManagedTerminalPaste: z.boolean(),
      handoffTranscriptText: z
        .string()
        .max(CORE_TERMINAL_CLAUDE_LAUNCH_HANDOFF_MAX_CHARS)
        .optional(),
    }),
    z.strictObject({
      status: z.literal('rejected'),
      code: z.enum([
        'chat_not_found',
        'unsupported_provider',
        'retained_input_withdrawn',
        'retained_input_requires_host',
        'auth_unavailable',
      ]),
      message: z.string().min(1).max(1024),
    }),
  ],
);
export type CoreTerminalClaudeLaunchResult = z.output<
  typeof CoreTerminalClaudeLaunchResultSchema
>;

export const CoreTerminalClaudeLaunchSettleOutcomeSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('hookPromptHandoff'),
      messageId: id,
    }),
    z.strictObject({
      kind: z.literal('spawned'),
      terminalId: id,
      lastHookAt: z.number().int().min(0),
      persistForkHandoff: z.boolean(),
      sdkSessionId: id,
      nativeAutomationInputId: id.optional(),
    }),
    z.strictObject({
      kind: z.literal('failed'),
      lastError: z.string().min(1).max(4096),
      planImplementationUserMessageId: id.optional(),
      preserveExistingState: z.boolean().optional(),
    }),
    z.strictObject({
      kind: z.literal('exited'),
      exitState: CoreTerminalClaudeRuntimeStateSchema.optional(),
      planImplementationUserMessageId: id.optional(),
      planOutcome: z.enum(['cancelled', 'failed']).optional(),
    }),
    z.strictObject({
      kind: z.literal('plan'),
      phase: z.enum(['started', 'completed', 'failed', 'cancelled']),
      planImplementationUserMessageId: id,
    }),
    z.strictObject({
      kind: z.literal('progress'),
      sequence: z.number().int().min(0),
      state: CoreTerminalClaudeRuntimeStateSchema,
    }),
    z.strictObject({
      kind: z.literal('chatStarted'),
      firedAt: z.iso.datetime({ offset: true }),
    }),
    CoreTerminalClaudeChatOutcomeSchema,
    CoreTerminalClaudeInputOutcomeSchema,
    CoreTerminalClaudeLostOutcomeSchema,
  ],
);
export type CoreTerminalClaudeLaunchSettleOutcome = z.output<
  typeof CoreTerminalClaudeLaunchSettleOutcomeSchema
>;

export const CoreTerminalClaudeLaunchSettleParamsSchema = z.strictObject({
  scope: z.strictObject({ workspaceId: id, worktreeId: id }),
  chatId: id,
  sessionKey: id,
  outcome: CoreTerminalClaudeLaunchSettleOutcomeSchema,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreTerminalClaudeLaunchSettleParams = z.output<
  typeof CoreTerminalClaudeLaunchSettleParamsSchema
>;

export const CoreTerminalClaudeLaunchSettleResultSchema = z.strictObject({
  applied: z.boolean(),
  superseded: z.boolean(),
  planMatched: z.boolean().optional(),
  state: CoreTerminalClaudeRuntimeStateSchema.optional(),
  chat: CoreTerminalClaudeChatFactsSchema.optional(),
  input: CoreTerminalClaudeInputStatusSchema.optional(),
  lost: CoreTerminalClaudeLostStatusSchema.optional(),
});
export type CoreTerminalClaudeLaunchSettleResult = z.output<
  typeof CoreTerminalClaudeLaunchSettleResultSchema
>;

const ERROR_SCHEMA = CanopyErrorPayloadSchema.extend({
  code: z.enum(CORE_TERMINAL_CLAUDE_LAUNCH_ERROR_CODES).optional(),
  retry: CoreChatTurnCancelErrorSchema.shape.retry,
});

export const CORE_TERMINAL_CLAUDE_LAUNCH_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.terminal.claude.launch': defineCanopyInstruction({
      plane: 'core',
      domain: 'terminal',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_TERMINAL_CLAUDE_LAUNCH_GRANTS.write],
      params: CoreTerminalClaudeLaunchParamsSchema,
      result: CoreTerminalClaudeLaunchResultSchema,
      error: ERROR_SCHEMA,
    }),
    'core.terminal.claude.launch.settle': defineCanopyInstruction({
      plane: 'core',
      domain: 'terminal',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_TERMINAL_CLAUDE_LAUNCH_GRANTS.write],
      params: CoreTerminalClaudeLaunchSettleParamsSchema,
      result: CoreTerminalClaudeLaunchSettleResultSchema,
      error: ERROR_SCHEMA,
    }),
  });
