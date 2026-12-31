import type { ReactNode } from 'react';
import { resolvePortalPluginsPrincipal } from './plugins-access';
import { PluginsShell } from '@/components/remote-control/plugins/plugins-shell';
import { RemoteControlUnshareStateProvider } from '@/components/remote-control/plugins/remote-control-shared-unshare-state';
import { loadRemoteControlRelatedCatalog } from '@/lib/marketplace/marketplace-catalog';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { firstScreenUser } from '@/lib/first-screen/first-screen-read.server';
import { RemoteControlRelatedCatalogProvider } from '@/components/remote-control/plugins/remote-control-customize-related';
import { MarketplaceComputerProvider } from '@/components/remote-control/plugins/marketplace-computer';

export default async function PortalPluginsLayout({
  children,
}: {
  children: ReactNode;
}) {
  const principal = await resolvePortalPluginsPrincipal();
  const relatedCatalog =
    principal.kind === 'account'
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
      <PluginsShell guest={principal.kind === 'guest'}>
        <RemoteControlRelatedCatalogProvider catalog={relatedCatalog}>
          <MarketplaceComputerProvider>{children}</MarketplaceComputerProvider>
        </RemoteControlRelatedCatalogProvider>
      </PluginsShell>
    </RemoteControlUnshareStateProvider>
  );
}
