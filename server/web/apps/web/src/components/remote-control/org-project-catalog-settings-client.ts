import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import type {
  SettingsEvent,
  SettingsSubscriptionScope,
} from '@canopy/protocol/settings';

let clientPromise: Promise<AccountOrganizationSettingsClient> | null = null;

function loadClient(): Promise<AccountOrganizationSettingsClient> {
  clientPromise ??= import('@/lib/canopy-client/web-settings-client').then(
    (module): AccountOrganizationSettingsClient =>
      module.createWebSettingsClient(),
  );
  return clientPromise;
}

/**
 * The browser settings client for the portal's organization project catalog
 * hooks. They run in the portal shell, which tests and lightweight surfaces
 * render without a settings host, so they do not read it from
 * `useSettingsClient()`. The transport loads on the first call, keeping it
 * out of the portal's initial bundle.
 */
export const orgProjectCatalogSettingsClient: AccountOrganizationSettingsClient =
  {
    read: async (operation, input) =>
      (await loadClient()).read(operation, input),
    write: async (operation, input) =>
      (await loadClient()).write(operation, input),
    subscribe(
      scope: SettingsSubscriptionScope,
      listener: (event: SettingsEvent) => void,
    ): () => void {
      let unsubscribe: (() => void) | null = null;
      let closed = false;
      void loadClient().then((client): void => {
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
