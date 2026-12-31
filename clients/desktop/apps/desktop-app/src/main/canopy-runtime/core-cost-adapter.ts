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

type CostServiceResolver = () => Promise<CostService>;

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

function toCostOperationError(
  error: unknown,
  unknownMessage: string,
  runtimeRetryKind: 'same_request' | 'same_idempotency_key',
): CanopyOperationError {
  if (error instanceof CostServiceError)
    return new CanopyOperationError({
      kind: 'unavailable',
      code: 'core.cost.runtimeUnavailable',
      message: 'The cost service is temporarily unavailable.',
      details: { reason: 'runtime_unavailable' },
      retry: { kind: runtimeRetryKind },
    });
  return new CanopyOperationError({
    kind: 'internal',
    code: 'core.cost.unknown',
    message: unknownMessage,
    details: { reason: 'UNKNOWN' },
    retry: { kind: 'never' },
  });
}

async function readCost<Value>(
  service: CostServiceResolver,
  read: (resolved: CostService) => Promise<Value>,
  fallbackMessage: string,
  runtimeRetryKind: 'same_request' | 'same_idempotency_key' = 'same_request',
): Promise<Value> {
  try {
    return await read(await service());
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    throw toCostOperationError(error, fallbackMessage, runtimeRetryKind);
  }
}

export function createCoreCostAdapter(
  service: CostServiceResolver,
): CoreCostAdapter {
  return {
    queries: {
      'core.cost.scope.get': (
        params: CostScopeRequest,
      ): Promise<CostScopeView> =>
        readCost(
          service,
          (s) => s.getScope(params),
          'The cost scope could not be read.',
        ),
      'core.cost.chat.get': (params: CostChatRequest): Promise<CostChatView> =>
        readCost(
          service,
          (s) => s.getChat(params),
          'The chat cost could not be read.',
        ),
      'core.cost.pipelineRun.get': (
        params: CostPipelineRunRequest,
      ): Promise<PipelineRunCostView> =>
        readCost(
          service,
          (s) => s.getPipelineRun(params),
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
