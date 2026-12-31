import {
  CATALOG_GRANTS,
  ORGANIZATION_LAYER_PEER_GRANT,
  type InstalledItemStatusFacts,
} from '@canopy/protocol/canopy-core';
import {
  canonicalInstalledItemRef,
  type InstalledItemSnapshot,
} from '@canopy/protocol/installed-items';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import type { InstalledItemRecord } from '../installed-items/installed-item-status-service';
import { readInstalledItemRecords } from '../installed-items/installed-item-service';
import { scopePluginSelections } from '../installed-items/scope-plugin-selections';
import { readPreferencesFile } from './preferences-store';
import {
  IN_PROCESS,
  daemonUnavailableError,
  onDaemonSession,
  selectDaemonMcpCuratedPeer,
} from './daemon-mcp-curated-route';

function observation(
  record: InstalledItemRecord,
): InstalledItemStatusFacts['records'][number] {
  const { ref, enabled, removable, reason, listingName, accountConnection } =
    record;
  return {
    ref,
    enabled,
    removable,
    ...(reason && { reason }),
    ...(listingName && { listingName }),
    ...(ref.kind === 'plugin' && {
      claudeInstalled: Boolean(record.claudeIds?.length),
      ...(record.claudeEnabled !== undefined && {
        claudeEnabled: record.claudeEnabled,
      }),
      codexInstalled: Boolean(record.codex),
    }),
    ...(accountConnection && {
      account: {
        kind: accountConnection.kind,
        serverKey: accountConnection.serverKey,
        configId: accountConnection.configId,
        status: accountConnection.status,
        ...(accountConnection.isDefault !== undefined && {
          isDefault: accountConnection.isDefault,
        }),
      },
    }),
  };
}

export async function listInstalledItemStatusInDaemon(
  context: WorkspaceContext | null,
): Promise<InstalledItemSnapshot> {
  if (!selectDaemonMcpCuratedPeer()) throw daemonUnavailableError();
  // Capture aliases and empty servers in this call, before concurrent reads
  // can replace the mutation service’s last-observed catalog.
  const inventory: Pick<
    InstalledItemStatusFacts,
    'marketplaces' | 'deviceServerIds'
  > = {
    marketplaces: [],
    deviceServerIds: [],
  };
  const rows = await readInstalledItemRecords(
    undefined,
    context,
    undefined,
    'all',
    (marketplaces, ids) => {
      inventory.deviceServerIds = ids;
      inventory.marketplaces = marketplaces.map(
        ({ id, name, providerStatus }) => ({
          id,
          name,
          providerStatus: {
            claude: { marketplaceName: providerStatus.claude.marketplaceName },
            codex: { marketplaceName: providerStatus.codex.marketplaceName },
          },
        }),
      );
    },
  );
  // Resolve global aliases before applying project tombstones. Project and
  // organization aliases are resolved by the daemon after the overlay.
  const preferences = await readPreferencesFile();
  const global = normalizePluginSelections(preferences.globalPluginSelections);
  const pluginDefaults = global.pluginRefs.map((ref) => {
    const canonical = canonicalInstalledItemRef(
      { kind: 'plugin', ...ref },
      inventory.marketplaces,
    );
    return canonical.kind === 'plugin'
      ? {
          ...ref,
          marketplaceId: canonical.marketplaceId,
          pluginName: canonical.pluginName,
        }
      : ref;
  });
  // This port applies resource-context admission for collection members,
  // using the daemon's connectorScope.get and organizationLayer.overlay.
  const { collectionIds, pluginRefs, skillRefs, mcpServerRefs } =
    await scopePluginSelections(context, {
      ...preferences,
      globalPluginSelections: { ...global, pluginRefs: pluginDefaults },
    });
  const facts: InstalledItemStatusFacts = {
    context,
    ...inventory,
    records: rows.map(observation),
    selections: {
      collectionIds,
      pluginRefs,
      skillRefs,
      mcpServerRefs: mcpServerRefs ?? [],
    },
  };
  const answer = await onDaemonSession(
    (session) => session.query('core.catalog.installedItems.listStatus', facts),
    [CATALOG_GRANTS.read, ORGANIZATION_LAYER_PEER_GRANT],
  );
  if (answer === IN_PROCESS) throw daemonUnavailableError();
  return answer;
}
