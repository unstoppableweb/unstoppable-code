import { z } from 'zod';

import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';
import { CORE_AGENT_RESUME_QUEUE_INSTRUCTION_DEFINITIONS } from './resume-queue';

export * from './resume-queue';

export const CORE_AGENT_USAGE_LIMIT_GRANTS = {
  host: 'core.agent.usageLimit.host',
} as const;

export const CORE_AGENT_USAGE_LIMIT_MAX_ENTRIES = 1024;
export const CORE_AGENT_USAGE_LIMIT_MAX_LABEL = 1024;
export const CORE_AGENT_USAGE_LIMIT_MAX_ID = 512;
export const CORE_AGENT_USAGE_LIMIT_MAX_CLAIM_KEY = 4096;
export const CORE_AGENT_USAGE_LIMIT_MAX_KEYS = 64;

const ERROR_CODES = [
  'core.agent.usageLimit.unavailable',
  'core.agent.usageLimit.unreadable',
] as const;

const IdSchema = z.string().min(1).max(CORE_AGENT_USAGE_LIMIT_MAX_ID);
const TimeSchema = z.number().finite();
const LabelSchema = z.string().max(CORE_AGENT_USAGE_LIMIT_MAX_LABEL);

export const CoreAgentUsageLimitTargetSchema = z.strictObject({
  projectId: IdSchema,
  worktreeId: IdSchema,
  chatId: IdSchema,
});

export const CoreAgentUsageLimitEntrySchema = z.strictObject({
  projectId: IdSchema,
  worktreeId: IdSchema,
  chatId: IdSchema,
  provider: z.enum([
    'claude',
    'codex',
    'ollama',
    'cursor',
    'opencode',
    'copilot',
    'antigravity',
  ]),
  interruptedUserMessageId: IdSchema.optional(),
  detectedAt: TimeSchema,
  usageResumeAccountEmail: z
    .string()
    .max(CORE_AGENT_USAGE_LIMIT_MAX_ID)
    .optional(),
  resetsAt: TimeSchema.optional(),
  resumeReason: z
    .enum(['usage_limit', 'provider_sign_in', 'app_shutdown', 'authentication'])
    .optional(),
  accountProxyAutoResumeSuppressed: z.literal(true).optional(),
  usageResumeAutoArmedAt: TimeSchema.optional(),
  accountProxyConnectionId: IdSchema.optional(),
  authenticationAttemptId: z
    .string()
    .max(CORE_AGENT_USAGE_LIMIT_MAX_ID)
    .optional(),
  workspaceName: LabelSchema,
  chatTitle: LabelSchema,
  workspaceType: z.enum(['single-repo', 'multi-repo', 'cowork']).optional(),
});
export type CoreAgentUsageLimitEntry = z.output<
  typeof CoreAgentUsageLimitEntrySchema
>;

const InterruptionSchema = z.strictObject({
  detectedAt: TimeSchema,
  userMessageId: IdSchema,
});

const ClaimKeySchema = z
  .string()
  .min(1)
  .max(CORE_AGENT_USAGE_LIMIT_MAX_CLAIM_KEY);
const EmptyResultSchema = z.strictObject({});
const errorSchema = inherentOperationErrorSchema(ERROR_CODES);

const common = {
  plane: 'core',
  domain: 'agent',
  version: 1,
  placement: 'core-only',
  requiredGrants: [CORE_AGENT_USAGE_LIMIT_GRANTS.host],
  error: errorSchema,
} as const;

