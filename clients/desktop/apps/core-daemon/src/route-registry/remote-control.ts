import type { DaemonRouteRegistryDomain } from './types';

export const REMOTE_CONTROL_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  // CAN-10761: Remote Control set up through the CLI answers only a caller
  // that holds a live client lease.
  leaseBoundPrefixes: ['core.remoteControl.host.'],
};
