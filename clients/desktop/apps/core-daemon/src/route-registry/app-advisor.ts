import type { DaemonRouteRegistryDomain } from './types';

export const APP_ADVISOR_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  leaseBoundOperations: [
    // CAN-9910: Orchestrator settings, single daemon owner.
    'core.appAdvisor.settings.read',
    'core.appAdvisor.settings.save',
  ],
  leaseBoundPrefixes: [
    // CAN-9910: Orchestrator instructions, single daemon owner.
    'core.appAdvisor.instructions.',
  ],
};
