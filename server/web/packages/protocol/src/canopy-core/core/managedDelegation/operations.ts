import { z } from 'zod';
import type { AgentDelegationError } from '../../../delegation';
import {
  AGENT_DELEGATION_ERROR_CODES,
  AgentDelegationPhaseSchema,
  AgentDelegationSnapshotSchema,
  AgentDelegationSpawnRequestShape,
  DelegationIdentifierSchema,
  DelegationIfBusySchema,
  DelegationMessageTextSchema,
  DelegationModelDiscoverySchema,
  GetDelegateOutputValueSchema,
} from '../../../delegation/wire';
import { DELEGATION_CAPABILITY_KINDS } from '../../../delegation/capabilities';
import { CanopyRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyJsonValueSchema,
  CanopyKeyedRetryDirectiveSchema,
  CanopyQueryRetryDirectiveSchema,
  type CanopyErrorPayload,
} from '../../errors';

export const MANAGED_DELEGATION_GRANTS = {
  read: 'core.managedDelegation.read',
  control: 'core.managedDelegation.control',
  host: 'core.managedDelegation.host',
} as const;

export const MANAGED_DELEGATION_LIST_PAGE_MAX = 100;

const id = z.string().min(1).max(512);
const cursor = z.string().min(1).max(2048);
const keyedMeta = CanopyRequestMetadataSchema.extend({ idempotencyKey: id });

const chat = {
  scope: z.strictObject({ workspaceId: id, worktreeId: id }),
  chatId: id,
};

