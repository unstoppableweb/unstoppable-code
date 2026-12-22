import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../errors';
import { CanopyRequestMetadataSchema } from '../common';

const provider = z.enum([
  'claude',
  'codex',
  'ollama',
  'cursor',
  'opencode',
  'copilot',
  'antigravity',
]);
const time = z.number().finite();
const account = z.string().min(1).max(1024);
const observation = z.strictObject({ startedAt: time });
const latch = z.strictObject({ reachedAt: time, resetsAt: time.optional() });
const saved = latch.extend({ nextCheckAt: time, account: account.optional() });
const probe = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('available'), observed: observation }),
  z.strictObject({
    kind: z.literal('limited'),
    observed: observation,
    resetsAt: time.optional(),
  }),
  z.strictObject({ kind: z.literal('unknown') }),
  z.strictObject({
    kind: z.literal('unverifiable'),
    observed: observation.optional(),
  }),
]);
const action = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('mark'),
    startedAt: time,
    resetsAt: time.optional(),
  }),
  z.strictObject({ kind: z.literal('clear') }),
  z.strictObject({ kind: z.literal('seed'), recoveredAt: time }),
  z.strictObject({ kind: z.literal('canRelease'), startedAt: time }),
  z.strictObject({ kind: z.literal('reconcile'), startedAt: time }),
  z.strictObject({
    kind: z.literal('restore'),
    saved: saved.optional(),
    known: z
      .strictObject({
        accountKey: account.optional(),
        changedAt: time.optional(),
        subscriptionRestoredAt: time.optional(),
      })
      .optional(),
  }),
  z.strictObject({
    kind: z.literal('check'),
    scheduled: z.boolean(),
    automatic: z.boolean(),
    maxAgeMs: time.optional(),
  }),
  z.strictObject({ kind: z.literal('settle'), token: z.uuid(), result: probe }),
]);

export const WorkerAgentUsageLockParamsSchema = z.strictObject({
  provider,
  account: account.optional(),
  action,
  _meta: CanopyRequestMetadataSchema.optional(),
});
export const WorkerAgentUsageLockResultSchema = z.strictObject({
  accepted: z.boolean(),
  latch: latch.optional(),
  held: saved.optional(),
  checking: z.boolean(),
  check: z.strictObject({ token: z.uuid(), startedAt: time }).optional(),
  retryAfterCheck: z.boolean().optional(),
  released: z
    .strictObject({ verified: z.boolean(), releasedAt: time })
    .optional(),
  lastCheckedAt: time.optional(),
  freshUntil: time.optional(),
  publishedAt: time.optional(),
});
export type UsageLockRequest = z.input<typeof WorkerAgentUsageLockParamsSchema>;
export type UsageLockReply = z.output<typeof WorkerAgentUsageLockResultSchema>;
export const WORKER_AGENT_USAGE_LOCK_GRANT =
  'worker.agent.usageLock.manage' as const;
export const WORKER_AGENT_USAGE_LOCK_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.agent.usageLock.apply': defineCanopyInstruction({
      plane: 'worker',
      domain: 'agent',
      placement: 'worker-only',
      version: 1,
      requiredGrants: [WORKER_AGENT_USAGE_LOCK_GRANT],
      idempotency: 'none',
      params: WorkerAgentUsageLockParamsSchema,
      result: WorkerAgentUsageLockResultSchema,
      error: CanopyErrorPayloadSchema.extend({
        code: z.never().optional(),
        retry: CanopyQueryRetryDirectiveSchema,
      }),
    }),
  });
