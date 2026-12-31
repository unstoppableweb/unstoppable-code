import 'server-only';
import type { CatalogEntry } from '@canopy/protocol/canopy-core';
import { marketplaceCatalogSourceId } from '@/lib/capabilities/capability-catalog-service';
import { desktopMarketplaceSourceKey } from '@/lib/plugin-marketplaces/desktop-plugins';
import { prisma } from '@/lib/prisma';
import type { WebCoreSession } from '@/lib/web-core/connections';

export interface ThisDesktopUploads {
  readonly marketplaceId: string;
  readonly sources: ReadonlyMap<string, string>;
}

export async function readThisDesktopUploads(
  session: WebCoreSession,
): Promise<ThisDesktopUploads | null> {
  if (session.auth.kind !== 'desktop-key') return null;
  const marketplace = await prisma.pluginMarketplace.findUnique({
    where: {
      ownerUserId_sourceKey: {
        ownerUserId: session.user.id,
        sourceKey: desktopMarketplaceSourceKey(session.auth.userApiKeyId),
      },
    },
    select: {
      externalId: true,
      plugins: { select: { pluginKey: true, desktopSourceId: true } },
    },
  });
  const sources = new Map<string, string>();
  for (const plugin of marketplace?.plugins ?? [])
    if (plugin.desktopSourceId !== null)
      sources.set(plugin.pluginKey, plugin.desktopSourceId);
  return {
    marketplaceId:
      marketplace === null
        ? ''
        : marketplaceCatalogSourceId(marketplace.externalId),
    sources,
  };
}

export function markThisDesktopUploads(
  entries: readonly CatalogEntry[],
  uploads: ThisDesktopUploads,
): CatalogEntry[] {
  return entries.map((entry) => {
    const content = entry.content;
    if (
      content.kind !== 'plugin' ||
      content.selectionRef === undefined ||
      content.selectionRef.marketplaceId !== uploads.marketplaceId
    )
      return entry;
    const sourceMarketplaceId = uploads.sources.get(
      content.selectionRef.pluginName,
    );
    return sourceMarketplaceId === undefined
      ? entry
      : {
          ...entry,
          content: {
            ...content,
            uploadedFromThisDesktop: {
              sourcePluginKey: content.selectionRef.pluginName,
              sourceMarketplaceId,
            },
          },
        };
  });
}
