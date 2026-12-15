import { z } from 'zod';

import {
  CanopyErrorPayloadSchema,
  CanopyKeyedRetryDirectiveSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import {
  CostAuditDaySealParamsSchema,
  CostAuditDaySealResultSchema,
  CostEntryScopeParamsSchema,
  CostEntryScopeResultSchema,
  CostRetainedGetParamsSchema,
  CostRetainedGetResultSchema,
  CostScopeArchiveParamsSchema,
  CostScopeArchiveResultSchema,
  CostScopeRestoreParamsSchema,
  CostScopeRestoreResultSchema,
  CostScopeWatchParamsSchema,
  CostScopeWatchResultSchema,
  CostUpdatedEventSchema,
  CostChatGetResultSchema,
  CostChatRequestSchema,
  CostIndexRefreshParamsSchema,
  CostIndexRefreshResultSchema,
  CostPipelineRunGetResultSchema,
  CostPipelineRunRequestSchema,
  CostScopeGetResultSchema,
  CostScopeRequestSchema,
} from './schemas';

export const COST_GRANTS = {
  read: 'core.cost.read',
  /**
   * CAN-9905: the cost index's lifecycle, watch and retention operations on
   * core-daemon. Only Electron main's cost connection holds it.
   */
  index: 'core.cost.index',
} as const;

export const CostOperationErrorDetailsSchema = z.strictObject({
  reason: z.enum([
    'no_scope',
    'runtime_unavailable',
    'NOT_FOUND',
    'SCOPE_SEALED',
    'UNKNOWN',
  ]),
});

const costErrorCodes = z.enum([
  'core.cost.noScope',
  'core.cost.runtimeUnavailable',
  'core.cost.notFound',
  'core.cost.scopeSealed',
  'core.cost.unknown',
]);

export const CostQueryErrorSchema = CanopyErrorPayloadSchema.extend({
  code: costErrorCodes.optional(),
  details: CostOperationErrorDetailsSchema.optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const CostInstructionErrorSchema = CanopyErrorPayloadSchema.extend({
  code: costErrorCodes.optional(),
  details: CostOperationErrorDetailsSchema.optional(),
  retry: CanopyKeyedRetryDirectiveSchema,
});

export const COST_QUERY_DEFINITIONS = defineCanopyQueryRegistry('core', {
  'core.cost.scope.get': defineCanopyQuery({
    plane: 'core',
    domain: 'cost',
    version: 1,
    placement: 'core-only',
    params: CostScopeRequestSchema,
    result: CostScopeGetResultSchema,
    error: CostQueryErrorSchema,
    idempotency: 'inherent',
    requiredGrants: [COST_GRANTS.read],
  }),
  'core.cost.chat.get': defineCanopyQuery({
    plane: 'core',
    domain: 'cost',
    version: 1,
    placement: 'core-only',
    params: CostChatRequestSchema,
    result: CostChatGetResultSchema,
    error: CostQueryErrorSchema,
    idempotency: 'inherent',
    requiredGrants: [COST_GRANTS.read],
  }),
  'core.cost.pipelineRun.get': defineCanopyQuery({
    plane: 'core',
    domain: 'cost',
    version: 1,
    placement: 'core-only',
    params: CostPipelineRunRequestSchema,
    result: CostPipelineRunGetResultSchema,
    error: CostQueryErrorSchema,
    idempotency: 'inherent',
    requiredGrants: [COST_GRANTS.read],
  }),
});

export const COST_INSTRUCTION_DEFINITIONS = defineCanopyInstructionRegistry(
  'core',
  {
    'core.cost.index.refresh': defineCanopyInstruction({
      plane: 'core',
      domain: 'cost',
      version: 1,
      placement: 'core-only',
      params: CostIndexRefreshParamsSchema,
      result: CostIndexRefreshResultSchema,
      error: CostInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [COST_GRANTS.read],
    }),
  },
);

export const CostUpdatesParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});
export const CostUpdatesOpenResultSchema = z.strictObject({
  subscriptionId: z.string().min(1).max(512),
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});
export const CostUpdatesEndSchema = CanopyStreamEndSchema.extend({
  error: CostQueryErrorSchema.nullable(),
});

export const COST_INDEX_STREAM_DEFINITIONS = defineCanopyStreamRegistry(
  'core',
  {
    // Live only: each scope whose projection a pass revised, from the time the
    // stream opened. A reattach re-reads the views it shows.
    'core.cost.updates': defineCanopyStream({
      plane: 'core',
      domain: 'cost',
      version: 1,
      placement: 'core-only',
      requiredGrants: [COST_GRANTS.index],
      idempotency: 'inherent',
      params: CostUpdatesParamsSchema,
      openResult: CostUpdatesOpenResultSchema,
      item: CostUpdatedEventSchema,
      end: CostUpdatesEndSchema,
      error: CostQueryErrorSchema,
    }),
  },
);

/*
 * CAN-9905 (Ruling 15:13 C): the cost index's own operations on core-daemon,
 * its only writer. Only Electron main's proven peer calls them, so they stay
 * out of the desktop dispatcher's core registries, as core.ollama.* do.
 */
export const COST_INDEX_QUERY_DEFINITIONS = defineCanopyQueryRegistry('core', {
  'core.cost.retained.get': defineCanopyQuery({
    plane: 'core',
    domain: 'cost',
    version: 1,
    placement: 'core-only',
    params: CostRetainedGetParamsSchema,
    result: CostRetainedGetResultSchema,
    error: CostQueryErrorSchema,
    idempotency: 'inherent',
    requiredGrants: [COST_GRANTS.index],
  }),
});

export const COST_INDEX_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.cost.scope.watch': defineCanopyInstruction({
      plane: 'core',
      domain: 'cost',
      version: 1,
      placement: 'core-only',
      params: CostScopeWatchParamsSchema,
      result: CostScopeWatchResultSchema,
      error: CostQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [COST_GRANTS.index],
    }),
    'core.cost.scope.unwatch': defineCanopyInstruction({
      plane: 'core',
      domain: 'cost',
      version: 1,
      placement: 'core-only',
      params: CostScopeWatchParamsSchema,
      result: CostScopeWatchResultSchema,
      error: CostQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [COST_GRANTS.index],
    }),
    'core.cost.scope.archive': defineCanopyInstruction({
      plane: 'core',
      domain: 'cost',
      version: 1,
      placement: 'core-only',
      params: CostScopeArchiveParamsSchema,
      result: CostScopeArchiveResultSchema,
      error: CostQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [COST_GRANTS.index],
    }),
    'core.cost.scope.resume': defineCanopyInstruction({
      plane: 'core',
      domain: 'cost',
      version: 1,
      placement: 'core-only',
      params: CostEntryScopeParamsSchema,
      result: CostEntryScopeResultSchema,
      error: CostQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [COST_GRANTS.index],
    }),
    'core.cost.scope.restore': defineCanopyInstruction({
      plane: 'core',
      domain: 'cost',
      version: 1,
      placement: 'core-only',
      params: CostScopeRestoreParamsSchema,
      result: CostScopeRestoreResultSchema,
      error: CostQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [COST_GRANTS.index],
    }),
    'core.cost.scope.retire': defineCanopyInstruction({
      plane: 'core',
      domain: 'cost',
      version: 1,
      placement: 'core-only',
      params: CostEntryScopeParamsSchema,
      result: CostEntryScopeResultSchema,
      error: CostQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [COST_GRANTS.index],
    }),
    'core.cost.auditDay.seal': defineCanopyInstruction({
      plane: 'core',
      domain: 'cost',
      version: 1,
      placement: 'core-only',
      params: CostAuditDaySealParamsSchema,
      result: CostAuditDaySealResultSchema,
      error: CostQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [COST_GRANTS.index],
    }),
  });

/** The cost index operations only Electron main's cost connection calls (CAN-9905). */
export const COST_INDEX_OPERATIONS: readonly string[] = [
  'core.cost.retained.get',
  'core.cost.scope.watch',
  'core.cost.scope.unwatch',
  'core.cost.scope.archive',
  'core.cost.scope.resume',
  'core.cost.scope.restore',
  'core.cost.scope.retire',
  'core.cost.auditDay.seal',
  'core.cost.updates',
];
