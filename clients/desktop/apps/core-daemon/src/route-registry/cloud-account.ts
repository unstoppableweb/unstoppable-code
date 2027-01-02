import { CORE_CLOUD_ACCOUNT_DAEMON_SIGN_IN_OPERATIONS } from '../cloud-account-daemon-sign-in';
import { CORE_CLOUD_ACCOUNT_SIGN_IN_STEP_OPERATIONS } from '../cloud-account-sign-in';
import type { DaemonRouteRegistryDomain } from './types';

export const CLOUD_ACCOUNT_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  leaseBoundOperations: [
    ...CORE_CLOUD_ACCOUNT_SIGN_IN_STEP_OPERATIONS,
    ...CORE_CLOUD_ACCOUNT_DAEMON_SIGN_IN_OPERATIONS,
  ],
};
