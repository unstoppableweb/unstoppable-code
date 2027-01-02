import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { withOptionalCodex } from '../codex/codex-executable-availability';
import {
  hasTrackedCodexLoadError,
  trackedCodexMarketplaces,
} from './codex-load-errors';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { recordedListingName } from '@canopy/desktop-shared/lib/plugin-listing-name';
import {
  INSTALLED_ITEM_MARKETPLACE_OWNED_REASON,
  canonicalInstalledItemRef,
  installedItemKey,
  parseInstalledItemKey,
  InstalledItemUninstallTargetSchema,
  type InstalledItemRef,
  type InstalledItemUninstallTarget,
} from '@canopy/protocol/installed-items';
import { isBuiltInPluginMarketplaceId } from '@canopy/protocol/plugins';
import { resolvePluginInfoPath } from '../plugins/plugin-resolver';
import {
  createInstalledItemStatusService,
  type InstalledItemRecord,
  type ParkedCodexPlugin,
} from '@canopy/core-runtime/node/catalog/installed-items/installed-item-status-service';
import { scopePluginSelections } from './scope-plugin-selections';
import { pruneInstalledItemRefs } from '@canopy/core-runtime/node/chat/history-selections';
import { installedItemSelectionRules } from './installed-item-selection-rules';
import { notifyInstalledItemsChanged } from './installed-item-events';
import { logMainProcessError } from '../lib/main-process-logging';
import { getWorkspaceScopingContext } from '../lib/workspace-context-service';
import {
  readPreferencesFile,
  updatePreferencesFile,
} from '../lib/preferences-store';
import {
  McpServerIndexUnreadableError,
  isMcpServerReadRefusal,
  readMcpServerIndexStrict,
} from '../lib/daemon-mcp-server-route';
import {
  runSerializedPluginMutation,
  setRemoteControlMcpConfigEnabled,
} from '../services/plugin-catalog-service';
import {
  CLAUDE_MARKETPLACE_IDENTITY_AMBIGUOUS_MESSAGE,
  loadMarketplacesCacheOnly,
  readClaudeInstalledItemState,
  setClaudeInstalledItemEnabled,
  refreshInstalledPluginCatalog,
} from '../plugins/plugin-service';
import {
  checkCodexPlugins,
  codexPluginInstallConflict,
  installCodexPlugin,
  listCodexPlugins,
  readCodexMarketplaceInstallMetadata,
  uninstallCodexPlugin,
} from '../plugins/codex-marketplace-service';
import { loadSkills } from '../skills/skill-service';
import { isBuiltinSourceId } from '../skills/paths';
import { filterStoredSkillContexts } from '../skills/skill-install-context';
import {
  readCollectionIndex,
  readCollectionIndexForContext,
  readCollectionConfig,
  readCollectionForBackgroundInventory,
  readCollectionConfigForContext,
  readLocalCollectionSnapshot,
  saveCollectionConfig,
  saveCollectionConfigForContext,
  deleteCollectionConfig,
  deleteCollectionConfigForContext,
} from '../collections/collection-store';
import { accountMcpConnectionsAvailable } from '../mcp/account-catalog';
import {
  updateAccountMcpConnection,
  accountMcpConnectionsEditable,
} from '../canopy-cloud/mcp-connections';
import { listInstalledAccountMcpConnections } from '../mcp/account-mcp-main-route';
let canonicalMarketplaces: Awaited<ReturnType<typeof catalog>>['marketplaces'] =
  [];
let deviceServerIds: string[] = [];
function sourceDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

async function catalog(): Promise<
  NonNullable<Awaited<ReturnType<typeof loadMarketplacesCacheOnly>>['data']>
> {
  const result = await loadMarketplacesCacheOnly();
  if (!result.success || !result.data)
    throw new Error(result.error ?? 'Installed plugin catalog is unavailable.');
  return result.data;
}

