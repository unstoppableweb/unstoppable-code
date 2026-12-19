import { CORE_FEATURE_FLAG_DAEMON_OPERATIONS } from '@canopy/protocol/canopy-core';
import { CORE_CONFIG_TELEMETRY_SHARING_OPERATIONS } from '../telemetry-sharing-module';
import type { DaemonRouteRegistryDomain } from './types';

export const CONFIG_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  leaseBoundOperations: [
    ...CORE_CONFIG_TELEMETRY_SHARING_OPERATIONS,
    'core.config.usageDataPolicy.get',
    'core.config.environment.save',
    ...CORE_FEATURE_FLAG_DAEMON_OPERATIONS,
  ],
  leaseBoundPrefixes: ['core.featureFlag.labs.', 'core.notification.'],
};
