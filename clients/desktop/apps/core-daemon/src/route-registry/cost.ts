import type { DaemonRouteRegistryDomain } from './types';

export const COST_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  leaseBoundOperations: [
    'core.cost.scope.get',
    'core.cost.chat.get',
    'core.cost.pipelineRun.get',
    'core.cost.retained.get',
    'core.cost.index.refresh',
    'core.cost.auditDay.seal',
    'core.cost.updates',
  ],
  leaseBoundPrefixes: ['core.cost.scope.'],
};
