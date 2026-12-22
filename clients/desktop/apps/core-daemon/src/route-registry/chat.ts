import { DAEMON_CHAT_INGEST_OPERATIONS } from '../chat-host-ingest';
import { DAEMON_CHAT_SCOPE_OPERATIONS } from '../chat-host-scope';
import type { DaemonRouteRegistryDomain } from './types';

export const CHAT_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  leaseBoundOperations: [
    // CAN-9199 S27a: a scope fence belongs to the lease it was begun
    // under and ends with it.
    ...DAEMON_CHAT_SCOPE_OPERATIONS,
    // CAN-9909 Z-ING-a2: Electron main's chat writes are bound to the
    // launching desktop peer's live lease.
    ...DAEMON_CHAT_INGEST_OPERATIONS,
  ],
};
