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

/*
 * `worker.agent.copilotConnection.*` (CAN-9909, boss ruling Option A, Dec 21):
 * the Copilot connection's admission on core-daemon, behind the seven
 * `copilot-connection:*` desktop channels.
 *
 * The daemon owns every attempt's admission, serialization, expiry and
 * cancellation: one setup at a time, a setup supersedes the reads it
 * overtakes, a window's cancel retires that window's attempts, and an
 * attempt past its deadline is retired. Electron main stays the only
 * credential holder (the GitHub App grant, the device flow and the managed
 * runtime): it runs an attempt only under a ticket the daemon issued for that
 * action, the same ticket seam as `worker.agent.providerUsage.refresh`
 * (#15224), and settles it when its own step ends. Only an opaque window key,
 * the action, a ticket and an outcome cross: never a token, account, device
 * code, URL or model list.
 */

/** Held only by the launching desktop's proven peer. */
export const WORKER_AGENT_COPILOT_CONNECTION_GRANT =
  'worker.agent.copilotConnection' as const;

export const WORKER_AGENT_COPILOT_CONNECTION_CODES = {
  /** A setup (connect, change account or disconnect) is already running. */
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

/** The actions that change the connection; one runs at a time. */
export function isWorkerAgentCopilotConnectionMutation(
  action: WorkerAgentCopilotConnectionAction,
): boolean {
  return (
    action === 'connect' ||
    action === 'changeAccount' ||
    action === 'disconnect'
  );
}

/** A setup's window: the device flow and runtime install included. */
export const WORKER_AGENT_COPILOT_CONNECTION_SETUP_MS = 30 * 60_000;
/** A read's window (models, account, status). */
export const WORKER_AGENT_COPILOT_CONNECTION_READ_MS = 60_000;
/** Attempts one admission may supersede or one cancel may retire. */
export const WORKER_AGENT_COPILOT_CONNECTION_TICKETS_MAX = 64;

const owner = z.string().min(1).max(128);
const ticket = z.uuid();
const tickets = z
  .array(ticket)
  .max(WORKER_AGENT_COPILOT_CONNECTION_TICKETS_MAX);

export const WorkerAgentCopilotConnectionAdmitParamsSchema = z.strictObject({
  /** Main's opaque key for the window that asked; never a credential. */
  owner,
  action: z.enum(WORKER_AGENT_COPILOT_CONNECTION_ACTIONS),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type WorkerAgentCopilotConnectionAdmitParams = z.input<
  typeof WorkerAgentCopilotConnectionAdmitParamsSchema
>;

export const WorkerAgentCopilotConnectionAdmitResultSchema = z.strictObject({
  ticket,
  /** When the daemon retires the ticket, as epoch milliseconds. */
  deadlineAtMs: z.int().nonnegative(),
  /** Attempts this setup retired; main stops each before it starts. */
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
  /** False when the ticket was already retired (superseded, cancelled, expired). */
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
  /** The window's attempts the daemon retired; main stops each. */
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
      // Settling a retired ticket again answers `applied: false`.
      idempotency: 'inherent',
      params: WorkerAgentCopilotConnectionSettleParamsSchema,
      result: WorkerAgentCopilotConnectionSettleResultSchema,
    }),
    'worker.agent.copilotConnection.cancel': defineCanopyInstruction({
      ...definition,
      // A second cancel finds nothing left to retire.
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
