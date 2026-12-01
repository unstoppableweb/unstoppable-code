import 'server-only';
import type { CatalogEntry } from '@canopy/protocol/canopy-core';
import { marketplaceCatalogSourceId } from '@/lib/capabilities/capability-catalog-service';
import { desktopMarketplaceSourceKey } from '@/lib/plugin-marketplaces/desktop-plugins';
import { prisma } from '@/lib/prisma';
import type { WebCoreSession } from '@/lib/web-core/connections';

/**
 * The plugins the calling desktop uploaded (CAN-6725), as its own marketplace
 * holds them: each local name with the local marketplace it came from.
 */
export interface ThisDesktopUploads {
  /** The catalog's id for that marketplace, as plugin selection refs name it. */
  readonly marketplaceId: string;
  readonly sources: ReadonlyMap<string, string>;
}

/**
 * Null for any caller but a desktop's own connection. Only the marketplace
 * this desktop key owns is read, so no other desktop's or member's upload is
 * ever marked, and the key itself never leaves the server.
 */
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

/** The entries with each plugin this desktop uploaded marked as its own. */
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