function camel(code: string): string {
  return code.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

export const MANAGED_DELEGATION_ERROR_CODES = [
  ...AGENT_DELEGATION_ERROR_CODES.map(
    (code) => `core.managedDelegation.${camel(code)}` as const,
  ),
  'core.managedDelegation.notFound',
  'core.managedDelegation.busy',
  'core.managedDelegation.discarded',
  'core.managedDelegation.ownerUnavailable',
  'core.managedDelegation.scopeClosing',
] as const;

export const ManagedDelegationErrorCodeSchema = z.enum(
  MANAGED_DELEGATION_ERROR_CODES,
);

export const ManagedDelegationQueryErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: ManagedDelegationErrorCodeSchema.optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

const InstructionErrorSchema = CanopyErrorPayloadSchema.extend({
  code: ManagedDelegationErrorCodeSchema.optional(),
  retry: CanopyKeyedRetryDirectiveSchema,
});

const ERROR_KINDS = {
  invalid_request: 'invalid_argument',
  capability_unavailable: 'capability_unavailable',
  route_unavailable: 'failed_precondition',
  auth_required: 'failed_precondition',
  interaction_required: 'failed_precondition',
  policy_blocked: 'permission_denied',
  capacity_exceeded: 'resource_exhausted',
  lifetime_limit_reached: 'resource_exhausted',
  parent_unavailable: 'not_found',
  launch_uncertain: 'unavailable',
  runtime_error: 'internal',
  apply_failed: 'failed_precondition',
  terminated_by_parent: 'failed_precondition',
} as const satisfies Record<
  (typeof AGENT_DELEGATION_ERROR_CODES)[number],
  CanopyErrorPayload['kind']
>;

export function managedDelegationErrorPayload(
  error: AgentDelegationError,
  kind: 'query' | 'instruction',
): CanopyErrorPayload {
  return {
    kind: ERROR_KINDS[error.code],
    message: error.message,
    code: `core.managedDelegation.${camel(error.code)}`,
    ...(error.apply
      ? {
          details: CanopyJsonValueSchema.parse(
            JSON.parse(JSON.stringify(error.apply)),
          ),
        }
      : {}),
    retry: error.retryable
      ? { kind: kind === 'query' ? 'same_request' : 'same_idempotency_key' }
      : { kind: 'never' },
  };
}

export const ManagedDelegationSpawnParamsSchema = z.strictObject({
  ...chat,
  ...AgentDelegationSpawnRequestShape,
  _meta: keyedMeta,
});

export const ManagedDelegationGetParamsSchema = z.strictObject({
  ...chat,
  delegationId: DelegationIdentifierSchema,
});

export const ManagedDelegationListParamsSchema = z.strictObject({
  ...chat,
  underDelegationId: DelegationIdentifierSchema.optional(),
  cursor: cursor.optional(),
});

export const ManagedDelegationListResultSchema = z.object({
  items: z
    .array(AgentDelegationSnapshotSchema)
    .max(MANAGED_DELEGATION_LIST_PAGE_MAX)
    .readonly(),
  nextCursor: cursor.nullable(),
});

export const ManagedDelegationModelsListParamsSchema = z.strictObject({
  ...chat,
  includeCapabilities: z.boolean().optional(),
});

export const ManagedDelegationModelsListResultSchema =
  DelegationModelDiscoverySchema.extend({
    capabilities: z
      .array(
        z.object({
          id: z.string(),
          kind: z.enum(DELEGATION_CAPABILITY_KINDS),
          name: z.string(),
          description: z.string().optional(),
          inherited: z.boolean(),
          assignable: z.boolean(),
          disabledReason: z.string().optional(),
        }),
      )
      .readonly()
      .optional(),
  });

export const ManagedDelegationOutputReadParamsSchema = z
  .strictObject({
    ...chat,
    delegationId: DelegationIdentifierSchema,
    resultIndex: z.number().int().positive().optional(),
    offset: z.number().int().nonnegative().optional(),
    limit: z.number().int().min(4).max(65_536).optional(),
  })
  .refine(
    (params) => !params.offset || params.resultIndex !== undefined,
    'A nonzero offset reads a pinned result: pass resultIndex.',
  );

export const ManagedDelegationMessageParamsSchema = z
  .strictObject({
    ...chat,
    delegationId: DelegationIdentifierSchema,
    operation: z.enum(['follow_up', 'steer', 'interrupt']),
    message: DelegationMessageTextSchema.optional(),
    ifBusy: DelegationIfBusySchema.optional(),
    operationId: z.uuid(),
    _meta: keyedMeta,
  })
  .refine(
    (params) =>
      params.operation === 'interrupt'
        ? params.message === undefined && params.ifBusy === undefined
        : params.message !== undefined,
    'A follow-up or steer needs a message; an interrupt takes no message or ifBusy.',
  );

export const ManagedDelegationMessageResultSchema = z.object({
  runGeneration: z.number().int().positive(),
  phase: AgentDelegationPhaseSchema.optional(),
  snapshot: AgentDelegationSnapshotSchema.optional(),
});

export const ManagedDelegationStopParamsSchema = z.strictObject({
  ...chat,
  delegationId: DelegationIdentifierSchema,
  expectedRunGeneration: z
    .number()
    .int()
    .min(1)
    .max(Number.MAX_SAFE_INTEGER)
    .optional(),
  _meta: keyedMeta,
});

export const ManagedDelegationStopResultSchema = z.object({
  accepted: z.boolean(),
});

export const ManagedDelegationStopAllParamsSchema = z.strictObject({
  ...chat,
  _meta: keyedMeta,
});

export const ManagedDelegationStopAllResultSchema = z.object({
  stopped: z.number().int().nonnegative(),
});

export const ManagedDelegationSteeringRequestParamsSchema = z.strictObject({
  message: DelegationMessageTextSchema,
  _meta: keyedMeta,
});

export const ManagedDelegationSteeringRequestResultSchema = z.object({
  requestId: z.string().min(1),
});

export const ManagedDelegationLifetimeGetParamsSchema = z.strictObject({
  ...chat,
});

export const ManagedDelegationLifetimeGetResultSchema = z.object({
  used: z.number().int().nonnegative(),
  limit: z.number().int().nonnegative(),
});

export const ManagedDelegationWorkspaceManageParamsSchema = z.strictObject({
  ...chat,
  delegationId: DelegationIdentifierSchema,
  operation: z.enum(['apply', 'discard']),
  _meta: keyedMeta,
});

export const CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.managedDelegation.get': defineCanopyQuery({
      plane: 'core',
      domain: 'managedDelegation',
      version: 1,
      placement: 'core-only',
      params: ManagedDelegationGetParamsSchema,
      result: AgentDelegationSnapshotSchema,
      error: ManagedDelegationQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [MANAGED_DELEGATION_GRANTS.read],
    }),
    'core.managedDelegation.list': defineCanopyQuery({
      plane: 'core',
      domain: 'managedDelegation',
      version: 1,
      placement: 'core-only',
      params: ManagedDelegationListParamsSchema,
      result: ManagedDelegationListResultSchema,
      error: ManagedDelegationQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [MANAGED_DELEGATION_GRANTS.read],
    }),
    'core.managedDelegation.models.list': defineCanopyQuery({
      plane: 'core',
      domain: 'managedDelegation',
      version: 1,
      placement: 'core-only',
      params: ManagedDelegationModelsListParamsSchema,
      result: ManagedDelegationModelsListResultSchema,
      error: ManagedDelegationQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [MANAGED_DELEGATION_GRANTS.read],
    }),
    'core.managedDelegation.output.read': defineCanopyQuery({
      plane: 'core',
      domain: 'managedDelegation',
      version: 1,
      placement: 'core-only',
      params: ManagedDelegationOutputReadParamsSchema,
      result: GetDelegateOutputValueSchema,
      error: ManagedDelegationQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [MANAGED_DELEGATION_GRANTS.read],
    }),
    'core.managedDelegation.lifetime.get': defineCanopyQuery({
      plane: 'core',
      domain: 'managedDelegation',
      version: 1,
      placement: 'core-only',
      params: ManagedDelegationLifetimeGetParamsSchema,
      result: ManagedDelegationLifetimeGetResultSchema,
      error: ManagedDelegationQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [MANAGED_DELEGATION_GRANTS.read],
    }),
  });

