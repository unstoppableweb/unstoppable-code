import { z } from 'zod';

import { CanopyRequestMetadataSchema } from '../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../errors';
import {
  WORKER_AGENT_PROVIDER_AUTH_STATES,
  WORKER_AGENT_PROVIDER_IDS,
  WORKER_AGENT_PROVIDER_MAX_MODELS,
  WorkerAgentModelSchema,
  WorkerAgentProviderUsageLimitSchema,
} from './agent-providers';

export const WORKER_AGENT_PROVIDER_FACTS_PUBLISH_GRANT =
  'worker.agent.providerFacts.publish' as const;

export const WORKER_AGENT_PROVIDER_FACTS_CODES = {
  revisionConflict: 'worker.agent.providerFactsRevisionConflict',
} as const;

const id = z.string().min(1).max(512);
const publisherId = z.string().uuid();
const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const WorkerAgentProviderFactsScopeSchema = z.strictObject({
  workspaceId: id.optional(),
  worktreeId: id.optional(),
  chatId: id.optional(),
});
export type WorkerAgentProviderFactsScope = z.output<
  typeof WorkerAgentProviderFactsScopeSchema
>;

export const WorkerAgentProviderFactSchema = z.strictObject({
  providerId: z.enum(WORKER_AGENT_PROVIDER_IDS),
  authState: z.enum(WORKER_AGENT_PROVIDER_AUTH_STATES),
  models: z.array(WorkerAgentModelSchema).max(WORKER_AGENT_PROVIDER_MAX_MODELS),
  usageLimit: WorkerAgentProviderUsageLimitSchema.nullable(),
});
export type WorkerAgentProviderFact = z.output<
  typeof WorkerAgentProviderFactSchema
>;

export const WorkerAgentProviderFactsSchema = z.strictObject({
  scope: WorkerAgentProviderFactsScopeSchema,
  probe: z.boolean(),
  checkedAt: z.iso.datetime({ offset: true }),
  providers: z
    .array(WorkerAgentProviderFactSchema)
    .max(WORKER_AGENT_PROVIDER_IDS.length),
});
export type WorkerAgentProviderFacts = z.output<
  typeof WorkerAgentProviderFactsSchema
>;

export const WorkerAgentProviderFactsPublishParamsSchema = z.strictObject({
  publisherId,
  revision,
  facts: WorkerAgentProviderFactsSchema,
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type WorkerAgentProviderFactsPublishParams = z.input<
  typeof WorkerAgentProviderFactsPublishParamsSchema
>;
export const WorkerAgentProviderFactsPublishResultSchema = z.strictObject({
  publisherId,
  revision,
});
export type WorkerAgentProviderFactsPublishResult = z.output<
  typeof WorkerAgentProviderFactsPublishResultSchema
>;
export const WorkerAgentProviderFactsPublishErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .literal(WORKER_AGENT_PROVIDER_FACTS_CODES.revisionConflict)
      .optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const WORKER_AGENT_PROVIDER_FACTS_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.agent.provider.facts.publish': defineCanopyInstruction({
      plane: 'worker',
      domain: 'agent',
      placement: 'worker-only',
      version: 1,
      requiredGrants: [WORKER_AGENT_PROVIDER_FACTS_PUBLISH_GRANT],
      idempotency: 'inherent',
      params: WorkerAgentProviderFactsPublishParamsSchema,
      result: WorkerAgentProviderFactsPublishResultSchema,
      error: WorkerAgentProviderFactsPublishErrorSchema,
    }),
  });
