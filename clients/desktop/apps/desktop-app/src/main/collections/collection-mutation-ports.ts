import type {
  MarketplaceInfo,
  PluginInfo,
  PluginsCache,
} from '@canopy/execution-engine/types/plugins';
import { createHash } from 'node:crypto';
import type {
  CollectionSkillRef,
  SharedCollectionDocument,
} from '@canopy/protocol/collections';
import { validateSharedCollectionDocument } from '@canopy/protocol/collections';
import {
  getShareablePluginRefKey,
  normalizePinnedShareablePluginRef,
  type PinnedShareablePluginRef,
} from '@canopy/protocol/plugins';
import {
  equivalentShareablePluginRefKeys,
  pluginShareableRefKeys,
  sharedPluginMatches,
} from '@canopy/execution-engine/plugin-refs';
import {
  readLocalCollectionSnapshot,
  saveCollectionConfig,
} from './collection-store';
import {
  resourceContextSnapshot,
  assertResourceContextSnapshot,
} from '../lib/resource-context';
import { getPublicCollectionShareSnapshot } from '../canopy-cloud/public-share-client';
import {
  getSharedCollection,
  getCollectionPackage,
  getPublicCollectionPackage,
  getCollectionPackageBlob,
  getPublicCollectionPackageBlob,
} from './canopy-server-client';
import {
  installSubjectCapabilityPackage,
  MaterializationCheckTimeoutError,
} from '../skills/skill-package-install';
import { runSkillMutation } from '../skills/skill-mutations';
import {
  installSkills,
  loadSkills,
  writeRawSkillForContext,
} from '../skills/skill-service';
import { loadMarketplaces } from '../plugins/plugin-service';
import {
  addRemoteControlMarketplace,
  installRemoteControlBuiltInPlugin,
  installRemoteControlExternalPlugin,
} from '../services/plugin-catalog-service';
import { skillContextSnapshot } from '../skills/resource-lanes';
import type { PipelinePackageResource } from '@canopy/protocol/pipelines';
import {
  CollectionUpdateError,
  type CollectionMutationPorts,
  type CollectionPluginResource,
  type CollectionUpdateSnapshot,
} from './collection-mutations';