async function readDeviceIndex(): Promise<{
  servers: Array<{
    id: string;
    configs: Array<{ id: string; enabled: boolean }>;
  }>;
}> {
  return z
    .object({
      servers: z.array(
        z.object({
          id: z.string().regex(/^[a-f0-9-]+$/),
          configs: z.array(z.object({ id: z.string(), enabled: z.boolean() })),
        }),
      ),
    })
    .parse(await readMcpServerIndexStrict());
}

export { records as readInstalledItemRecords };
async function records(
  pluginMutationTarget?: InstalledItemRef,
  context?: WorkspaceContext | null,
  ownedPluginKeys?: Set<string>,
  scope: 'all' | 'plugins' = 'all',
  observe?: (
    marketplaces: typeof canonicalMarketplaces,
    serverIds: string[],
  ) => void,
): Promise<InstalledItemRecord[]> {
  const cache = await catalog();
  canonicalMarketplaces = cache.marketplaces;
  const preferences = await readPreferencesFile();
  const recoveries = preferences.parkedCodexPlugins ?? [];
  const target = pluginMutationTarget
    ? canonicalInstalledItemRef(pluginMutationTarget, cache.marketplaces)
    : undefined;
  const requiresCodex =
    target?.kind === 'plugin' &&
    (cache.marketplaces.some(
      (marketplace) =>
        marketplace.id === target.marketplaceId &&
        marketplace.plugins.some(
          (plugin) =>
            plugin.name.toLowerCase() === target.pluginName &&
            plugin.facets.codex,
        ),
    ) ||
      recoveries.some((entry) => entry.key === installedItemKey(target)));
  const hasCodex =
    recoveries.length > 0 ||
    cache.marketplaces.some((marketplace) =>
      marketplace.plugins.some((plugin) => plugin.facets.codex),
    );
  const codex = requiresCodex
    ? await listCodexPlugins()
    : hasCodex
      ? await withOptionalCodex(listCodexPlugins)
      : null;
  if (
    codex &&
    hasTrackedCodexLoadError(
      codex.marketplaceLoadErrors,
      trackedCodexMarketplaces(cache.marketplaces, codex.marketplaces),
    )
  )
    throw new Error('Codex installed plugin state is unavailable.');
  const result = new Map<string, InstalledItemRecord>();
  for (const marketplace of cache.marketplaces) {
    const providerName =
      marketplace.providerStatus?.codex?.marketplaceName ?? marketplace.name;
    const providerPath = marketplace.providerStatus.codex.marketplacePath;
    const providerMatches =
      codex?.marketplaces.filter((entry) =>
        providerPath
          ? entry.path === providerPath
          : entry.name === providerName,
      ) ?? [];
    if (providerMatches.length > 1)
      throw new Error(
        'Codex marketplace identity is ambiguous. Refresh the installed catalog before changing it.',
      );
    const providerMarketplace = providerMatches[0];
    for (const plugin of marketplace.plugins) {
      const ref = {
        kind: 'plugin',
        marketplaceId: marketplace.id,
        pluginName: plugin.name.toLowerCase(),
      } as const;
      const key = installedItemKey(ref);
      const claude = await readClaudeInstalledItemState(
        marketplace,
        plugin.name,
        cache.marketplaces,
        {
          strict:
            target?.kind === 'plugin' &&
            target.marketplaceId === ref.marketplaceId &&
            target.pluginName === ref.pluginName,
        },
      );
      const native = providerMarketplace?.plugins.find(
        (entry) =>
          entry.name.toLowerCase() === ref.pluginName && entry.installed,
      );
      const marketplaceSource =
        native && providerMarketplace
          ? await readCodexMarketplaceInstallMetadata(providerMarketplace.name)
          : null;
      const recovery = recoveries.find((entry) => entry.key === key);
      const ownedInstall = Boolean(
        claude.ids.length ||
        claude.ambiguous ||
        native ||
        plugin.cachePath ||
        plugin.facets.claude?.cachePath ||
        recovery,
      );
      if (ownedInstall) ownedPluginKeys?.add(key);
      if (
        !ownedInstall &&
        !(await resolvePluginInfoPath(plugin, marketplace, [], false))
      )
        continue;
      const removable =
        ownedInstall &&
        !claude.ambiguous &&
        !plugin.builtIn &&
        !isBuiltInPluginMarketplaceId(marketplace.id);
      const listingName = recordedListingName(plugin);
      result.set(key, {
        ref,
        ...(listingName ? { listingName } : {}),
        enabled: claude.enabled && (native?.enabled ?? true),
        removable,
        ...(!removable
          ? {
              reason:
                plugin.builtIn || isBuiltInPluginMarketplaceId(marketplace.id)
                  ? 'Bundled plugins cannot be uninstalled.'
                  : claude.ambiguous
                    ? CLAUDE_MARKETPLACE_IDENTITY_AMBIGUOUS_MESSAGE
                    : INSTALLED_ITEM_MARKETPLACE_OWNED_REASON,
            }
          : {}),
        claudeIds: claude.ids,
        claudeEnabled: claude.enabled,
        ...(native ? { codexEnabled: native.enabled } : {}),
        ...(native && providerMarketplace
          ? {
              codex: {
                pluginId: native.id,
                sourceDigest: sourceDigest(native.source),
                ...(marketplaceSource
                  ? { marketplaceSourceDigest: sourceDigest(marketplaceSource) }
                  : {}),
                pluginName: native.name,
                marketplacePath: providerMarketplace.path,
                remoteMarketplaceName: providerMarketplace.path
                  ? null
                  : providerMarketplace.name,
                ...((native.localVersion ?? native.version)
                  ? {
                      version:
                        native.localVersion ?? native.version ?? undefined,
                    }
                  : {}),
              },
            }
          : {}),
      });
    }
  }
  for (const recovery of recoveries) {
    const ref = parseInstalledItemKey(recovery.key);
    if (ref?.kind === 'plugin' && !result.has(recovery.key)) {
      ownedPluginKeys?.add(recovery.key);
      result.set(recovery.key, {
        ref,
        enabled: false,
        removable: !isBuiltInPluginMarketplaceId(ref.marketplaceId),
      });
    }
  }
  if (scope === 'plugins') return Array.from(result.values());
  const skills = loadSkills();
  if (!skills.success || !skills.data)
    throw new Error(skills.error ?? 'Installed skills are unavailable.');
  for (const skill of await filterStoredSkillContexts(skills.data, context)) {
    const ref = {
      kind: 'skill',
      sourceId: skill.sourceId,
      skillName: skill.name,
    } as const;
    const removable = !skill.builtIn && !isBuiltinSourceId(skill.sourceId);
    result.set(installedItemKey(ref), {
      ref,
      enabled: true,
      removable,
      ...(!removable
        ? { reason: 'Built-in skills cannot be uninstalled.' }
        : {}),
    });
  }
  for (const collection of (await readCollectionIndexForContext(context))
    .collections) {
    const ref = { kind: 'collection', collectionId: collection.id } as const;
    result.set(installedItemKey(ref), { ref, enabled: true, removable: true });
  }
  const deviceIndex = await readDeviceIndex();
  deviceServerIds = deviceIndex.servers.map((server) => server.id);
  observe?.(cache.marketplaces, deviceServerIds);
  for (const server of deviceIndex.servers) {
    for (const config of server.configs) {
      const ref = {
        kind: 'mcp-config',
        serverId: server.id,
        configId: config.id,
      } as const;
      result.set(installedItemKey(ref), {
        ref,
        enabled: config.enabled,
        removable: true,
      });
    }
  }
  if (accountMcpConnectionsAvailable()) {
    const editable = await accountMcpConnectionsEditable();
    for (const connection of await listInstalledAccountMcpConnections()) {
      const ref = { kind: 'account-mcp', connectionId: connection.id } as const;
      result.set(installedItemKey(ref), {
        ref,
        selectionRef: {
          serverId: connection.serverKey,
          configId: connection.configId,
        },
        accountConnection: connection,
        enabled: connection.enabled !== false,
        removable: editable,
        ...(!editable
          ? { reason: 'This account does not support connection removal.' }
          : {}),
      });
    }
  }
  return Array.from(result.values());
}

