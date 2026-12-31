import { DAEMON_LIVE_ARTIFACT_OPERATIONS } from '../live-artifacts';
import type { DaemonRouteRegistryDomain } from './types';

export const LIVE_ARTIFACTS_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  leaseBoundOperations: [...DAEMON_LIVE_ARTIFACT_OPERATIONS],
};
