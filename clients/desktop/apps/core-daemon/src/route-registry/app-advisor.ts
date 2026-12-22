import type { DaemonRouteRegistryDomain } from './types';

export const APP_ADVISOR_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  leaseBoundOperations: [
    // CAN-9910: Orchestrator settings, single daemon owner.
    'core.appAdvisor.settings.load',
    'core.appAdvisor.settings.read',
    'core.appAdvisor.settings.save',
    'core.appAdvisor.settings.view',
    // CAN-9909: the configuration composer's index of the Orchestrator home.
    'core.appAdvisor.fileIndex.get',
  ],
  leaseBoundPrefixes: [
    // CAN-9910: Orchestrator instructions, single daemon owner.
    'core.appAdvisor.instructions.',
  ],
};
