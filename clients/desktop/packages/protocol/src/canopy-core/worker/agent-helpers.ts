import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyKeyedRetryDirectiveSchema,
} from '../errors';

/*
 * `worker.agent.helper.run` (CAN-4122): one helper model call (branch name,
 * commit message, summary, review, diagram, automation text, local memory,
 * pipeline advisor turn) on a worker, as the child dispatch of a
 * `core.helper.run` operation. Params carry ids only; the request itself is
 * staged by the owning core's host until CAN-4115 makes it portable.
 */
export const WORKER_AGENT_GRANTS = {
  execute: 'worker.agent.execute',
  auth: 'worker.agent.auth',
  read: 'worker.agent.read',
  usageRead: 'worker.agent.usage.read',
  /** Settling the agent worker's host requests; the owner alone holds it. */
  host: 'worker.agent.host',
} as const;

export const WORKER_AGENT_HELPER_KINDS = [
  'automation_if_command_generation',
  'bot_avatar_generation',
  'bot_job_suggestion',
  'bot_share_fix',
  'branch_naming',
  'chat_archive_summary',
  'chat_handoff_summary',
  'chat_summary',
  'code_review_annotations',
  'code_review_diagram',
  'commit_message_generation',
  'cron_generation',
  'gmail_trigger_poll',
  'local_memory_chat_profile',
  'local_memory_consolidation',
  'pipeline_advisor',
  'pr_generation',
  'pr_split_planning',
  'skill_suggestion_scan',
  'slack_agent_routing',
  'slack_relevance',
  'worktree_plan_diagram',
  'worktree_summary',
] as const;
export type WorkerAgentHelperKind = (typeof WORKER_AGENT_HELPER_KINDS)[number];

/** Window-scoped, report-only Bot requests use the same owner broker. */
export type BotHelperKind =
  | 'bot_avatar_generation'
  | 'bot_share_fix'
  | 'bot_job_suggestion';

export function isBotHelperKind(kind: string): kind is BotHelperKind {
  return (
    kind === 'bot_avatar_generation' ||
    kind === 'bot_share_fix' ||
    kind === 'bot_job_suggestion'
  );
}

export const WORKER_AGENT_HELPER_ERROR_CODES = [
  'worker.agent.helperLaunchUnavailable',
  'worker.agent.idempotencyKeyReused',
] as const;
export const WORKER_AGENT_HELPER_FAILED_CODE = 'worker.agent.helperFailed';
export const WORKER_AGENT_HELPER_FAILED_MESSAGE =
  'The helper model call failed.';
export const WORKER_AGENT_HELPER_MODEL_MAX = 256;

const id = z.string().min(1).max(512);
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const WorkerAgentHelperScopeSchema = z.strictObject({
  workspaceId: id.optional(),
  worktreeId: id.optional(),
  chatId: id.optional(),
  executionId: id.optional(),
  repoId: id.optional(),
  authorityId: id.optional(),
  targetId: id.optional(),
});
export type WorkerAgentHelperScope = z.output<
  typeof WorkerAgentHelperScopeSchema
>;

export const WorkerAgentHelperRunParamsSchema = z.strictObject({
  helperRunId: id,
  kind: z.enum(WORKER_AGENT_HELPER_KINDS),
  scope: WorkerAgentHelperScopeSchema,
  model: z.string().min(1).max(WORKER_AGENT_HELPER_MODEL_MAX),
});
export type WorkerAgentHelperRunParams = z.output<
  typeof WorkerAgentHelperRunParamsSchema
>;

export const WorkerAgentHelperUsageSchema = z.strictObject({
  inputTokens: count.optional(),
  outputTokens: count.optional(),
  cacheReadInputTokens: count.optional(),
  cacheCreationInputTokens: count.optional(),
  reasoningOutputTokens: count.optional(),
  totalCostUsd: z.number().min(0).max(1_000_000).optional(),
  messageCount: count.optional(),
  assistantMessageCount: count.optional(),
});
export type WorkerAgentHelperUsage = z.output<
  typeof WorkerAgentHelperUsageSchema
>;

export const WorkerAgentHelperResultDigestSchema = z.strictObject({
  present: z.boolean(),
  sha256: z
    .string()
    .regex(/^sha256:[0-9a-f]{64}$/)
    .nullable(),
  bytes: count.nullable(),
});

const base = {
  helperRunId: id,
  kind: z.enum(WORKER_AGENT_HELPER_KINDS),
  usage: WorkerAgentHelperUsageSchema,
};
export const WorkerAgentHelperRunResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    ...base,
    status: z.literal('succeeded'),
    result: WorkerAgentHelperResultDigestSchema,
  }),
  z.strictObject({
    ...base,
    status: z.literal('failed'),
    error: z.strictObject({
      code: z.literal(WORKER_AGENT_HELPER_FAILED_CODE),
      message: z.string().min(1).max(1_024),
    }),
  }),
  z.strictObject({ ...base, status: z.literal('cancelled') }),
]);
export type WorkerAgentHelperRunResult = z.output<
  typeof WorkerAgentHelperRunResultSchema
>;

export const WorkerAgentHelperRunErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(WORKER_AGENT_HELPER_ERROR_CODES).optional(),
  retry: CanopyKeyedRetryDirectiveSchema,
});

export const WORKER_AGENT_HELPER_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.agent.helper.run': defineCanopyInstruction({
      plane: 'worker',
      domain: 'agent',
      // 2 (CAN-9804): the `slack_agent_routing` kind, which a version 1
      // reader rejects. 3 (CAN-9803): the `slack_relevance` kind, which a
      // version 2 reader rejects. 4 (CAN-9946): the `bot_avatar_generation`
      // kind, which a version 3 reader rejects. 5 (CAN-10030): the
      // `bot_share_fix` kind, which a version 4 reader rejects. 6
      // (CAN-10503): the `gmail_trigger_poll` kind, which a version 5 reader
      // rejects. 7 (CAN-10625): the `bot_job_suggestion` kind, which a
      // version 6 reader rejects.
      version: 7,
      placement: 'target-selectable',
      idempotency: 'keyed',
      requiredGrants: [WORKER_AGENT_GRANTS.execute],
      params: WorkerAgentHelperRunParamsSchema,
      result: WorkerAgentHelperRunResultSchema,
      error: WorkerAgentHelperRunErrorSchema,
    }),
  });