export const CORE_AGENT_USAGE_LIMIT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.agent.usageLimit.list': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      params: z.strictObject({}),
      result: z.strictObject({
        entries: z
          .array(CoreAgentUsageLimitEntrySchema)
          .max(CORE_AGENT_USAGE_LIMIT_MAX_ENTRIES),
      }),
    }),
    'core.agent.usageLimit.hasCodexAuthenticationGrant':
      defineCanopyInstruction({
        ...common,
        idempotency: 'inherent',
        params: z.strictObject({
          attemptId: IdSchema,
          authFingerprint: IdSchema,
        }),
        result: z.strictObject({ granted: z.boolean() }),
      }),
    'core.agent.usageLimit.record': defineCanopyInstruction({
      ...common,
      idempotency: 'none',
      params: z.strictObject({ entry: CoreAgentUsageLimitEntrySchema }),
      result: EmptyResultSchema,
    }),
    'core.agent.usageLimit.recordInterrupted': defineCanopyInstruction({
      ...common,
      idempotency: 'none',
      params: z.strictObject({
        entries: z
          .array(
            CoreAgentUsageLimitEntrySchema.extend({
              turnStartedAt: TimeSchema.optional(),
            }),
          )
          .max(CORE_AGENT_USAGE_LIMIT_MAX_ENTRIES),
      }),
      result: EmptyResultSchema,
    }),
    'core.agent.usageLimit.claimAutoArm': defineCanopyInstruction({
      ...common,
      idempotency: 'none',
      params: z.strictObject({
        target: CoreAgentUsageLimitTargetSchema,
        interruption: InterruptionSchema,
        armedAt: TimeSchema,
      }),
      result: z.strictObject({ claimed: z.boolean() }),
    }),
    'core.agent.usageLimit.releaseAutoArm': defineCanopyInstruction({
      ...common,
      idempotency: 'none',
      params: z.strictObject({
        target: CoreAgentUsageLimitTargetSchema,
        interruption: InterruptionSchema,
      }),
      result: EmptyResultSchema,
    }),
    'core.agent.usageLimit.suppressAccountProxyRecovery':
      defineCanopyInstruction({
        ...common,
        idempotency: 'none',
        params: z.strictObject({
          interruptions: z
            .array(
              z.strictObject({
                target: CoreAgentUsageLimitTargetSchema,
                interruptionId: z.string().max(CORE_AGENT_USAGE_LIMIT_MAX_ID),
              }),
            )
            .max(CORE_AGENT_USAGE_LIMIT_MAX_ENTRIES),
        }),
        result: EmptyResultSchema,
      }),
    'core.agent.usageLimit.clear': defineCanopyInstruction({
      ...common,
      idempotency: 'none',
      params: z.strictObject({
        target: CoreAgentUsageLimitTargetSchema,
        onlyIfDetectedBefore: TimeSchema.optional(),
        onlyIfDetectedAt: TimeSchema.optional(),
      }),
      result: z.strictObject({ preservedNewerRecord: z.boolean() }),
    }),
    'core.agent.usageLimit.clearAuthentication': defineCanopyInstruction({
      ...common,
      idempotency: 'none',
      params: z.strictObject({
        target: CoreAgentUsageLimitTargetSchema,
        attemptId: z.string().max(CORE_AGENT_USAGE_LIMIT_MAX_ID),
      }),
      result: EmptyResultSchema,
    }),
    'core.agent.usageLimit.recordCodexAuthenticationGrant':
      defineCanopyInstruction({
        ...common,
        idempotency: 'none',
        params: z.strictObject({
          attemptId: IdSchema,
          authFingerprint: IdSchema,
        }),
        result: EmptyResultSchema,
      }),
    'core.agent.usageLimit.revokeCodexAuthenticationGrant':
      defineCanopyInstruction({
        ...common,
        idempotency: 'none',
        params: z.strictObject({ attemptId: IdSchema }),
        result: EmptyResultSchema,
      }),
    'core.agent.usageLimit.claimCodexAuthenticationResume':
      defineCanopyInstruction({
        ...common,
        idempotency: 'none',
        params: z.strictObject({
          key: ClaimKeySchema,
          equivalentKeys: z
            .array(ClaimKeySchema)
            .max(CORE_AGENT_USAGE_LIMIT_MAX_KEYS),
        }),
        result: z.strictObject({ claimed: z.boolean() }),
      }),
    'core.agent.usageLimit.clearCodexAuthenticationResumeClaim':
      defineCanopyInstruction({
        ...common,
        idempotency: 'none',
        params: z.strictObject({
          keys: z
            .array(ClaimKeySchema)
            .min(1)
            .max(CORE_AGENT_USAGE_LIMIT_MAX_KEYS),
        }),
        result: EmptyResultSchema,
      }),
    ...CORE_AGENT_RESUME_QUEUE_INSTRUCTION_DEFINITIONS,
  });

export const CORE_AGENT_USAGE_LIMIT_OPERATIONS: readonly string[] = Object.keys(
  CORE_AGENT_USAGE_LIMIT_INSTRUCTION_DEFINITIONS,
);
