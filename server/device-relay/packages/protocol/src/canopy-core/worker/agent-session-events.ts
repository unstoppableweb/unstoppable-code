import { z } from 'zod';
import { TELEMETRY_ATTENTION_REASONS } from '../../telemetry';
import { defineCanopyStream, defineCanopyStreamRegistry } from '../definitions';
import { WorkerAgentTurnScopeSchema } from './agent-turns';
import {
  WorkerAgentHostRequestsParamsSchema,
  WorkerAgentHostRequestsOpenResultSchema,
  WorkerAgentHostRequestsEndSchema,
  WorkerAgentHostRequestErrorSchema,
} from './agent-host-requests';

export const SESSION_EVENTS_OWNER = 'worker.agent.sessionEvents.owner';
const scope = WorkerAgentTurnScopeSchema.extend({
  turnRunId: z.string().min(1).max(512),
});
export type SessionEventScope = z.output<typeof scope>;
const integer = z.int().nonnegative();
export const SESSION_DIAGNOSTIC_CODES = [
  'claude_binding_limit',
  'chat_event_dropped',
  'claude_event_receipt_backlog',
  'claude_fork_resume_point_rejected',
  'claude_ai_credits_402',
  'claude_process_started',
  'claude_process_exited',
  'claude_process_untracked',
  'session_registered',
  'session_unregistered',
  'session_replaced',
  'session_recreate_deferred',
  'message_queued',
  'turn_active',
  'turn_idle',
  'phase_slow',
  'ingestion_lag',
  'model_policy_refused',
  'provider_contract_unknown_event',
  'provider_contract_gate_missing',
  'provider_harness_version',
] as const;
export const TRANSIENT_ERROR_CLASSES = [
  'provider_temporarily_unavailable',
  'provider_authentication_required',
  'provider_usage_limit',
  'unknown',
  'activity',
  'completed',
  'cancelled',
  'interrupted',
] as const;

// Reserve the largest possible sequence number, including JSON punctuation.
// This also bounds every downstream count-limited queue, regardless of escaping.
export const WorkerAgentSessionEventSchema = z
  .discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('usageLimited'),
      scope,
      provider: z.literal('claude'),
      limit: z.enum(['session', 'weekly', 'opus_weekly', 'unknown']),
      resetAtMs: integer.nullable(),
    }),
    z.strictObject({
      kind: z.literal('attention'),
      scope,
      reason: z.enum(TELEMETRY_ATTENTION_REASONS),
    }),
    z.strictObject({
      kind: z.literal('diagnostic'),
      scope: scope.nullable(),
      code: z.enum(SESSION_DIAGNOSTIC_CODES),
      severity: z.enum(['warning', 'error']),
      count: z.int().positive().max(2147483647),
    }),
    z.strictObject({
      kind: z.literal('sessionEnded'),
      scope,
      reason: z.enum(['completed', 'failed', 'cancelled', 'interrupted']),
      flushTelemetry: z.boolean(),
    }),
    z.strictObject({
      kind: z.literal('transientRetry'),
      turnId: z.string().min(1).max(512),
      scope,
      verdict: z.enum(['retryable', 'blocked', 'error', 'terminal_error']),
      attempt: integer,
      retryAfterMs: integer.nullable(),
      errorClass: z.enum(TRANSIENT_ERROR_CLASSES),
    }),
  ])
  .refine(
    (event) =>
      new TextEncoder().encode(
        JSON.stringify({ seq: Number.MAX_SAFE_INTEGER, event }),
      ).length <= 512,
  );
export type WorkerAgentSessionEvent = z.output<
  typeof WorkerAgentSessionEventSchema
>;
const item = z.strictObject({
  seq: integer,
  event: WorkerAgentSessionEventSchema,
});
export type WorkerAgentSessionEventsItem = z.output<typeof item>;

export const WORKER_AGENT_SESSION_EVENT_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('worker', {
    'worker.agent.session.events': defineCanopyStream({
      plane: 'worker',
      domain: 'agent',
      version: 1,
      placement: 'target-selectable',
      idempotency: 'inherent',
      requiredGrants: [SESSION_EVENTS_OWNER],
      // Session events v1 shares these fields, but only hostRequests
      // negotiates new owner capabilities such as claudeTerminalHooks.
      params: WorkerAgentHostRequestsParamsSchema.omit({
        claudeWorkerToolApprovals: true,
        claudeTerminalHooks: true,
      }).extend({
        ack: integer.optional(),
      }),
      openResult: WorkerAgentHostRequestsOpenResultSchema,
      item,
      end: WorkerAgentHostRequestsEndSchema,
      error: WorkerAgentHostRequestErrorSchema,
    }),
  });
