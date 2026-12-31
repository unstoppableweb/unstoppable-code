import { z } from 'zod';
import { THINKING_LEVELS } from '../../../thinking';
import { CanopyUnkeyedInstructionRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import {
  WORKER_AGENT_HELPER_MODEL_MAX,
  WorkerAgentHelperUsageSchema,
} from '../../worker/agent-helpers';
import { WorkerAgentHostWorkOwnerSchema } from '../../worker/agent-host-requests';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../shared';
import { CoreChatModelConfigSchema } from './commands-lifecycle';

export const CORE_CHAT_HANDOFF_SUMMARY_CANCEL =
  'core.chat.handoffSummary.generate.cancel';

export const CORE_CHAT_HANDOFF_SUMMARY_GRANTS = {
  generate: 'core.chat.handoffSummary.generate',
} as const;

export const CORE_CHAT_HANDOFF_SUMMARY_KINDS = [
  'continue-on-other-harness',
  'stale-session',
  'archived-chat',
  'oversized-chat',
] as const;
export type CoreChatHandoffSummaryKind =
  (typeof CORE_CHAT_HANDOFF_SUMMARY_KINDS)[number];

export const CORE_CHAT_HANDOFF_SUMMARY_UNAVAILABLE_REASONS = [
  'local-unavailable',
  'unavailable',
  'unsupported',
] as const;
export type CoreChatHandoffSummaryUnavailableReason =
  (typeof CORE_CHAT_HANDOFF_SUMMARY_UNAVAILABLE_REASONS)[number];

export const CORE_CHAT_HANDOFF_SUMMARY_ERROR_CODES = [
  'core.chat.handoffSummary.emptyConversation',
  'core.chat.handoffSummary.policyBlocked',
  'core.chat.handoffSummary.noBillingSource',
  'core.chat.handoffSummary.unavailable',
  'core.chat.handoffSummary.failed',
] as const;
export type CoreChatHandoffSummaryErrorCode =
  (typeof CORE_CHAT_HANDOFF_SUMMARY_ERROR_CODES)[number];

const ID = z.string().min(1).max(512);
const MODEL = z.string().min(1).max(WORKER_AGENT_HELPER_MODEL_MAX);
export const CORE_CHAT_HANDOFF_SUMMARY_CONVERSATION_TEXT_MAX = 64_000_000;
const CONVERSATION_TEXT = z
  .string()
  .max(CORE_CHAT_HANDOFF_SUMMARY_CONVERSATION_TEXT_MAX);
const SUMMARY_TEXT = z.string().min(1).max(1_000_000);

export const CoreChatHandoffSummaryGenerateParamsSchema = z.strictObject({
  projectId: ID,
  worktreeId: ID,
  chatId: ID.optional(),
  conversationText: CONVERSATION_TEXT.optional(),
  useDefaultModel: z.boolean().optional(),
  model: MODEL.optional(),
  kind: z.enum(CORE_CHAT_HANDOFF_SUMMARY_KINDS).optional(),
  workOwner: WorkerAgentHostWorkOwnerSchema.nullable().optional(),
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});
export type CoreChatHandoffSummaryGenerateParams = z.output<
  typeof CoreChatHandoffSummaryGenerateParamsSchema
>;

export const CoreChatHandoffSummaryModelUnavailableSchema = z.strictObject({
  model: MODEL,
  reason: z.enum(CORE_CHAT_HANDOFF_SUMMARY_UNAVAILABLE_REASONS),
  defaultModel: MODEL.optional(),
});
export type CoreChatHandoffSummaryModelUnavailable = z.output<
  typeof CoreChatHandoffSummaryModelUnavailableSchema
>;

export type CoreChatHandoffSummaryThinkingLevel =
  (typeof THINKING_LEVELS)[number];

export type CoreChatHandoffSummaryModelConfig = z.output<
  typeof CoreChatModelConfigSchema
>;

export const CoreChatHandoffSummaryDeferredProxyRouteSchema = z.strictObject({
  model: MODEL,
  thinkingLevel: z.enum(THINKING_LEVELS),
  modelConfig: CoreChatModelConfigSchema.optional(),
  conversationText: CONVERSATION_TEXT.min(1).optional(),
});
export type CoreChatHandoffSummaryDeferredProxyRoute = z.output<
  typeof CoreChatHandoffSummaryDeferredProxyRouteSchema
>;

export const CoreChatHandoffSummaryGenerateResultSchema = z.strictObject({
  summary: SUMMARY_TEXT.optional(),
  modelUnavailable: CoreChatHandoffSummaryModelUnavailableSchema.optional(),
  deferredToMainProxyRoute:
    CoreChatHandoffSummaryDeferredProxyRouteSchema.optional(),
  resolvedConversationText: CONVERSATION_TEXT.optional(),
  model: MODEL.optional(),
  thinkingLevel: z.enum(THINKING_LEVELS).optional(),
  modelConfig: CoreChatModelConfigSchema.optional(),
  usage: WorkerAgentHelperUsageSchema.optional(),
});
export type CoreChatHandoffSummaryGenerateResult = z.output<
  typeof CoreChatHandoffSummaryGenerateResultSchema
>;

export const CoreChatHandoffSummaryErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(CORE_CHAT_HANDOFF_SUMMARY_ERROR_CODES).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const CORE_CHAT_HANDOFF_SUMMARY_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.handoffSummary.generate': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CORE_CHAT_HANDOFF_SUMMARY_GRANTS.generate],
      params: CoreChatHandoffSummaryGenerateParamsSchema,
      result: CoreChatHandoffSummaryGenerateResultSchema,
      error: CoreChatHandoffSummaryErrorSchema,
    }),
  });
