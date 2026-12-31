import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { withContainedFile } from '@canopy/core-runtime/node/path-safety';
import {
  CatalogSelectionUnavailableError,
  type CatalogMaterializationResolution,
  type CatalogMaterializationResolver,
} from '@canopy/core-runtime/node/catalog';
import {
  collectionEntryId,
  EXECUTION_SECRET_BINDINGS_MAX,
  mcpServerEntryId,
  pluginEntryId,
  selectionEntryIds,
  skillEntryId,
  type CatalogMaterializationItemDescriptor,
} from '@canopy/protocol/canopy-core';
import { createMarketplaceShareResolver } from '@canopy/desktop-shared/lib/marketplace-share-resolution';
import {
  STANDALONE_CHAT_PROJECT_ID,
  type ChatTabPluginSelections,
  type PreferencesData,
} from '@canopy/desktop-shared/types';
import type {
  MarketplaceInfo,
  PluginsCache,
} from '@canopy/execution-engine/types/plugins';
import type { EffectivePluginSelectionRefs } from '../plugins/plugin-resolver';
import { skillCatalogRevision } from '../skills/skill-catalog-revision';
import {
  readSkillLockSnapshot,
  type SkillLockSnapshot,
} from '../skills/skill-lock-snapshot';
import { McpConfigStateError } from '../mcp/config-repository-format';
import {
  AccountMcpConnectionsUnavailableError,
  type DescribedMcpServer,
  type describeMcpServerForMaterialization,
} from '../mcp/mcp-materialization';
import {
  pluginCatalogProviders,
  pluginCatalogRevision,
} from '../plugins/plugin-catalog-revision';
import {
  readDesktopChatSelectionLayers,
  type DesktopCatalogHostDeps,
} from './core-catalog-host';

interface DesktopMaterializationDeps extends Pick<
  DesktopCatalogHostDeps,
  | 'readPreferences'
  | 'readWorkspaceConfig'
  | 'readWorkspaceRevision'
  | 'readChatTabs'
  | 'normalizeAccountSelections'
  | 'normalizeAccountTombstones'
  | 'loadMarketplacesCacheOnly'
> {
  resolveEffectiveRefs(
    selections: ChatTabPluginSelections,
    warnings: string[],
    workspaceId: string,
    preferences: PreferencesData,
  ): Promise<EffectivePluginSelectionRefs>;
  readLockSnapshot(): Promise<SkillLockSnapshot>;
  readSkillFile(path: string, root: string): Promise<Buffer>;
  skillExists(path: string): boolean;
  resolveSkillDirectory(
    ref: SkillRef,
    warnings: string[],
  ): Promise<string | null>;
  describeMcpServer: typeof describeMcpServerForMaterialization;
}

type SkillRef = { sourceId: string; skillName: string };

const defaultDeps: DesktopMaterializationDeps = {
  readPreferences: async () =>
    (await import('../lib/preferences-store')).readPreferencesFileDetailed(),
  readWorkspaceConfig: async (workspaceId) =>
    (await import('../lib/workspace-persistence')).readWorkspaceConfigDetailed(
      workspaceId,
    ),
  readWorkspaceRevision: async (workspaceId) => {
    const { readW5Revisions } = await import('../lib/w5-commit-log-file-store');
    return (
      (await readW5Revisions([{ kind: 'workspace', workspaceId }]))[0]
        ?.revision ?? 0
    );
  },
  readChatTabs: async (workspaceId, worktreeId) =>
    (await import('../lib/chat-tabs-reader')).readChatTabsFile(
      workspaceId,
      worktreeId,
    ),
  normalizeAccountSelections: async (value) =>
    (await import('../mcp/account-catalog')).normalizeAccountMcpSelections(
      value,
    ),
  normalizeAccountTombstones: async (value) =>
    (await import('../mcp/account-catalog')).normalizeAccountMcpTombstones(
      value,
    ),
  loadMarketplacesCacheOnly: async () =>
    (await import('../plugins/plugin-service')).loadMarketplacesCacheOnly(),
  resolveEffectiveRefs: async (
    selections,
    warnings,
    workspaceId,
    preferences,
  ) =>
    (
      await import('../plugins/plugin-resolver')
    ).resolveEffectivePluginSelectionRefs(
      selections,
      warnings,
      workspaceId,
      preferences,
    ),
  readLockSnapshot: () => readSkillLockSnapshot(),
  readSkillFile: (path, root) =>
    withContainedFile(root, path, (handle) => handle.readFile()),
  skillExists: (path) => existsSync(path),
  resolveSkillDirectory: async (ref, warnings) =>
    (await import('../plugins/plugin-resolver')).resolveSelectedSkillDirectory(
      ref,
      warnings,
    ),
  describeMcpServer: async (ref) =>
    (
      await import('../mcp/mcp-materialization')
    ).describeMcpServerForMaterialization(ref),
};

async function cachedMarketplaces(
  deps: DesktopMaterializationDeps,
): Promise<MarketplaceInfo[]> {
  let cache: Awaited<ReturnType<typeof deps.loadMarketplacesCacheOnly>>;
  try {
    cache = await deps.loadMarketplacesCacheOnly();
  } catch (error) {
    throw new CatalogSelectionUnavailableError(error);
  }
  if (!cache.success || !cache.data)
    throw new CatalogSelectionUnavailableError();
  const data: PluginsCache = cache.data;
  return data.marketplaces;
}