async function restoreCodex(
  record: ParkedCodexPlugin,
  validateCurrent?: () => Promise<void>,
): Promise<void> {
  const { listing: listed, codexProcess } = await checkCodexPlugins();
  const marketplace = listed.marketplaces.find((entry) =>
    record.marketplacePath
      ? entry.path === record.marketplacePath
      : entry.name === record.remoteMarketplaceName,
  );
  const plugin = marketplace?.plugins.find(
    (entry) => entry.id === record.pluginId && entry.name === record.pluginName,
  );
  const marketplaceSource = marketplace
    ? await readCodexMarketplaceInstallMetadata(marketplace.name)
    : null;
  if (
    !plugin ||
    (record.sourceDigest &&
      sourceDigest(plugin.source) !== record.sourceDigest) ||
    (record.marketplaceSourceDigest &&
      (!marketplaceSource ||
        sourceDigest(marketplaceSource) !== record.marketplaceSourceDigest)) ||
    (record.version &&
      (plugin.localVersion ?? plugin.version) !== record.version)
  )
    throw new Error(
      'The saved Codex source or version is unavailable. The plugin remains Disabled.',
    );
  if (!plugin.installed) {
    const outcome = await installCodexPlugin(
      {
        pluginName: record.pluginName,
        marketplacePath: record.marketplacePath,
        remoteMarketplaceName: record.remoteMarketplaceName,
      },
      codexProcess,
      validateCurrent,
    );
    if (outcome.kind !== 'answered') throw outcome.error;
  }
  const actual = await listCodexPlugins();
  if (
    !actual.marketplaces.some((entry) =>
      entry.plugins.some(
        (candidate) =>
          candidate.id === record.pluginId &&
          candidate.installed &&
          candidate.enabled,
      ),
    )
  )
    throw new Error('Codex has not restored the saved plugin.');
}

