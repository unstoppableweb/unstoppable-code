import {
  resolveSelectedMcpServers,
  type RemoteControlChatTabPluginSelections,
  type SelectedMcpServer,
} from '@canopy/protocol/remote-control/shell';
import { prisma } from '@/lib/prisma';
import { curatedPluginCatalogWhere } from '@/lib/curated-plugins/catalog-visibility';
import { isCuratedPluginCatalogEnabled } from '@/lib/feature-flags/curated-plugins';
import {
  CLOUD_CURATED_PLUGIN_MARKETPLACE_ID,
  curatedPluginMcpServerRefs,
} from '@/lib/capabilities/capability-catalog-service';

/**
 * The MCP servers a chat's selection uses, server-side (REG-3030): the direct
 * selections plus the account servers each selected curated plugin brings,
 * through the same resolver the browser runs over the capability catalog.
 * Only the selected curated plugins' links are read, with the catalog's brand
 * visibility and kill switch, so a plugin the catalog would not serve adds
 * nothing here either.
 */
export async function resolveSelectionMcpServers(
  selections: Pick<
    RemoteControlChatTabPluginSelections,
    'pluginRefs' | 'mcpServerRefs'
  >,
  brandExternalId: string,
): Promise<SelectedMcpServer[]> {
  const pluginKeys = [
    ...new Set(
      selections.pluginRefs
        .filter(
          (ref) => ref.marketplaceId === CLOUD_CURATED_PLUGIN_MARKETPLACE_ID,
        )
        .map((ref) => ref.pluginName),
    ),
  ];
  if (pluginKeys.length === 0 || !(await isCuratedPluginCatalogEnabled()))
    return resolveSelectedMcpServers(selections, null);
  const rows = await prisma.curatedPlugin.findMany({
    where: {
      AND: [
        curatedPluginCatalogWhere(brandExternalId),
        { key: { in: pluginKeys } },
      ],
    },
    select: {
      key: true,
      name: true,
      mcpServers: {
        select: { curatedMcpServer: { select: { key: true } } },
        orderBy: { sortOrder: 'asc' },
      },
    },
  });
  return resolveSelectedMcpServers(selections, {
    entries: rows.map((row) => ({
      name: row.name,
      selectionRef: {
        type: 'marketplace-plugin',
        marketplaceId: CLOUD_CURATED_PLUGIN_MARKETPLACE_ID,
        pluginName: row.key,
      },
      mcpServerRefs: curatedPluginMcpServerRefs(
        row.mcpServers.map((link) => link.curatedMcpServer.key),
      ),
    })),
  });
}
