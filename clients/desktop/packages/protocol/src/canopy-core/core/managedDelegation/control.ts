import { z } from 'zod';
import {
  AgentDelegationErrorCodeSchema,
  AgentDelegationPhaseSchema,
  AgentDelegationStatusSchema,
  AgentDelegationUsageSchema,
  DelegationIdentifierSchema,
  DelegationStoppedBySchema,
} from '../../../delegation/wire';
import {
  DELEGATION_STORAGE_RECORD_LIMIT,
  MAX_MANAGED_DELEGATION_CONCURRENCY,
  MAX_MANAGED_DELEGATION_DEPTH,
} from '../../../delegation/discovery';
import { DELEGATION_STOP_REASONS } from '../../../delegation/limits';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import {
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyKeyedRetryDirectiveSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import {
  MANAGED_DELEGATION_GRANTS,
  ManagedDelegationErrorCodeSchema,
} from './operations';

/*
 * Additional managed delegation control & proven-owner settlement operations
 * under `core.managedDelegation.*` (CAN-9909).
 *
 * `core.managedDelegation.message`, `core.managedDelegation.stop`, and
 * `core.managedDelegation.stopAll` are reused directly from `./operations`
 * with no duplicate definitions.
 *
 * Security-sensitive domain:
 * - `core.managedDelegation.control` is granted on core-daemon ONLY to the
 *   launching desktop's proven peer (`peer && window === null`), never to
 *   ordinary socket peers, windows, CLI, or token clients, and every control
 *   instruction is lease-bound.
 * - `core.managedDelegation.host` is granted ONLY to the proven `owning-core`
 *   daemon owner connection (`core.managedDelegation.hostRequests` /
 *   `core.managedDelegation.hostRequest.respond`), restricted in
 *   `runtime-profiles.yaml` to the `owner` access mode.
 */

export const MANAGED_DELEGATION_CONTROL_HARNESSES = [
  'claude',
  'codex',
  'cursor',
  'copilot',
  'antigravity',
  'opencode',
] as const;

export const ManagedDelegationControlHarnessSchema = z.enum(
  MANAGED_DELEGATION_CONTROL_HARNESSES,
);

export const ManagedDelegationPolicyModeSchema = z.enum([
  'off',
  'explicit-only',
  'proactive',
]);

export const MANAGED_DELEGATION_LEGACY_SNAPSHOT_MAX_BYTES = 4_194_304;

const id = z.string().min(1).max(512);
const anchorId = z.string().min(1).max(256);
const keyedMeta = CanopyRequestMetadataSchema.extend({ idempotencyKey: id });

const scopeField = {
  scope: z.strictObject({ workspaceId: id, worktreeId: id }),
};

const chatFields = {
  projectId: id,
  worktreeId: id,
  chatId: id,
};

const hostScopeFields = {
  projectId: id,
  worktreeId: id,
};

const ControlInstructionErrorSchema = CanopyErrorPayloadSchema.extend({
  code: ManagedDelegationErrorCodeSchema.optional(),
  retry: CanopyKeyedRetryDirectiveSchema,
});

const HostInstructionErrorSchema = CanopyErrorPayloadSchema.extend({
  code: ManagedDelegationErrorCodeSchema.optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

const StreamErrorSchema = CanopyErrorPayloadSchema.extend({
  code: ManagedDelegationErrorCodeSchema.optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const ManagedDelegationMessageFailureCodeSchema = z.enum([
  'parent_unavailable',
  'busy',
  'not_found',
  'discarded',
  'invalid_request',
  'failed',
]);

// 1. core.managedDelegation.lifetime.extend
export const ManagedDelegationLifetimeExtendParamsSchema = z.strictObject({
  ...scopeField,
  _meta: keyedMeta,
});

export const ManagedDelegationLifetimeExtendResultSchema = z.discriminatedUnion(
  'ok',
  [
    z.object({
      ok: z.literal(true),
      baseline: z.number().int().nonnegative(),
      effectiveLimit: z.number().int().nonnegative(),
      retained: z.number().int().nonnegative(),
    }),
    z.object({
      ok: z.literal(false),
      reason: z.enum([
        'at_cap',
        'no_increase',
        'unavailable',
        'invalid_request',
      ]),
    }),
  ],
);

// 2. core.managedDelegation.policy.update
export const ManagedDelegationPolicyUpdateParamsSchema = z.strictObject({
  mode: ManagedDelegationPolicyModeSchema.optional(),
  maxDepth: z
    .number()
    .int()
    .min(1)
    .max(MAX_MANAGED_DELEGATION_DEPTH)
    .optional(),
  maxConcurrent: z
    .number()
    .int()
    .min(1)
    .max(MAX_MANAGED_DELEGATION_CONCURRENCY)
    .optional(),
  lifetimeLimit: z
    .number()
    .int()
    .min(1)
    .max(DELEGATION_STORAGE_RECORD_LIMIT)
    .optional(),
  _meta: keyedMeta,
});

export const ManagedDelegationPolicyUpdateResultSchema = z.object({
  ok: z.literal(true),
  mode: ManagedDelegationPolicyModeSchema.optional(),
  maxDepth: z
    .number()
    .int()
    .min(1)
    .max(MAX_MANAGED_DELEGATION_DEPTH)
    .optional(),
  maxConcurrent: z
    .number()
    .int()
    .min(1)
    .max(MAX_MANAGED_DELEGATION_CONCURRENCY)
    .optional(),
  lifetimeLimit: z
    .number()
    .int()
    .min(1)
    .max(DELEGATION_STORAGE_RECORD_LIMIT)
    .optional(),
});

// 3. core.managedDelegation.revoke
export const ManagedDelegationRevokeParamsSchema = z.strictObject({
  harnessId: ManagedDelegationControlHarnessSchema.optional(),
  _meta: keyedMeta,
});

export const ManagedDelegationRevokeResultSchema = z.object({
  ok: z.literal(true),
});

// 4. core.managedDelegation.scope.close
export const ManagedDelegationScopeCloseParamsSchema = z.strictObject({
  ...scopeField,
  chatId: id.optional(),
  _meta: keyedMeta,
});

export const ManagedDelegationScopeCloseResultSchema = z.object({
  ok: z.literal(true),
});

// 5 & 6. Reverse host-request owner channel (owning-core principal only)
export const ManagedDelegationHostRequestPayloadSchema = z.discriminatedUnion(
  'action',
  [
    z.strictObject({
      action: z.literal('delegation.message'),
      ...chatFields,
      delegationId: DelegationIdentifierSchema,
      operation: z.enum(['follow_up', 'steer', 'interrupt']),
      message: z.string().max(32_768).optional(),
      operationId: z.uuid(),
      expectedStore: z.enum(['legacy', 'stream']),
    }),
    z.strictObject({
      action: z.literal('delegation.stop'),
      ...chatFields,
      delegationId: DelegationIdentifierSchema,
      expectedRunGeneration: z
        .number()
        .int()
        .min(1)
        .max(Number.MAX_SAFE_INTEGER)
        .optional(),
    }),
    z.strictObject({
      action: z.literal('delegation.stopAll'),
      ...chatFields,
    }),
    z.strictObject({
      action: z.literal('delegation.nativeSubagent.interrupt'),
      ...chatFields,
      subagentKind: z.enum(['claude-native', 'codex-native']),
      subagentId: anchorId,
    }),
    z.strictObject({
      action: z.literal('delegation.policy.update'),
      mode: ManagedDelegationPolicyModeSchema.optional(),
      maxDepth: z
        .number()
        .int()
        .min(1)
        .max(MAX_MANAGED_DELEGATION_DEPTH)
        .optional(),
      maxConcurrent: z
        .number()
        .int()
        .min(1)
        .max(MAX_MANAGED_DELEGATION_CONCURRENCY)
        .optional(),
      lifetimeLimit: z
        .number()
        .int()
        .min(1)
        .max(DELEGATION_STORAGE_RECORD_LIMIT)
        .optional(),
    }),
    z.strictObject({
      action: z.literal('delegation.revoke'),
      harnessId: ManagedDelegationControlHarnessSchema.optional(),
    }),
    z.strictObject({
      action: z.literal('delegation.scope.close'),
      ...hostScopeFields,
      chatId: id.optional(),
    }),
    z.strictObject({
      action: z.literal('delegation.lifetime.sync'),
      ...hostScopeFields,
      baseline: z.number().int().nonnegative(),
      effectiveLimit: z.number().int().nonnegative(),
      retained: z.number().int().nonnegative(),
      uncertain: z.boolean().optional(),
    }),
  ],
);

export const ManagedDelegationHostRequestItemSchema = z.discriminatedUnion(
  'kind',
  [
    z.object({
      kind: z.literal('request'),
      requestId: id,
      payload: ManagedDelegationHostRequestPayloadSchema,
    }),
    z.object({
      kind: z.literal('withdrawal'),
      requestId: id,
    }),
  ],
);

/**
 * Strictly bounded delegation snapshot carried in `hostRequest.respond` params
 * for v2 stream receipts (matches `ManagedMessageReceiptSnapshotV2`: every
 * string/field bounded, no unbounded arrays or opaque blobs).
 */
export const ManagedDelegationBoundedSnapshotSchema = z.strictObject({
  delegationId: DelegationIdentifierSchema,
  runGeneration: z.number().int().positive().optional(),
  resultIndex: z.number().int().positive().optional(),
  status: AgentDelegationStatusSchema,
  phase: AgentDelegationPhaseSchema.optional(),
  control: z
    .strictObject({
      operationId: id,
      operation: z.enum(['follow_up', 'resume', 'steer', 'interrupt']),
      status: z.enum(['accepted', 'completed', 'failed']),
      error: z.string().max(1024).optional(),
    })
    .optional(),
  error: z
    .strictObject({
      code: AgentDelegationErrorCodeSchema,
      message: z.string().max(4096),
      retryable: z.boolean(),
    })
    .optional(),
  usage: AgentDelegationUsageSchema.optional(),
  stopReason: z.enum(DELEGATION_STOP_REASONS).optional(),
  stoppedBy: DelegationStoppedBySchema.optional(),
  cancelledByUser: z.boolean().optional(),
  requestedModelId: z.string().max(256).optional(),
  partialText: z.string().max(4096).optional(),
  finalText: z.string().max(4096).optional(),
  outputTruncated: z.boolean(),
});

export const ManagedDelegationBoundedMessageResultSchema = z.discriminatedUnion(
  'ok',
  [
    z.strictObject({
      ok: z.literal(true),
      snapshot: ManagedDelegationBoundedSnapshotSchema,
    }),
    z.strictObject({
      ok: z.literal(false),
      code: ManagedDelegationMessageFailureCodeSchema,
      error: z.string().max(4096),
    }),
  ],
);

export const ManagedDelegationHostResponsePayloadSchema = z.discriminatedUnion(
  'action',
  [
    z.strictObject({
      action: z.literal('delegation.message'),
      outcome: z.discriminatedUnion('kind', [
        z.strictObject({
          kind: z.literal('result'),
          result: ManagedDelegationBoundedMessageResultSchema,
        }),
        z.strictObject({
          kind: z.literal('legacy_result'),
          snapshotJson: z
            .string()
            .max(MANAGED_DELEGATION_LEGACY_SNAPSHOT_MAX_BYTES),
        }),
        z.strictObject({
          kind: z.literal('no_live_broker'),
        }),
      ]),
    }),
    z.strictObject({
      action: z.literal('delegation.stop'),
      result: z.discriminatedUnion('ok', [
        z.strictObject({ ok: z.literal(true) }),
        z.strictObject({
          ok: z.literal(false),
          error: z.string().max(4096),
          errorCode: AgentDelegationErrorCodeSchema.optional(),
          /** Whether the owner's failure allows a retry (default false). */
          retryable: z.boolean().optional(),
        }),
      ]),
    }),
    z.strictObject({
      action: z.literal('delegation.stopAll'),
      result: z.discriminatedUnion('ok', [
        z.strictObject({
          ok: z.literal(true),
          stopped: z.number().int().nonnegative(),
          delegationIds: z.array(id).max(10_000).readonly(),
        }),
        z.strictObject({
          ok: z.literal(false),
          error: z.string().max(4096),
          errorCode: AgentDelegationErrorCodeSchema.optional(),
          /** Whether the owner's failure allows a retry (default false). */
          retryable: z.boolean().optional(),
        }),
      ]),
    }),
    z.strictObject({
      action: z.literal('delegation.nativeSubagent.interrupt'),
      result: z.discriminatedUnion('ok', [
        z.strictObject({ ok: z.literal(true) }),
        z.strictObject({
          ok: z.literal(false),
          code: z.enum(['unsupported', 'not_running', 'not_found', 'failed']),
          error: z.string().max(4096),
        }),
      ]),
    }),
    z.strictObject({
      action: z.literal('delegation.policy.update'),
      ok: z.boolean(),
      error: z.string().max(4096).optional(),
      /**
       * The values the owner applied: the newest committed preference for
       * each requested field, which a delayed request may not match.
       */
      applied: ManagedDelegationPolicyUpdateResultSchema.omit({ ok: true })
        .strict()
        .optional(),
    }),
    z.strictObject({
      action: z.literal('delegation.revoke'),
      ok: z.boolean(),
      error: z.string().max(4096).optional(),
    }),
    z.strictObject({
      action: z.literal('delegation.scope.close'),
      ok: z.boolean(),
      error: z.string().max(4096).optional(),
    }),
    z.strictObject({
      action: z.literal('delegation.lifetime.sync'),
      ok: z.boolean(),
    }),
  ],
);

export const ManagedDelegationHostRequestsParamsSchema = z.strictObject({
  cursor: z.null().optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const ManagedDelegationHostRequestsOpenResultSchema = z.strictObject({
  subscriptionId: id,
  acceptedCursor: z.null(),
});

export const ManagedDelegationHostRequestsEndSchema =
  CanopyStreamEndSchema.extend({
    error: StreamErrorSchema.nullable(),
  });

export const ManagedDelegationHostRequestRespondParamsSchema = z.strictObject({
  requestId: id,
  response: ManagedDelegationHostResponsePayloadSchema,
  _meta: CanopyRequestMetadataSchema.optional(),
});

export const ManagedDelegationHostRequestRespondResultSchema = z.object({
  settled: z.boolean(),
});

export type ManagedDelegationLifetimeExtendParams = z.infer<
  typeof ManagedDelegationLifetimeExtendParamsSchema
>;
export type ManagedDelegationLifetimeExtendResult = z.infer<
  typeof ManagedDelegationLifetimeExtendResultSchema
>;
export type ManagedDelegationPolicyUpdateParams = z.infer<
  typeof ManagedDelegationPolicyUpdateParamsSchema
>;
export type ManagedDelegationPolicyUpdateResult = z.infer<
  typeof ManagedDelegationPolicyUpdateResultSchema
>;
export type ManagedDelegationRevokeParams = z.infer<
  typeof ManagedDelegationRevokeParamsSchema
>;
export type ManagedDelegationRevokeResult = z.infer<
  typeof ManagedDelegationRevokeResultSchema
>;
export type ManagedDelegationScopeCloseParams = z.infer<
  typeof ManagedDelegationScopeCloseParamsSchema
>;
export type ManagedDelegationScopeCloseResult = z.infer<
  typeof ManagedDelegationScopeCloseResultSchema
>;
export type ManagedDelegationHostRequestPayload = z.infer<
  typeof ManagedDelegationHostRequestPayloadSchema
>;
export type ManagedDelegationHostRequestItem = z.infer<
  typeof ManagedDelegationHostRequestItemSchema
>;
export type ManagedDelegationHostResponsePayload = z.infer<
  typeof ManagedDelegationHostResponsePayloadSchema
>;
export type ManagedDelegationHostRequestRespondParams = z.infer<
  typeof ManagedDelegationHostRequestRespondParamsSchema
>;
export type ManagedDelegationHostRequestRespondResult = z.infer<
  typeof ManagedDelegationHostRequestRespondResultSchema
>;

export const CORE_MANAGED_DELEGATION_CONTROL_EXTENSION_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.managedDelegation.lifetime.extend': defineCanopyInstruction({
      plane: 'core',
      domain: 'managedDelegation',
      version: 1,
      placement: 'core-only',
      params: ManagedDelegationLifetimeExtendParamsSchema,
      result: ManagedDelegationLifetimeExtendResultSchema,
      error: ControlInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [MANAGED_DELEGATION_GRANTS.control],
    }),
    'core.managedDelegation.policy.update': defineCanopyInstruction({
      plane: 'core',
      domain: 'managedDelegation',
      version: 1,
      placement: 'core-only',
      params: ManagedDelegationPolicyUpdateParamsSchema,
      result: ManagedDelegationPolicyUpdateResultSchema,
      error: ControlInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [MANAGED_DELEGATION_GRANTS.control],
    }),
    'core.managedDelegation.revoke': defineCanopyInstruction({
      plane: 'core',
      domain: 'managedDelegation',
      version: 1,
      placement: 'core-only',
      params: ManagedDelegationRevokeParamsSchema,
      result: ManagedDelegationRevokeResultSchema,
      error: ControlInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [MANAGED_DELEGATION_GRANTS.control],
    }),
    'core.managedDelegation.scope.close': defineCanopyInstruction({
      plane: 'core',
      domain: 'managedDelegation',
      version: 1,
      placement: 'core-only',
      params: ManagedDelegationScopeCloseParamsSchema,
      result: ManagedDelegationScopeCloseResultSchema,
      error: ControlInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [MANAGED_DELEGATION_GRANTS.control],
    }),
  });

export const CORE_MANAGED_DELEGATION_HOST_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.managedDelegation.hostRequest.respond': defineCanopyInstruction({
      plane: 'core',
      domain: 'managedDelegation',
      version: 1,
      placement: 'core-only',
      params: ManagedDelegationHostRequestRespondParamsSchema,
      result: ManagedDelegationHostRequestRespondResultSchema,
      error: HostInstructionErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [MANAGED_DELEGATION_GRANTS.host],
    }),
  });

export const CORE_MANAGED_DELEGATION_HOST_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.managedDelegation.hostRequests': defineCanopyStream({
      plane: 'core',
      domain: 'managedDelegation',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      params: ManagedDelegationHostRequestsParamsSchema,
      openResult: ManagedDelegationHostRequestsOpenResultSchema,
      item: ManagedDelegationHostRequestItemSchema,
      end: ManagedDelegationHostRequestsEndSchema,
      error: StreamErrorSchema,
      requiredGrants: [MANAGED_DELEGATION_GRANTS.host],
    }),
  });
