import { z } from 'zod';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../common';
import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../errors';

// Only the launching desktop peer holds this grant. The daemon chooses the
// root and artifact. The peer generates a fresh opaque id for each waiter.
export const ANTIGRAVITY_RUNTIME_GRANT =
  'worker.agent.antigravityRuntime' as const;
const phase = z.enum(['downloading', 'verifying']);
const operationId = z.string().uuid();
const status = z.strictObject({
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  supported: z.boolean(),
  managed: z.boolean(),
  phase: z.enum(['idle', 'downloading', 'verifying', 'installed', 'failed']),
  problem: z
    .enum(['integrity', 'install', 'unsupported', 'disabled'])
    .optional(),
  detached: z.literal(true).optional(),
});
export type WorkerAntigravityRuntimeStatus = z.output<typeof status>;
const readError = CanopyErrorPayloadSchema.extend({
  code: z.literal('worker.agent.antigravityRuntimeUnavailable').optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});
const writeError = CanopyErrorPayloadSchema.extend({
  code: z.literal('worker.agent.antigravityRuntimeUnavailable').optional(),
  retry: z.strictObject({ kind: z.literal('never') }),
});
const action = z.strictObject({
  operationId,
  _meta: CanopyRequestMetadataSchema.optional(),
});

export const ANTIGRAVITY_RUNTIME_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'worker',
  {
    'worker.agent.provider.antigravityRuntime.status': defineCanopyQuery({
      plane: 'worker',
      domain: 'agent',
      placement: 'worker-only',
      version: 1,
      requiredGrants: ['worker.agent.antigravityRuntime'],
      idempotency: 'inherent',
      params: z.strictObject({
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: status,
      error: readError,
    }),
  },
);
export const ANTIGRAVITY_RUNTIME_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.agent.provider.antigravityRuntime.install': defineCanopyInstruction(
      {
        plane: 'worker',
        domain: 'agent',
        placement: 'worker-only',
        version: 1,
        requiredGrants: ['worker.agent.antigravityRuntime'],
        idempotency: 'none',
        params: action,
        result: status,
        error: writeError,
      },
    ),
    'worker.agent.provider.antigravityRuntime.cancel': defineCanopyInstruction({
      plane: 'worker',
      domain: 'agent',
      placement: 'worker-only',
      version: 1,
      requiredGrants: ['worker.agent.antigravityRuntime'],
      idempotency: 'none',
      params: action,
      result: z.strictObject({ cancelled: z.boolean() }),
      error: writeError,
    }),
  });
export const ANTIGRAVITY_RUNTIME_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('worker', {
    'worker.agent.provider.antigravityRuntime.progress': defineCanopyStream({
      plane: 'worker',
      domain: 'agent',
      placement: 'worker-only',
      version: 1,
      requiredGrants: ['worker.agent.antigravityRuntime'],
      idempotency: 'inherent',
      params: z.strictObject({
        operationId,
        cursor: CanopyStreamCursorSchema.nullable().optional(),
      }),
      openResult: z.strictObject({
        subscriptionId: z.string().min(1).max(512),
        acceptedCursor: CanopyStreamCursorSchema.nullable(),
      }),
      item: z.strictObject({ operationId, phase }),
      end: CanopyStreamEndSchema.extend({ error: readError.nullable() }),
      error: readError,
    }),
  });