export const CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.managedDelegation.spawn': defineCanopyInstruction({
      plane: 'core',
      domain: 'managedDelegation',
      version: 1,
      placement: 'core-only',
      params: ManagedDelegationSpawnParamsSchema,
      result: AgentDelegationSnapshotSchema,
      error: InstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [MANAGED_DELEGATION_GRANTS.control],
    }),
    'core.managedDelegation.message': defineCanopyInstruction({
      plane: 'core',
      domain: 'managedDelegation',
      version: 1,
      placement: 'core-only',
      params: ManagedDelegationMessageParamsSchema,
      result: ManagedDelegationMessageResultSchema,
      error: InstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [MANAGED_DELEGATION_GRANTS.control],
    }),
    'core.managedDelegation.stop': defineCanopyInstruction({
      plane: 'core',
      domain: 'managedDelegation',
      version: 1,
      placement: 'core-only',
      params: ManagedDelegationStopParamsSchema,
      result: ManagedDelegationStopResultSchema,
      error: InstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [MANAGED_DELEGATION_GRANTS.control],
    }),
    'core.managedDelegation.stopAll': defineCanopyInstruction({
      plane: 'core',
      domain: 'managedDelegation',
      version: 1,
      placement: 'core-only',
      params: ManagedDelegationStopAllParamsSchema,
      result: ManagedDelegationStopAllResultSchema,
      error: InstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [MANAGED_DELEGATION_GRANTS.control],
    }),
    'core.managedDelegation.steering.request': defineCanopyInstruction({
      plane: 'core',
      domain: 'managedDelegation',
      version: 1,
      placement: 'core-only',
      params: ManagedDelegationSteeringRequestParamsSchema,
      result: ManagedDelegationSteeringRequestResultSchema,
      error: InstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [MANAGED_DELEGATION_GRANTS.control],
    }),
    'core.managedDelegation.workspace.manage': defineCanopyInstruction({
      plane: 'core',
      domain: 'managedDelegation',
      version: 1,
      placement: 'core-only',
      params: ManagedDelegationWorkspaceManageParamsSchema,
      result: AgentDelegationSnapshotSchema,
      error: InstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [MANAGED_DELEGATION_GRANTS.control],
    }),
  });
