import type { DaemonRouteRegistryDomain } from './types';

export const APP_ADVISOR_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  leaseBoundOperations: [
    'core.appAdvisor.settings.load',
    'core.appAdvisor.settings.read',
    'core.appAdvisor.settings.save',
    'core.appAdvisor.settings.view',
    'core.appAdvisor.fileIndex.get',
  ],
  leaseBoundPrefixes: ['core.appAdvisor.instructions.'],
};
