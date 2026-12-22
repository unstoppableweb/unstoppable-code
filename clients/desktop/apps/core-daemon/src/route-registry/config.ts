import {
  CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_OPERATIONS,
  CORE_FEATURE_FLAG_DAEMON_OPERATIONS,
  LOCAL_MODEL_GATEWAY_OPERATIONS,
} from '@canopy/protocol/canopy-core';
import { CORE_CONFIG_TELEMETRY_SHARING_OPERATIONS } from '../telemetry-sharing-module';
import { CORE_CONFIG_TELEMETRY_SYNC_OPERATIONS } from '../telemetry-sync/module';
import type { DaemonRouteRegistryDomain } from './types';

export const CONFIG_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  leaseBoundOperations: [
    ...LOCAL_MODEL_GATEWAY_OPERATIONS,
    ...CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_OPERATIONS,
    ...CORE_CONFIG_TELEMETRY_SHARING_OPERATIONS,
    'core.config.usageDataPolicy.get',
    'core.config.environment.save',
    ...CORE_CONFIG_TELEMETRY_SYNC_OPERATIONS,
    ...CORE_FEATURE_FLAG_DAEMON_OPERATIONS,
  ],
  leaseBoundPrefixes: ['core.featureFlag.labs.', 'core.notification.'],
};
