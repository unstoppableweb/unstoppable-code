import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import type {
  SettingsEvent,
  SettingsSubscriptionScope,
} from '@canopy/protocol/settings';

/**
 * The browser settings client, loaded on its first call. The settings host
 * and the signed-in chrome (sidebar AI Credits balance, credit recovery)
 * share it, so neither puts the transport on a route's first load.
 */

let clientPromise: Promise<AccountOrganizationSettingsClient> | null = null;

function loadWebSettingsClient(): Promise<AccountOrganizationSettingsClient> {
  clientPromise ??= import('@/lib/canopy-client/web-settings-client').then(
    (module) => module.createWebSettingsClient(),
  );
  return clientPromise;
}

export const lazyWebSettingsClient: AccountOrganizationSettingsClient = {
  read: async (operation, input) =>
    (await loadWebSettingsClient()).read(operation, input),
  write: async (operation, input) =>
    (await loadWebSettingsClient()).write(operation, input),
  subscribe(
    scope: SettingsSubscriptionScope,
    listener: (event: SettingsEvent) => void,
  ): () => void {
    let unsubscribe: (() => void) | null = null;
    let closed = false;
    void loadWebSettingsClient().then((client) => {
      if (closed) return;
      unsubscribe = client.subscribe(scope, listener);
    });
    return (): void => {
      closed = true;
      unsubscribe?.();
      unsubscribe = null;
    };
  },
};
