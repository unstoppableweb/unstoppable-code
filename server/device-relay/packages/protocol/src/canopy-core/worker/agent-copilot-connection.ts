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

export const WORKER_AGENT_COPILOT_CONNECTION_GRANT =
  'worker.agent.copilotConnection' as const;

export const WORKER_AGENT_COPILOT_CONNECTION_CODES = {
  busy: 'worker.agent.copilotConnectionBusy',
} as const;

export const WORKER_AGENT_COPILOT_CONNECTION_ACTIONS = [
  'status',
  'models',
  'account',
  'connect',
  'changeAccount',
  'disconnect',
] as const;
export type WorkerAgentCopilotConnectionAction =
  (typeof WORKER_AGENT_COPILOT_CONNECTION_ACTIONS)[number];

export function isWorkerAgentCopilotConnectionMutation(
  action: WorkerAgentCopilotConnectionAction,
): boolean {
  return (
    action === 'connect' ||
    action === 'changeAccount' ||
    action === 'disconnect'
  );
}

export const WORKER_AGENT_COPILOT_CONNECTION_SETUP_MS = 30 * 60_000;
export const WORKER_AGENT_COPILOT_CONNECTION_READ_MS = 60_000;
export const WORKER_AGENT_COPILOT_CONNECTION_TICKETS_MAX = 64;

const owner = z.string().min(1).max(128);
const ticket = z.uuid();
const tickets = z
  .array(ticket)
  .max(WORKER_AGENT_COPILOT_CONNECTION_TICKETS_MAX);

export const WorkerAgentCopilotConnectionAdmitParamsSchema = z.strictObject({
  owner,
  action: z.enum(WORKER_AGENT_COPILOT_CONNECTION_ACTIONS),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type WorkerAgentCopilotConnectionAdmitParams = z.input<
  typeof WorkerAgentCopilotConnectionAdmitParamsSchema
>;

export const WorkerAgentCopilotConnectionAdmitResultSchema = z.strictObject({
  ticket,
  deadlineAtMs: z.int().nonnegative(),
  supersedes: tickets,
});
export type WorkerAgentCopilotConnectionAdmitResult = z.output<
  typeof WorkerAgentCopilotConnectionAdmitResultSchema
>;

export const WorkerAgentCopilotConnectionSettleParamsSchema = z.strictObject({
  ticket,
  outcome: z.enum(['succeeded', 'failed', 'cancelled']),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type WorkerAgentCopilotConnectionSettleParams = z.input<
  typeof WorkerAgentCopilotConnectionSettleParamsSchema
>;

export const WorkerAgentCopilotConnectionSettleResultSchema = z.strictObject({
  applied: z.boolean(),
});

export const WorkerAgentCopilotConnectionCancelParamsSchema = z.strictObject({
  owner,
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type WorkerAgentCopilotConnectionCancelParams = z.input<
  typeof WorkerAgentCopilotConnectionCancelParamsSchema
>;

export const WorkerAgentCopilotConnectionCancelResultSchema = z.strictObject({
  cancelled: tickets,
});
export type WorkerAgentCopilotConnectionCancelResult = z.output<
  typeof WorkerAgentCopilotConnectionCancelResultSchema
>;

const error = CanopyErrorPayloadSchema.extend({
  code: z.literal(WORKER_AGENT_COPILOT_CONNECTION_CODES.busy).optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

const definition = {
  plane: 'worker',
  domain: 'agent',
  placement: 'worker-only',
  version: 1,
  requiredGrants: [WORKER_AGENT_COPILOT_CONNECTION_GRANT],
  error,
} as const;

export const WORKER_AGENT_COPILOT_CONNECTION_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.agent.copilotConnection.admit': defineCanopyInstruction({
      ...definition,
      idempotency: 'none',
      params: WorkerAgentCopilotConnectionAdmitParamsSchema,
      result: WorkerAgentCopilotConnectionAdmitResultSchema,
    }),
    'worker.agent.copilotConnection.settle': defineCanopyInstruction({
      ...definition,
      idempotency: 'inherent',
      params: WorkerAgentCopilotConnectionSettleParamsSchema,
      result: WorkerAgentCopilotConnectionSettleResultSchema,
    }),
    'worker.agent.copilotConnection.cancel': defineCanopyInstruction({
      ...definition,
      idempotency: 'inherent',
      params: WorkerAgentCopilotConnectionCancelParamsSchema,
      result: WorkerAgentCopilotConnectionCancelResultSchema,
    }),
  });

export const WORKER_AGENT_COPILOT_CONNECTION_OPERATIONS = [
  'worker.agent.copilotConnection.admit',
  'worker.agent.copilotConnection.cancel',
  'worker.agent.copilotConnection.settle',
] as const;
