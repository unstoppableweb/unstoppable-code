import { prisma } from '@/lib/prisma';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { getSystemMarketplaceCatalog } from '@/lib/plugin-marketplaces/marketplace-catalog';
import { PUBLIC_SYSTEM_IDS } from '@/lib/plugin-marketplaces/public-system-ids';
import { pluginDetailPath } from '@/components/remote-control/plugins/plugin-browse-paths';
import { notFound } from 'next/navigation';
import { isCanopySharedCustomAgentsEnabledForBrowserUser } from '@/lib/feature-flags/agents';
import { isCloudPluginMarketplacesEnabled } from '@/lib/feature-flags/plugin-marketplaces';
import { resolvePortalPluginsPrincipal } from '../plugins-access';

/**
 * Gate for the Marketplaces source routes (CAN-4262). Source management is
 * account-only and behind the cloud marketplace flag: a guest or a flag-off
 * request 404s instead of redirecting, so the route never advertises itself.
 */
export async function requireMarketplaceSourcesAccess(): Promise<{
  readonly sharedAgentsEnabled: boolean;
}> {
  const principal = await resolvePortalPluginsPrincipal();
  if (principal.kind === 'guest') notFound();
  const [enabled, sharedAgentsEnabled] = await Promise.all([
    isCloudPluginMarketplacesEnabled(),
    isCanopySharedCustomAgentsEnabledForBrowserUser(principal.user),
  ]);
  if (!enabled) notFound();
  return { sharedAgentsEnabled };
}

/** Only public catalog plugins have a detail route in this account-source view. */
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
