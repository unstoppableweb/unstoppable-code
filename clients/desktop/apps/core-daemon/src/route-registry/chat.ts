import { DAEMON_CHAT_SCOPE_OPERATIONS } from '../chat-host-scope';
import type { DaemonRouteRegistryDomain } from './types';

export const CHAT_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  leaseBoundOperations: [
    // CAN-9199 S27a: a scope fence belongs to the lease it was begun
    // under and ends with it.
    ...DAEMON_CHAT_SCOPE_OPERATIONS,
  ],
};