function sha256(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

const INVALID_PLUGIN_PIN =
  'The shared Collection names a plugin version that is not valid.';

/**
 * CAN-10141 rule P1: a public Collection snapshot read as plugin reader 2.
 * The validator drops `revision`, so each validated `claude_plugin` member
 * takes the commit its own raw item (same index) names. A pin that doesn't
 * read as a pinned GitHub plugin ref, names another plugin than its member,
 * or disagrees with another pin for the same plugin refuses the update.
 */
export function pinnedSnapshotDocument(raw: unknown): SharedCollectionDocument {
  const document = validateSharedCollectionDocument(raw);
  const rawItems: unknown[] =
    typeof raw === 'object' &&
    raw !== null &&
    'items' in raw &&
    Array.isArray(raw.items)
      ? raw.items
      : [];
  const pins = new Map<string, string>();
  const items = document.items.map((item, index) => {
    const rawItem = rawItems[index];
    if (
      typeof rawItem !== 'object' ||
      rawItem === null ||
      !('revision' in rawItem) ||
      rawItem.revision === undefined
    )
      return item;
    // A pin is never dropped: only a GitHub `claude_plugin` member may carry
    // one, and any other member that does refuses the update.
    let pinned: PinnedShareablePluginRef;
    try {
      pinned = normalizePinnedShareablePluginRef(rawItem);
    } catch {
      throw new CollectionUpdateError('conflict', INVALID_PLUGIN_PIN);
    }
    if (
      item.type !== 'claude_plugin' ||
      pinned.type !== 'claude_plugin' ||
      pinned.revision === undefined
    )
      throw new CollectionUpdateError('conflict', INVALID_PLUGIN_PIN);
    const { revision, ...ref } = pinned;
    const key = getShareablePluginRefKey(ref);
    const earlier = pins.get(key);
    if (
      key !== getShareablePluginRefKey(item) ||
      (earlier !== undefined && earlier !== revision)
    )
      throw new CollectionUpdateError('conflict', INVALID_PLUGIN_PIN);
    pins.set(key, revision);
    return { ...item, revision };
  });
  return { ...document, items };
}

export const collectionMutationPorts: CollectionMutationPorts = {
  captureContext: resourceContextSnapshot,
  assertContext: assertResourceContextSnapshot,
  read: async (id) =>
    (await readLocalCollectionSnapshot(id))?.collection ?? null,
  save: (input, guard) => saveCollectionConfig(input, undefined, guard),
  live: async (source): Promise<CollectionUpdateSnapshot> => {
    // CAN-10141: a public link is read as plugin reader 2, because `resolve`
    // installs each pinned member at its commit (rule P2). The scoped detail
    // serves no pins.
    const detail = source.fromPublicShare
      ? await getPublicCollectionShareSnapshot(source.remoteId, undefined, {
          readPluginPins: true,
        })
      : await getSharedCollection(source.remoteId);
    // The scoped endpoint includes the exact hash-covered bytes. Prefer those
    // over any independently claimed parsed projection.
    const collection =
      'rawCollection' in detail
        ? validateSharedCollectionDocument(JSON.parse(detail.rawCollection))
        : pinnedSnapshotDocument(detail.collection);
    if (
      'rawCollection' in detail &&
      sha256(detail.rawCollection) !== detail.contentHash
    )
      throw new CollectionUpdateError(
        'conflict',
        'The Collection snapshot does not match its hash.',
      );
    for (const skill of detail.customSkills) {
      if (sha256(skill.rawSkill) !== skill.contentHash)
        throw new CollectionUpdateError(
          'conflict',
          'A custom skill snapshot does not match its hash.',
        );
    }
    return {
      contentHash: detail.contentHash,
      collection,
      customSkills: detail.customSkills,
      ...(detail.package
        ? {
            package: {
              version: detail.package.version,
              digest: detail.package.digest,
            },
          }
        : {}),
    };
  },
  resolve: async (item, snapshot, source, assertCurrent) => {
    if (item.type === 'custom_skill') {
      const skill = snapshot.customSkills.find(
        (candidate) =>
          candidate.id === item.skillId &&
          candidate.contentHash === item.contentHash,
      );
      if (!skill)
        throw new Error(
          'The custom skill is missing from the authorized Collection snapshot.',
        );
      await assertCurrent();
      const imported = await writeRawSkillForContext({
        skillName: skill.name,
        rawSkill: skill.rawSkill,
        inCollection: true,
        ...(source.fromPublicShare
          ? {
              publicShare: {
                externalId: skill.id,
                contentHash: skill.contentHash,
                collection: {
                  externalId: source.remoteId,
                  contentHash: snapshot.contentHash,
                },
              },
            }
          : { sourceRemoteId: skill.id }),
      });
      // Context-aware imports re-read the source. Refuse to advance this
      // Collection snapshot if the skill changed independently during import.
      const { readRawSkill } = await import('../skills/skill-service');
      if (sha256(await readRawSkill(imported.skillId)) !== item.contentHash)
        throw new CollectionUpdateError(
          'conflict',
          'The custom skill changed during import.',
        );
      return { sourceId: 'custom:app', skillName: imported.skillName };
    }
    if (item.type === 'skill') {
      const key = getShareablePluginRefKey(item);
      const find = (): NonNullable<ReturnType<typeof loadSkills>['data']> => {
        const inventory = loadSkills();
        if (!inventory.success || !inventory.data)
          throw new Error('Could not read the installed skills.');
        return inventory.data.filter(
          (skill) =>
            skill.shareableSource &&
            getShareablePluginRefKey({
              type: 'skill',
              source: skill.shareableSource,
              skill_name: skill.name,
            }) === key,
        );
      };
      let matches = find();
      // A collection update changes membership, not the content of an already
      // installed GitHub skill. Keep its canonical ref and local edits intact.
      if (matches.length === 0 && item.source.type === 'github') {
        await assertCurrent();
        const installed = await installSkills(item.source.repo, [
          item.skill_name,
        ]);
        if (!installed.success)
          throw new Error(installed.error ?? 'Skill installation failed.');
        matches = find();
      }
      if (matches.length !== 1)
        throw new Error('The exact skill reference could not be resolved.');
      const skill = matches[0];
      return { sourceId: skill.sourceId, skillName: skill.name };
    }
    const readCatalog = async (): Promise<PluginsCache> => {
      const result = await loadMarketplaces();
      if (!result.success || !result.data)
        throw new Error('Could not read the plugin catalog.');
      return result.data;
    };
    let catalog = await readCatalog();
    // As listed, or by its own name, as an older Collection named it
    // (CAN-10001).
    const find = (): Array<{
      marketplace: MarketplaceInfo;
      plugin: PluginInfo;
    }> =>
      sharedPluginMatches(
        equivalentShareablePluginRefKeys(item),
        catalog.marketplaces.flatMap((marketplace) =>
          marketplace.plugins.map((plugin) => ({ marketplace, plugin })),
        ),
        ({ marketplace, plugin }) =>
          pluginShareableRefKeys(plugin, marketplace),
      );
    let matches = find();
    if (matches.length === 0 && item.marketplace.type === 'github') {
      await assertCurrent();
      await addRemoteControlMarketplace(item.marketplace.repo);
      catalog = await readCatalog();
      matches = find();
    }
    if (matches.length !== 1)
      throw new Error('The exact plugin reference could not be resolved.');
    const { marketplace, plugin } = matches[0];
    // CAN-10141 rule P2: a pinned member never takes the listing's head. It
    // goes through the share's own install, as the deep link's does: a usable
    // copy the person has is kept, a download takes exactly the pinned commit,
    // and a copy only the marketplace hosts is refused.
    if (
      item.type === 'claude_plugin' &&
      item.revision !== undefined &&
      !marketplace.builtIn &&
      marketplace.sourceType !== 'codex'
    ) {
      const { installSharedPluginForCaller } =
        await import('../plugins/plugin-handlers');
      await assertCurrent();
      const result = await installSharedPluginForCaller(
        {
          type: item.type,
          marketplace: item.marketplace,
          plugin_name: item.plugin_name,
          revision: item.revision,
        },
        {
          marketplaceId: marketplace.id,
          pluginName: plugin.name,
          sourceUrl: plugin.externalSource?.url ?? '',
        },
      );
      if (!result.success)
        throw new CollectionUpdateError(
          'execution_failed',
          result.error ?? "This plugin isn't installed.",
        );
      // A fresh install renames the listing row (CAN-10032).
      catalog = await readCatalog();
      const installed = find();
      return installed.length === 1
        ? {
            marketplaceId: installed[0].marketplace.id,
            pluginName: installed[0].plugin.name,
          }
        : { marketplaceId: marketplace.id, pluginName: plugin.name };
    }
    if (marketplace.builtIn || marketplace.sourceType === 'codex') {
      const providers =
        item.type === 'codex_plugin' ? ['codex' as const] : ['claude' as const];
      await assertCurrent();
      await installRemoteControlBuiltInPlugin(
        marketplace.id,
        plugin.name,
        providers,
      );
    } else if (plugin.externalSource || plugin.facets.claude?.externalSource) {
      await assertCurrent();
      await installRemoteControlExternalPlugin(marketplace.id, plugin.name);
      // A fresh install renames the listing row to the plugin's own name;
      // Collection members name the installed row (CAN-10032).
      catalog = await readCatalog();
      const installed = find();
      if (installed.length === 1)
        return {
          marketplaceId: installed[0].marketplace.id,
          pluginName: installed[0].plugin.name,
        };
    }
    return { marketplaceId: marketplace.id, pluginName: plugin.name };
  },
  installPackage: async (snapshot, initial, assertCurrent) => {
    const source = initial.sharedSource;
    const ref = snapshot.package;
    if (!source || !ref)
      throw new Error('A package and Collection source are required.');
    await assertCurrent();
    const download = source.fromPublicShare
      ? await getPublicCollectionPackage(source.remoteId, ref.digest)
      : await getCollectionPackage(source.remoteId, ref.digest);
    // The digest from the authorized snapshot pins the package. As on the
    // first install (`collection-handlers.ts`), its pipelineContentHash covers
    // the bytes submitted at share time, not the share's canonical document,
    // so it is not compared with the share's content hash (CAN-10141).
    if (download.digest !== ref.digest)
      throw new CollectionUpdateError(
        'conflict',
        'The Collection package does not match the authorized snapshot.',
      );
    const { resolveCollectionMcpRequirements } =
      await import('./collection-handlers');
    const { getMcpServerStatusByCatalogId } =
      await import('../mcp/connection-status');
    // Only exact server/catalog identities can drive membership replacement.
    // The name heuristic remains available for readiness warnings elsewhere.
    const mcp = await resolveCollectionMcpRequirements(
      download.manifest.environmentRequirements,
      {
        byCatalogId: getMcpServerStatusByCatalogId,
        byName: () => Promise.resolve(null),
      },
    );
    if (mcp.unmetRequirements.length)
      throw new Error('A Collection MCP requirement could not be resolved.');
    await assertCurrent();
    const packageContext = await skillContextSnapshot();
    await assertCurrent();
    const installed = await installSubjectCapabilityPackage({
      owner: { kind: 'collection', localId: initial.id },
      originExternalId: source.remoteId,
      packageRef: ref,
      download,
      skillContext: { snapshot: packageContext },
      fetchBlob: async (hash) => {
        await assertCurrent();
        return source.fromPublicShare
          ? getPublicCollectionPackageBlob(source.remoteId, ref.digest, hash)
          : getCollectionPackageBlob(source.remoteId, ref.digest, hash);
      },
      checkBeforeMaterialization: assertCurrent,
      serializeMaterialization: runSkillMutation,
    }).catch((error: unknown) => {
      if (error instanceof MaterializationCheckTimeoutError)
        throw new CollectionUpdateError('conflict', error.message);
      throw error;
    });
    const customSkills = new Map<string, CollectionSkillRef>();
    for (const item of snapshot.collection.items) {
      if (item.type !== 'custom_skill') continue;
      const resourceIds = new Set(
        download.manifest.resources
          .filter((resource) =>
            resource.trees.some((tree) =>
              tree.entries.some(
                (entry) =>
                  entry.path === 'SKILL.md' &&
                  entry.sha256 === item.contentHash,
              ),
            ),
          )
          .map((resource) => resource.id),
      );
      const matches = installed.installedSkills.filter((skill) =>
        resourceIds.has(skill.resourceId),
      );
      const localNames = Array.from(
        new Set(matches.map((skill) => skill.localName)),
      );
      if (localNames.length !== 1)
        throw new Error(
          'A custom skill has no unambiguous package resource mapping.',
        );
      customSkills.set(item.skillId, {
        sourceId: 'custom:app',
        skillName: localNames[0],
      });
    }
    return {
      customSkills,
      skills: installed.installedSkills.map((skill) => ({
        sourceId: 'custom:app',
        skillName: skill.localName,
      })),
      mcpServers: mcp.mcpServerRefs,
      uninstalledResourceLabels: installed.uninstalledResourceLabels,
      pluginResources: pluginResourcesOf(
        download.manifest.resources,
        installed.uninstalledResourceLabels,
      ),
      keptLocalFiles: installed.keptLocalFiles,
    };
  },
  pluginsProvide: async (plugins, resources) => {
    const result = await loadMarketplaces();
    if (!result.success || !result.data)
      throw new Error('Could not read the plugin catalog.');
    const rows = result.data.marketplaces.flatMap((marketplace) =>
      marketplace.plugins.flatMap((plugin) =>
        plugins.some(
          (ref) =>
            ref.marketplaceId === marketplace.id &&
            ref.pluginName === plugin.name,
        )
          ? [plugin]
          : [],
      ),
    );
    const byLabel = new Map<string, boolean>();
    for (const resource of resources)
      byLabel.set(
        resource.label,
        (byLabel.get(resource.label) ?? true) &&
          rows.some(
            (plugin) =>
              plugin.name === resource.pluginName &&
              pluginListedLabels(plugin).has(resource.label),
          ),
      );
    return new Set(
      Array.from(byLabel).flatMap(([label, listed]) => (listed ? [label] : [])),
    );
  },
};

const PLUGIN_RESOURCE_KINDS: Partial<
  Record<PipelinePackageResource['kind'], CollectionPluginResource['kind']>
> = { plugin_skill: 'skills', plugin_command: 'commands' };

/**
 * CAN-10146 R4: of the labels a package skipped, those only a plugin's own
 * skills or commands carry. A label any other resource also carries (a
 * repo-local command, an agent, a pipeline) isn't returned, so it stays.
 */
function pluginResourcesOf(
  resources: readonly PipelinePackageResource[],
  labels: readonly string[],
): CollectionPluginResource[] {
  return labels.flatMap((label) => {
    const items: CollectionPluginResource[] = [];
    for (const resource of resources) {
      if (
        resource.kind === 'standalone_skill' ||
        resource.displayName !== label
      )
        continue;
      const kind = PLUGIN_RESOURCE_KINDS[resource.kind];
      const ref = resource.installedItemRef;
      if (kind === undefined || ref?.kind !== 'plugin') return [];
      items.push({
        label,
        kind,
        pluginName: ref.pluginName,
      });
    }
    return items;
  });
}

/**
 * The names the invocable inventory gives what an installed plugin lists
 * (`invocable-inventory-data-root.ts`, `addClaudeLikePluginEntries` and
 * `addCodexPluginEntries`): `/<plugin>:<skill>` and `/<command>` for Claude,
 * `$<name>:<skill>` for Codex, native or converted from the Claude copy.
 * Converted Codex commands take generated names and aren't matched, so their
 * label stays. Plugins are matched by name: the resource's marketplace id is
 * the publisher's own.
 */
function pluginListedLabels(plugin: PluginInfo): Set<string> {
  const labels = new Set<string>();
  const claude = plugin.facets.claude;
  if (plugin.providerSupport.claude === 'native' && claude?.details) {
    for (const skill of claude.details.skills)
      if (skill.userInvocable !== false)
        labels.add(`/${plugin.name}:${skill.name}`);
    for (const command of claude.details.commands)
      labels.add(`/${command.name}`);
  }
  if (plugin.providerSupport.codex === 'none') return labels;
  const codex = plugin.facets.codex;
  const listing = codex?.details
    ? { facet: codex, skills: codex.details.skills }
    : plugin.codexCompatDisabled !== true && claude?.details
      ? {
          facet: plugin.facets.codexCompatibility ?? claude,
          skills: claude.details.skills,
        }
      : undefined;
  for (const skill of listing?.skills ?? [])
    labels.add(`$${listing?.facet.name || plugin.name}:${skill.name}`);
  return labels;
}
