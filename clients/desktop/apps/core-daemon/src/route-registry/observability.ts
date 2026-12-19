import type { DaemonRouteRegistryDomain } from './types';

export const OBSERVABILITY_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  leaseBoundOperations: [
    'core.observability.usage.query',
    'core.search.catalog',
    'core.search.query',
    'core.search.index.refresh',
    'core.search.index.delete',
    'core.observability.audit.list',
    'core.observability.audit.transcript.get',
    'core.observability.summary.get',
  ],
  leaseBoundPrefixes: ['core.observability.diagnostics.'],
};
