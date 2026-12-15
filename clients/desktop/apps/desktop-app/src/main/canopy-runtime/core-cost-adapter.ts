import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type CanopyHandlerContext } from '@canopy/core-runtime';
import type {
  CanopyInstructionHandlerMap,
  CanopyQueryHandlerMap,
  CanopyRequestMetadata,
} from '@canopy/protocol/canopy-core';
import type {
  CostChatRequest,
  CostChatView,
  CostPipelineRunRequest,
  CostRefreshReceipt,
  CostRefreshRequest,
  CostScopeRequest,
  CostScopeView,
  PipelineRunCostView,
} from '@canopy/protocol/cost-view';
import { CostServiceError } from '../cost-index/errors';
import type { CostService } from '../cost-index/service';

type CostServiceResolver = () => CostService | Promise<CostService>;

export type CoreCostQueryHandlers = Pick<
  CanopyQueryHandlerMap<CanopyHandlerContext>,
  'core.cost.scope.get' | 'core.cost.chat.get' | 'core.cost.pipelineRun.get'
>;

export type CoreCostInstructionHandlers = Pick<
  CanopyInstructionHandlerMap<CanopyHandlerContext>,
  'core.cost.index.refresh'
>;

export interface CoreCostAdapter {
  queries: CoreCostQueryHandlers;
  instructions: CoreCostInstructionHandlers;
}

type CostServiceFailureReason =
  | 'no_scope'
  | 'runtime_unavailable'
  | 'NOT_FOUND'
  | 'SCOPE_SEALED'
  | 'UNKNOWN';

interface CostOperationErrorMapping {
  readonly kind:
    | 'not_found'
    | 'unavailable'
    | 'failed_precondition'
    | 'internal';
  readonly code:
    | 'core.cost.noScope'
    | 'core.cost.runtimeUnavailable'
    | 'core.cost.notFound'
    | 'core.cost.scopeSealed'
    | 'core.cost.unknown';
  readonly message: string;
}

const COST_OPERATION_ERRORS: Record<
  CostServiceFailureReason,
  CostOperationErrorMapping
> = {
  no_scope: {
    kind: 'not_found',
    code: 'core.cost.noScope',
    message: 'This work scope is not available.',
  },
  runtime_unavailable: {
    kind: 'unavailable',
    code: 'core.cost.runtimeUnavailable',
    message: 'The cost service is temporarily unavailable.',
  },
  NOT_FOUND: {
    kind: 'not_found',
    code: 'core.cost.notFound',
    message: 'No cost data was found for the requested item.',
  },
  SCOPE_SEALED: {
    kind: 'failed_precondition',
    code: 'core.cost.scopeSealed',
    message: 'This work scope is sealed and cannot be refreshed.',
  },
  UNKNOWN: {
    kind: 'internal',
    code: 'core.cost.unknown',
    message: 'The cost request could not be completed.',
  },
};

/** Translate storage/service failures into portable, content-free operation errors. */
export function toCostOperationError(
  error: unknown,
  fallbackMessage: string,
  runtimeRetryKind: 'same_request' | 'same_idempotency_key' = 'same_request',
): CanopyOperationError {
  const reason: CostServiceFailureReason =
    error instanceof CostServiceError ? error.reason : 'UNKNOWN';
  const mapping = COST_OPERATION_ERRORS[reason];
  const trimmedFallback = fallbackMessage.trim();
  return new CanopyOperationError({
    kind: mapping.kind,
    code: mapping.code,
    message:
      reason === 'UNKNOWN' && trimmedFallback.length > 0
        ? trimmedFallback.slice(0, 4_096)
        : mapping.message,
    details: { reason },
    retry: {
      kind: reason === 'runtime_unavailable' ? runtimeRetryKind : 'never',
    },
  });
}

async function readCost<Value>(
  service: CostService | CostServiceResolver,
  read: (resolved: CostService) => Promise<Value>,
  fallbackMessage: string,
  runtimeRetryKind: 'same_request' | 'same_idempotency_key' = 'same_request',
): Promise<Value> {
  try {
    return await read(
      await (typeof service === 'function' ? service() : service),
    );
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    throw toCostOperationError(error, fallbackMessage, runtimeRetryKind);
  }
}

export function createCoreCostAdapter(
  service: CostService | CostServiceResolver,
): CoreCostAdapter {
  return {
    queries: {
      'core.cost.scope.get': (
        params: CostScopeRequest,
        context,
      ): Promise<CostScopeView> =>
        readCost(
          service,
          (s) => s.getScope(params, context.caller),
          'The cost scope could not be read.',
        ),
      'core.cost.chat.get': (
        params: CostChatRequest,
        context,
      ): Promise<CostChatView> =>
        readCost(
          service,
          (s) => s.getChat(params, context.caller),
          'The chat cost could not be read.',
        ),
      'core.cost.pipelineRun.get': (
        params: CostPipelineRunRequest,
        context,
      ): Promise<PipelineRunCostView> =>
        readCost(
          service,
          (s) => s.getPipelineRun(params, context.caller),
          'The workflow run cost could not be read.',
        ),
    },
    instructions: {
      'core.cost.index.refresh': (
        params: CostRefreshRequest & {
          _meta: CanopyRequestMetadata & { idempotencyKey: string };
        },
      ): Promise<CostRefreshReceipt> =>
        readCost(
          service,
          (s) => s.refresh({ scope: params.scope, trigger: params.trigger }),
          'The cost index could not be refreshed.',
          'same_idempotency_key',
        ),
    },
  };
}
