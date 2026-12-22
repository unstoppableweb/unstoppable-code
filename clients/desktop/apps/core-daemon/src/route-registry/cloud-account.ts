import { CORE_CLOUD_ACCOUNT_SIGN_IN_STEP_OPERATIONS } from '../cloud-account-sign-in';
import type { DaemonRouteRegistryDomain } from './types';

export const CLOUD_ACCOUNT_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  leaseBoundOperations: [
    // CAN-9905: the desktop's sign-in sends passwords, codes and keys out.
    ...CORE_CLOUD_ACCOUNT_SIGN_IN_STEP_OPERATIONS,
  ],
};