export async function listInstalledPluginRefs(): Promise<
  Extract<InstalledItemRef, { kind: 'plugin' }>[]
> {
  const owned = new Set<string>();
  const installed = await records(undefined, undefined, owned, 'plugins');
  const pending =
    (await readPreferencesFile()).pendingInstalledItemUninstalls ?? [];
  return [
    ...installed.flatMap(({ ref }) =>
      ref.kind === 'plugin' && owned.has(installedItemKey(ref)) ? [ref] : [],
    ),
    ...pending.flatMap(({ target }) =>
      target.kind === 'plugin' ? [target] : [],
    ),
  ];
}

export async function canonicalUninstallTarget(
  target: InstalledItemUninstallTarget,
): Promise<InstalledItemUninstallTarget> {
  if (target.kind !== 'plugin') return target;
  const { marketplaces } = await catalog();
  return InstalledItemUninstallTargetSchema.parse(
    canonicalInstalledItemRef(target, marketplaces),
  );
}

export async function assertInstalledCollectionAbsent(
  collectionId: string,
  context?: WorkspaceContext | null,
): Promise<void> {
  if (!/^[a-f0-9-]+$/.test(collectionId))
    throw new Error('Invalid collection id.');
  if (context) {
    if ((await readLocalCollectionSnapshot(collectionId, context)) !== null)
      throw new Error(
        'Installed item is unavailable in the current account context.',
      );
    return;
  }
  const read = await readCollectionForBackgroundInventory(collectionId);
  if (read.status !== 'missing')
    throw new Error(
      'Installed item is unavailable in the current account context.',
    );
}

export async function removeInstalledCollection(
  collectionId: string,
  context?: WorkspaceContext | null,
  validateCurrent?: () => Promise<void>,
): Promise<void> {
  if (context)
    await deleteCollectionConfigForContext(
      collectionId,
      context,
      validateCurrent,
    );
  else await deleteCollectionConfig(collectionId, undefined, validateCurrent);
}

