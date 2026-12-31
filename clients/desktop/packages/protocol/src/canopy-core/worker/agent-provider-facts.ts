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

/*
 * `worker.agent.provider.facts.publish` (CAN-9909): the host facts behind
 * `worker.agent.provider.list` that only Electron main can read today (the
 * model registry, provider sign-in probes, Ollama state, usage and the
 * organization's model policy). Main publishes them for one scope and probe
 * mode; core-daemon's provider registry composes the list from them with its
 * own platform support, provider names and order. Codes and facts only:
 * credentials, account identity, gateway URLs, paths and raw provider text
 * stay on the host.
 */

/** Held only by the launching desktop's proven peer to publish provider facts. */
export const WORKER_AGENT_PROVIDER_FACTS_PUBLISH_GRANT =
  'worker.agent.providerFacts.publish' as const;

export const WORKER_AGENT_PROVIDER_FACTS_CODES = {
  /** A publish older than, or differing at, the held revision for its key. */
  revisionConflict: 'worker.agent.providerFactsRevisionConflict',
} as const;

const id = z.string().min(1).max(512);
/** One desktop app run; a new run never reads a previous run's facts. */
const publisherId = z.string().uuid();
const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

/**
 * The workspace selection the facts were read for. Authority and target are
 * not part of it: the daemon answers only for its own selection.
 */
export const WorkerAgentProviderFactsScopeSchema = z.strictObject({
  workspaceId: id.optional(),
  worktreeId: id.optional(),
  chatId: id.optional(),
});
export type WorkerAgentProviderFactsScope = z.output<
  typeof WorkerAgentProviderFactsScopeSchema
>;

/** One provider's host facts; the daemon supplies its name and order. */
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
  /** Whether the host refreshed provider status through its cached probes. */
  probe: z.boolean(),
  /** When the host read the providers' status. */
  checkedAt: z.iso.datetime({ offset: true }),
  /** Providers the host's rollout allows, in any order and without repeats. */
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
      // Republishing a held revision with the same facts is accepted again.
      idempotency: 'inherent',
      params: WorkerAgentProviderFactsPublishParamsSchema,
      result: WorkerAgentProviderFactsPublishResultSchema,
      error: WorkerAgentProviderFactsPublishErrorSchema,
    }),
  });