export function createDesktopMaterializationResolver(): CatalogMaterializationResolver {
  const deps = defaultDeps;
  return {
    resolve: async (scope): Promise<CatalogMaterializationResolution> => {
      const { read, effective, preferences } =
        await readDesktopChatSelectionLayers(deps, scope);
      const skillWorkspace =
        scope.workspaceId === STANDALONE_CHAT_PROJECT_ID
          ? (
              await import('../lib/cowork-migration-map')
            ).resolveCoworkWorkspaceId(scope.worktreeId)
          : scope.workspaceId;
      const warnings: string[] = [];
      let refs: EffectivePluginSelectionRefs;
      try {
        refs = await deps.resolveEffectiveRefs(
          effective,
          warnings,
          skillWorkspace,
          preferences,
        );
      } catch (error) {
        throw new CatalogSelectionUnavailableError(error);
      }
      const marketplaces =
        refs.pluginRefs.length > 0 ? await cachedMarketplaces(deps) : [];
      const resolver = createMarketplaceShareResolver(
        marketplaces,
        (plugin) => plugin.displayName ?? plugin.name,
      );
      const items: CatalogMaterializationItemDescriptor[] = [];
      const unavailable: CatalogMaterializationResolution['unavailable'] = [];
      for (const ref of refs.pluginRefs) {
        const entryId = pluginEntryId(ref);
        const found = resolver.findPlugin(ref.marketplaceId, ref.pluginName);
        if (found.status !== 'resolved') {
          unavailable.push({ entryId, reason: 'missing' });
          continue;
        }
        const { plugin, marketplace } = found.match;
        const providers = pluginCatalogProviders(plugin);
        if (providers.length === 0) {
          unavailable.push({ entryId, reason: 'incompatible' });
          continue;
        }
        items.push({
          kind: 'plugin',
          entryId,
          marketplaceId: ref.marketplaceId,
          pluginName: ref.pluginName,
          providers,
          pluginRevision: pluginCatalogRevision(plugin, marketplace),
        });
      }
      const lock = await deps.readLockSnapshot();
      for (const ref of refs.skillRefs) {
        const entryId = skillEntryId(ref);
        const dir = await deps.resolveSkillDirectory(ref, warnings);
        if (dir === null) {
          unavailable.push({ entryId, reason: 'missing' });
          continue;
        }
        const skillMdPath = join(dir, 'SKILL.md');
        if (!deps.skillExists(skillMdPath)) {
          warnings.push(
            `Skill "${ref.skillName}" (source: ${ref.sourceId}) not found, skipping.`,
          );
          unavailable.push({ entryId, reason: 'missing' });
          continue;
        }
        const skillRevision = await skillCatalogRevision(
          ref,
          skillMdPath,
          lock,
          (path) => deps.readSkillFile(path, dir),
        );
        if (skillRevision === null) {
          unavailable.push({ entryId, reason: 'missing' });
          continue;
        }
        items.push({
          kind: 'skill',
          entryId,
          sourceId: ref.sourceId,
          skillName: ref.skillName,
          skillRevision,
        });
      }
      const candidates: DescribedMcpServer[] = [];
      for (const ref of refs.mcpServerRefs) {
        let described: DescribedMcpServer | null;
        const entryId = mcpServerEntryId(ref);
        try {
          described = await deps.describeMcpServer(ref);
        } catch (error) {
          if (error instanceof McpConfigStateError)
            throw new CatalogSelectionUnavailableError(error);
          if (error instanceof AccountMcpConnectionsUnavailableError) {
            unavailable.push({ entryId, reason: 'missing' });
            warnings.push(
              `Account MCP connections could not be read, so "${ref.serverId}" was left out.`,
            );
            continue;
          }
          throw error;
        }
        if (described === null)
          unavailable.push({ entryId, reason: 'missing' });
        else if (!described.enabled)
          unavailable.push({ entryId, reason: 'disabled' });
        else if (described.unusableReason !== undefined) {
          unavailable.push({ entryId, reason: 'missing' });
          warnings.push(
            `Account MCP server "${described.displayName}" skipped: ${described.unusableReason}`,
          );
        } else candidates.push(described);
      }
      let secretCount = 0;
      let full = false;
      for (const described of candidates.sort((a, b) =>
        a.descriptor.entryId < b.descriptor.entryId
          ? -1
          : a.descriptor.entryId > b.descriptor.entryId
            ? 1
            : 0,
      )) {
        const needed = described.descriptor.secretRefs.length;
        if (
          needed > 0 &&
          (full || secretCount + needed > EXECUTION_SECRET_BINDINGS_MAX)
        ) {
          full = true;
          unavailable.push({
            entryId: described.descriptor.entryId,
            reason: 'incompatible',
          });
          warnings.push(
            `MCP server "${described.displayName}" needs more secrets than one chat can receive, so it was left out.`,
          );
          continue;
        }
        secretCount += needed;
        items.push(described.descriptor);
      }
      for (const ref of refs.disabledRefs) {
        const entryId =
          ref.kind === 'plugin'
            ? pluginEntryId(ref)
            : ref.kind === 'skill'
              ? skillEntryId(ref)
              : ref.kind === 'mcp-config'
                ? mcpServerEntryId(ref)
                : ref.kind === 'collection'
                  ? collectionEntryId(ref.collectionId)
                  : null;
        if (entryId !== null) unavailable.push({ entryId, reason: 'disabled' });
      }
      if (refs.pluginRefs.length > 0) await cachedMarketplaces(deps);
      return {
        selection: {
          revision: read.revision,
          selectedItemIds: selectionEntryIds(read.selections),
        },
        items,
        deferred: [],
        unavailable,
        warnings,
      };
    },
  };
}