export async function pruneInstalledItemFromCollections(
  ref: InstalledItemRef,
  context?: WorkspaceContext,
  validateCurrent?: () => Promise<void>,
): Promise<void> {
  for (const row of (context
    ? await readCollectionIndexForContext(context)
    : await readCollectionIndex()
  ).collections) {
    const file = context
      ? await readCollectionConfigForContext(row.id, context)
      : await readCollectionConfig(row.id);
    if (file && pruneInstalledItemRefs(file.collection, ref))
      await (context
        ? saveCollectionConfigForContext(file.collection, context, {
            expectedRevision: file.collection.revision,
            assertCurrent: validateCurrent,
          })
        : saveCollectionConfig(file.collection, undefined, {
            expectedRevision: file.collection.revision,
            assertCurrent: validateCurrent,
          }));
  }
}

const uninstalledByDaemon = (): Promise<never> =>
  Promise.reject(
    new Error('Installed items are uninstalled by the background service.'),
  );

const localInstalledItemService = createInstalledItemStatusService({
  selectionRules: installedItemSelectionRules,
  hostScope: () => getWorkspaceScopingContext() ?? null,
  readPreferences: readPreferencesFile,
  scopeSelections: scopePluginSelections,
  updatePreferences: updatePreferencesFile,
  list: records,
  inventoryUnavailable: (error) =>
    isMcpServerReadRefusal(error) ||
    error instanceof McpServerIndexUnreadableError,
  deviceServerIds: () => deviceServerIds,
  canonical: (ref) =>
    Promise.resolve(canonicalInstalledItemRef(ref, canonicalMarketplaces)),
  serialize: runSerializedPluginMutation,
  setClaudeEnabled: setClaudeInstalledItemEnabled,
  codexInstallConflict: codexPluginInstallConflict,
  parkCodex: uninstallCodexPlugin,
  restoreCodex,
  logError: logMainProcessError,
  async setMcpEnabled(ref, enabled, validateCurrent) {
    if (ref.kind === 'mcp-config') {
      await setRemoteControlMcpConfigEnabled(
        ref.serverId,
        ref.configId,
        enabled,
        validateCurrent,
      );
      return;
    }
    if (ref.kind !== 'account-mcp') throw new Error('Not an MCP target.');
    if (
      !accountMcpConnectionsAvailable() ||
      !(await accountMcpConnectionsEditable())
    )
      throw new Error('Account connection editing is unavailable.');
    const connection = await updateAccountMcpConnection(
      ref.connectionId,
      { enabled },
      validateCurrent,
    );
    if ((connection.enabled !== false) !== enabled)
      throw new Error(
        'The account connection did not apply the enabled state.',
      );
  },
  remove: uninstalledByDaemon,
  removeDeviceServer: uninstalledByDaemon,
  prune: uninstalledByDaemon,
  async publish(target, options) {
    try {
      if (target.kind === 'plugin' && options?.refreshed !== true)
        await refreshInstalledPluginCatalog(target.marketplaceId);
    } finally {
      notifyInstalledItemsChanged();
    }
  },
});

export const installedItemService: Omit<
  typeof localInstalledItemService,
  'uninstallCommitted' | 'finishCommitted'
> = {
  listStatus: localInstalledItemService.listStatus,
  setStatus: localInstalledItemService.setStatus,
  settleUninstall: localInstalledItemService.settleUninstall,
  uninstall: async (request, admission) => {
    const { uninstallInstalledItemOnDaemon } =
      await import('../lib/daemon-installed-item-uninstall-route');
    if (admission)
      return uninstallInstalledItemOnDaemon({
        request,
        initiator: 'agent',
        agentAdmission: {
          validateCurrent: admission.validateCurrent,
          ...(admission.requestedScope !== undefined && {
            requestedScope: admission.requestedScope,
          }),
          ...(admission.projectOwner && {
            projectOwner: admission.projectOwner,
          }),
        },
      });
    return uninstallInstalledItemOnDaemon({ request, initiator: 'main' });
  },
  finishDeviceMcpRemoval: async (serverId, recoveryId, context, admission) => {
    const { finishDeviceMcpRemovalOnDaemon } =
      await import('../lib/daemon-installed-item-uninstall-route');
    return finishDeviceMcpRemovalOnDaemon(
      serverId,
      recoveryId,
      context,
      admission,
    );
  },
};
