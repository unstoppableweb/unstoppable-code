// A cloud chat's delegates, live, over the browser's web core connection
// (CAN-6303). The store is shared with the desktop in
// `@canopy/app-state/core-cowork`; this binds it to the page's connection.

import {
  createCloudManagedDelegationStore,
  type CloudDelegationChatScope,
  type CloudManagedDelegationsView,
} from '@canopy/app-state/core-cowork';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';

export {
  CloudDelegationStopError,
  LIVE_DELEGATION_POLL_MS,
  isLiveDelegationSnapshot,
  type CloudDelegationChatScope,
  type CloudManagedDelegationsView,
} from '@canopy/app-state/core-cowork';

const store = createCloudManagedDelegationStore();

export const cloudManagedDelegationStore = {
  subscribe: store.subscribe,
  view: (scope: CloudDelegationChatScope): CloudManagedDelegationsView =>
    store.view(scope),
  watch: (
    connection: WebCoreConnection,
    scope: CloudDelegationChatScope,
  ): (() => void) => store.watch(connection.invoker, scope),
  track: (
    scope: CloudDelegationChatScope,
    delegationIds: readonly string[],
  ): void => {
    store.track(scope, delegationIds);
  },
  holdActive: (scope: CloudDelegationChatScope): (() => void) =>
    store.holdActive(scope),
  refresh: (scope: CloudDelegationChatScope): void => {
    store.refresh(scope);
  },
  stop: (
    connection: WebCoreConnection,
    scope: CloudDelegationChatScope,
    delegationId: string,
  ): Promise<void> => store.stop(connection.invoker, scope, delegationId),
  stopAll: (
    connection: WebCoreConnection,
    scope: CloudDelegationChatScope,
  ): Promise<number> => store.stopAll(connection.invoker, scope),
};
