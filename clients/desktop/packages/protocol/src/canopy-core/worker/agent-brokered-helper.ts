import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyKeyedRetryDirectiveSchema,
} from '../errors';
import { WORKER_AGENT_GRANTS } from './agent-helpers';
import {
  WorkerAgentHelperRequestParamsSchema,
  WorkerAgentHelperRequestResultSchema,
} from './agent-host-requests';

// The owner's v8 wire contract. The private v7 child dispatch and operation
// ledger keep their id-only input and digest-only result.
const input = WorkerAgentHelperRequestParamsSchema.shape;
const output = WorkerAgentHelperRequestResultSchema.shape;
const kind = z.enum([
  'bot_avatar_generation',
  'bot_share_fix',
  'slack_relevance',
  'slack_agent_routing',
]);

export const BrokeredHelperParamsSchema = z.strictObject({
  helperRunId: z.uuid(),
  kind,
  funding: z.enum(['model-gateway', 'account-proxy', 'ai-credits']),
  label: input.label,
  model: input.model,
  thinkingLevel: input.thinkingLevel,
  workspaceId: input.workspaceId,
  workOwner: input.workOwner,
  systemPrompt: input.systemPrompt,
  userMessage: input.userMessage,
  schema: input.schema,
  maxTurns: input.maxTurns,
  timeoutMs: input.timeoutMs,
  localMemoryEnabled: input.localMemoryEnabled,
  routing: input.routing.omit({ proxyTicket: true }).extend({
    onDeviceOnly: z.literal(false),
  }),
});
export type BrokeredHelperParams = z.output<typeof BrokeredHelperParamsSchema>;

export const BrokeredHelperResultSchema = z.strictObject({
  helperRunId: z.uuid(),
  kind,
  candidates: output.candidates,
  usage: output.usage,
});
export type BrokeredHelperResult = z.output<typeof BrokeredHelperResultSchema>;

export const BROKERED_HELPER_INSTRUCTIONS = defineCanopyInstructionRegistry(
  'worker',
  {
    'worker.agent.helper.run': defineCanopyInstruction({
      plane: 'worker',
      domain: 'agent',
      version: 8,
      placement: 'target-selectable',
      idempotency: 'keyed',
      requiredGrants: [WORKER_AGENT_GRANTS.host],
      params: BrokeredHelperParamsSchema,
      result: BrokeredHelperResultSchema,
      error: CanopyErrorPayloadSchema.extend({
        code: z
          .enum([
            'worker.agent.helperUnavailable',
            'worker.agent.helperPolicyBlocked',
            'worker.agent.helperFailed',
            'worker.agent.idempotencyKeyReused',
          ])
          .optional(),
        retry: CanopyKeyedRetryDirectiveSchema,
      }),
    }),
  },
);
