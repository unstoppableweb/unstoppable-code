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

export const CORE_PULL_REQUEST_COMMIT_MESSAGES_GRANTS = {
  generate: 'core.pullRequest.commitMessages.generate',
} as const;

export const CORE_PULL_REQUEST_COMMIT_MESSAGES_GENERATE_CANCEL =
  'core.pullRequest.commitMessages.generate.cancel';

export const CORE_PULL_REQUEST_COMMIT_MESSAGES_ERROR_CODES = [
  'core.pullRequest.commitMessages.readOnlyScope',
  'core.pullRequest.commitMessages.unavailable',
  'core.pullRequest.commitMessages.routeUnavailable',
] as const;

const ID = z.string().min(1).max(512);
const MODEL = z.string().min(1).max(WORKER_AGENT_HELPER_MODEL_MAX);
const REPO_NAME = z.string().min(1).max(512);
const MESSAGE = z.string().min(1).max(65_536);
const ERROR_TEXT = z.string().min(1).max(4_096);
const INSTRUCTIONS = z.string().max(65_536);

export const CORE_PULL_REQUEST_COMMIT_MESSAGES_PROXY_TICKETS_MAX = 17;

export const CorePullRequestCommitMessageProxyTicketSchema = z.strictObject({
  model: MODEL,
  ticket: z.uuid(),
});
export type CorePullRequestCommitMessageProxyTicket = z.output<
  typeof CorePullRequestCommitMessageProxyTicketSchema
>;

export const CORE_COMMIT_MESSAGE_INSTRUCTION_MODES = [
  'default',
  'append',
  'replace',
] as const;
export type CoreCommitMessageInstructionMode =
  (typeof CORE_COMMIT_MESSAGE_INSTRUCTION_MODES)[number];

export const CORE_COMMIT_MESSAGE_SKIP_REASONS = [
  'no_uncommitted_changes',
  'no_remote_tracking',
] as const;
export type CoreCommitMessageSkipReason =
  (typeof CORE_COMMIT_MESSAGE_SKIP_REASONS)[number];

export const CorePullRequestCommitMessagesGenerateParamsSchema = z.strictObject(
  {
    workspaceId: ID,
    worktreeId: ID,
    repoIds: z.array(ID).max(256).optional(),
    commitOnly: z.boolean().optional(),
    model: MODEL,
    fallbackModels: z.array(MODEL).max(16).optional(),
    thinkingLevel: z.enum(THINKING_LEVELS).optional(),
    instructions: INSTRUCTIONS.optional(),
    instructionMode: z.enum(CORE_COMMIT_MESSAGE_INSTRUCTION_MODES).optional(),
    localMemoryEnabled: z.boolean().optional(),
    workOwner: WorkerAgentHostWorkOwnerSchema.nullable().optional(),
    proxyTickets: z
      .array(CorePullRequestCommitMessageProxyTicketSchema)
      .max(CORE_PULL_REQUEST_COMMIT_MESSAGES_PROXY_TICKETS_MAX)
      .optional(),
    _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
  },
);
export type CorePullRequestCommitMessagesGenerateParams = z.output<
  typeof CorePullRequestCommitMessagesGenerateParamsSchema
>;

export const CorePullRequestCommitMessageRepoResultSchema = z.strictObject({
  repoId: ID.optional(),
  repoName: REPO_NAME,
  message: MESSAGE,
});
export type CorePullRequestCommitMessageRepoResult = z.output<
  typeof CorePullRequestCommitMessageRepoResultSchema
>;

export const CorePullRequestCommitMessageSkippedRepoSchema = z.strictObject({
  repoId: ID.optional(),
  repoName: REPO_NAME,
  reason: z.enum(CORE_COMMIT_MESSAGE_SKIP_REASONS),
});
export type CorePullRequestCommitMessageSkippedRepo = z.output<
  typeof CorePullRequestCommitMessageSkippedRepoSchema
>;

export const CorePullRequestCommitMessageFailedRepoSchema = z.strictObject({
  repoId: ID.optional(),
  repoName: REPO_NAME,
  error: ERROR_TEXT,
});
export type CorePullRequestCommitMessageFailedRepo = z.output<
  typeof CorePullRequestCommitMessageFailedRepoSchema
>;

export const CorePullRequestCommitMessagesGenerateResultSchema = z.strictObject(
  {
    repos: z.array(CorePullRequestCommitMessageRepoResultSchema).max(256),
    skippedRepos: z
      .array(CorePullRequestCommitMessageSkippedRepoSchema)
      .max(256),
    failedRepos: z.array(CorePullRequestCommitMessageFailedRepoSchema).max(256),
    cancelled: z.boolean().optional(),
    usage: WorkerAgentHelperUsageSchema.optional(),
  },
);
export type CorePullRequestCommitMessagesGenerateResult = z.output<
  typeof CorePullRequestCommitMessagesGenerateResultSchema
>;

export const CorePullRequestCommitMessagesErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(CORE_PULL_REQUEST_COMMIT_MESSAGES_ERROR_CODES).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const CORE_PULL_REQUEST_COMMIT_MESSAGES_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.pullRequest.commitMessages.generate': defineCanopyInstruction({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CORE_PULL_REQUEST_COMMIT_MESSAGES_GRANTS.generate],
      params: CorePullRequestCommitMessagesGenerateParamsSchema,
      result: CorePullRequestCommitMessagesGenerateResultSchema,
      error: CorePullRequestCommitMessagesErrorSchema,
    }),
  });
