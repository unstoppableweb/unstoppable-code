import type { ReactNode } from 'react';
import { resolvePortalPluginsPrincipal } from './plugins-access';
import { PluginsShell } from '@/components/remote-control/plugins/plugins-shell';
import { RemoteControlUnshareStateProvider } from '@/components/remote-control/plugins/remote-control-shared-unshare-state';
import { isCustomizeDiscoveryEnabledForRequest } from '@/lib/marketplace/customize-discovery.server';
import { loadRemoteControlRelatedCatalog } from '@/lib/marketplace/marketplace-catalog';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { firstScreenUser } from '@/lib/first-screen/first-screen-read.server';
import { RemoteControlRelatedCatalogProvider } from '@/components/remote-control/plugins/remote-control-customize-related';
import { MarketplaceComputerProvider } from '@/components/remote-control/plugins/marketplace-computer';

/**
 * Shared layout for every `/portal/plugins/*` route (PR B5): mounts the
 * client `PluginsShell`, which publishes section-specific chrome into the
 * app-level sidebar frame.
 *
 * The principal is resolved here AND in every page (defense in depth — Next
 * runs a layout and its page in parallel, so the duplicate resolution costs no
 * extra latency): a future route added under this segment without its own
 * gate still 404s for a flag-off account.
 *
 * Guests pass (CAN-2989): the Marketplace is public. That is admission to the
 * section's frame only. The protected-route gate confines a guest to the
 * public list and detail routes, and each account-only page under this layout
 * still requires an account itself.
 *
 * The selected computer's live connection (CAN-7442) is mounted here, so it
 * survives moving between the list and a detail page. A guest has no
 * selected computer, so it opens nothing.
 */
export default async function PortalPluginsLayout({
  children,
}: {
  children: ReactNode;
}) {
  const principal = await resolvePortalPluginsPrincipal();
  const customizeDiscovery = await isCustomizeDiscoveryEnabledForRequest(
    principal.kind,
  );
  const relatedCatalog =
    customizeDiscovery && principal.kind === 'account'
      ? await loadRemoteControlRelatedCatalog(
          (await getBrandForCurrentRequest()).id,
          (await firstScreenUser())?.externalId ?? null,
        )
      : null;
  const accountKey =
    principal.kind === 'account'
      ? `${principal.user.id}:${principal.user.authGeneration}`
      : 'guest';
  return (
    <RemoteControlUnshareStateProvider key={accountKey}>
      <PluginsShell customizeDiscovery={customizeDiscovery}>
        <RemoteControlRelatedCatalogProvider catalog={relatedCatalog}>
          <MarketplaceComputerProvider>{children}</MarketplaceComputerProvider>
        </RemoteControlRelatedCatalogProvider>
      </PluginsShell>
    </RemoteControlUnshareStateProvider>
  );
}
