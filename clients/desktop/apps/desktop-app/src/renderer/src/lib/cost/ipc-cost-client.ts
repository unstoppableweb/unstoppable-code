import type { CostClient } from '@canopy/app-core';
import type { CostScopeRef, CostViewResult } from '@canopy/protocol/cost-view';
import type { CostApi } from '@canopy/desktop-shared/types';
import { webCoreLocalId } from '../chat-authority';
import { createWebCoreCostClient } from './web-core-cost-client';

const COST_READ_FAILED = "Couldn't read cost.";

const noop = (): void => undefined;

function readError<Value>(error: unknown): CostViewResult<Value> {
  return {
    status: 'error',
    reason: 'UNKNOWN',
    message:
      error instanceof Error && error.message.length > 0
        ? error.message
        : COST_READ_FAILED,
  };
}

const RUNTIME_UNAVAILABLE: Extract<
  CostViewResult<never>,
  { status: 'unavailable' }
> = { status: 'unavailable', reason: 'runtime_unavailable' };

function defaultCostApi(): CostApi | undefined {
  return typeof window === 'undefined' ? undefined : window.api?.cost;
}

async function read<Value>(
  api: CostApi | undefined,
  call: (api: CostApi) => Promise<CostViewResult<Value>>,
): Promise<CostViewResult<Value>> {
  if (api === undefined) return RUNTIME_UNAVAILABLE;
  try {
    return await call(api);
  } catch (error) {
    return readError(error);
  }
}

export function createIpcCostClient(
  api: () => CostApi | undefined = defaultCostApi,
): CostClient {
  return {
    getScope: (request) => read(api(), (cost) => cost.getScope(request)),
    getChat: (request) => read(api(), (cost) => cost.getChat(request)),
    getPipelineRun: (request) =>
      read(api(), (cost) => cost.getPipelineRun(request)),
    refresh: (request) => read(api(), (cost) => cost.refresh(request)),
    watchScope: (scope): (() => void) => {
      const cost = api();
      if (cost === undefined) return noop;
      let release: () => void;
      try {
        release = cost.watchScope(scope);
      } catch {
        return noop;
      }
      let released = false;
      return (): void => {
        if (released) return;
        released = true;
        release();
      };
    },
    subscribeUpdates: (handler): (() => void) => {
      const cost = api();
      if (cost === undefined) return noop;
      try {
        return cost.onUpdated(handler);
      } catch {
        return noop;
      }
    },
  };
}

export function createScopeRoutedCostClient(
  local: CostClient,
  cloud: CostClient,
): CostClient {
  const pick = (scope: CostScopeRef): CostClient =>
    webCoreLocalId(scope.projectId) === null ? local : cloud;
  return {
    getScope: (request) => pick(request.scope).getScope(request),
    getChat: (request) => pick(request.scope).getChat(request),
    getPipelineRun: (request) => pick(request.scope).getPipelineRun(request),
    refresh: (request) => pick(request.scope).refresh(request),
    watchScope: (scope) => pick(scope).watchScope(scope),
    subscribeUpdates: (handler) => local.subscribeUpdates(handler),
  };
}

export const desktopCostClient: CostClient = createScopeRoutedCostClient(
  createIpcCostClient(),
  createWebCoreCostClient(() =>
    typeof window === 'undefined' ? undefined : window.canopyCore,
  ),
);
