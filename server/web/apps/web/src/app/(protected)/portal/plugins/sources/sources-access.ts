import { prisma } from '@/lib/prisma';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { getSystemMarketplaceCatalog } from '@/lib/plugin-marketplaces/marketplace-catalog';
import { PUBLIC_SYSTEM_IDS } from '@/lib/plugin-marketplaces/public-system-ids';
import { pluginDetailPath } from '@/components/remote-control/plugins/plugin-browse-paths';
import { notFound } from 'next/navigation';
import { isCloudPluginMarketplacesEnabled } from '@/lib/feature-flags/plugin-marketplaces';
import { resolvePortalPluginsPrincipal } from '../plugins-access';

export async function requireMarketplaceSourcesAccess(): Promise<{
  readonly sharedAgentsEnabled: boolean;
}> {
  const principal = await resolvePortalPluginsPrincipal();
  if (principal.kind === 'guest') notFound();
  if (!(await isCloudPluginMarketplacesEnabled())) notFound();
  return { sharedAgentsEnabled: true };
}

export async function marketplaceSourcePluginDestinations(
  sourceId: string,
): Promise<Record<string, string>> {
  const source = await prisma.pluginMarketplace.findUnique({
    where: { externalId: sourceId },
    select: { ownerType: true, systemKey: true },
  });
  if (source?.ownerType !== 'SYSTEM' || !source.systemKey) return {};
  const catalogId = PUBLIC_SYSTEM_IDS[source.systemKey];
  if (!catalogId) return {};
  const brand = await getBrandForCurrentRequest();
  const catalog = await getSystemMarketplaceCatalog(brand.id, catalogId);
  return Object.fromEntries(
    (catalog?.plugins ?? []).map((plugin) => [
      plugin.pluginKey,
      pluginDetailPath(catalogId, plugin.pluginKey),
    ]),
  );
}
