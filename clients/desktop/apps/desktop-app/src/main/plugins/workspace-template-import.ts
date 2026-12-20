import {
  getShareablePluginRefKey,
  type PipelinePackageSummary,
  type PinnedShareablePluginRef,
  type ShareablePluginRef,
  type SharedWorkspaceTemplateDocument,
} from '@canopy/protocol';
import { parseShareableGitHubSource } from '@canopy/execution-engine/plugin-refs';
import { SHARED_PLUGIN_PIN_UNAVAILABLE } from '@canopy/desktop-shared/lib/shared-import/port';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import {
  addMarketplace,
  installPlugin,
  recordSharedPluginRefs,
} from './plugin-service';
import {
  hasOwnPluginCopy,
  hostedPluginFilesMissing,
  installPluginForPrincipal,
  storedPluginSourceUrl,
  strictSourceRefused,
} from './remote-install-source-gate';
import { REVIEWED_REVISION_UNAVAILABLE_MESSAGE } from './git-subdir-source';
import { matchSharedImportRefs } from './shareable-plugin-resolution';
import { listedPluginName, sharedPluginRow } from './shared-plugin-identity';
import { installSkillsReporting, writeRawSkill } from '../skills/skill-service';
import { CUSTOM_SOURCE_ID } from '../skills/paths';
import { installSubjectCapabilityPackage } from '../skills/skill-package-install';
import {
  getPublicBlueprintPackage,
  getPublicBlueprintPackageBlob,
} from '../canopy-cloud/workspace-template-client';
import {
  mcpServerStatusLookups,
  type McpServerStatusLookups,
} from '../mcp/connection-status';
import type { PipelinePackageEnvironmentRequirement } from '@canopy/protocol/pipelines';
import type { McpServerStatusEntry } from '@canopy/execution-engine/types/mcp-servers';

export interface WorkspaceTemplateImportDependencies {
  prepareRefs(refs: readonly PinnedShareablePluginRef[]): Promise<unknown>;
  matchRefs: typeof matchSharedImportRefs;
  writeCustomSkill(input: { skillName: string; rawSkill: string }):
    | {
        skillName: string;
      }
    | Promise<{
        skillName: string;
      }>;
}

export interface ResolvedDesktopWorkspaceTemplate {
  selections: ChatTabPluginSelections;
  unresolvedRefs: string[];
}

interface TemplatePackageInstallDependencies {
  getPackage: typeof getPublicBlueprintPackage;
  getBlob: typeof getPublicBlueprintPackageBlob;
  installPackage: typeof installSubjectCapabilityPackage;
  getMcpByCatalogId(catalogId: string): Promise<McpServerStatusEntry | null>;
  getMcpByName(name: string): Promise<McpServerStatusEntry | null>;
}

function defaultTemplatePackageInstallDependencies(): TemplatePackageInstallDependencies {
  // One device index for the whole batch, read only once a package names an
  // MCP server.
  let lookups: McpServerStatusLookups | undefined;
  const mcp = (): McpServerStatusLookups =>
    (lookups ??= mcpServerStatusLookups());
  return {
    getPackage: getPublicBlueprintPackage,
    getBlob: getPublicBlueprintPackageBlob,
    installPackage: installSubjectCapabilityPackage,
    getMcpByCatalogId: (catalogId) => mcp().byCatalogId(catalogId),
    getMcpByName: (name) => mcp().byName(name),
  };
}

export async function installDesktopWorkspaceTemplateCapabilityPackages(
  input: {
    projectId: string;
    externalId: string;
    contentHash: string;
    package?: PipelinePackageSummary;
    skillPackages?: Array<{
      clientKey: string;
      package: PipelinePackageSummary;
    }>;
  },
  dependencies: TemplatePackageInstallDependencies = defaultTemplatePackageInstallDependencies(),
): Promise<{
  skillRefs: Array<{ sourceId: string; skillName: string }>;
  mcpServerRefs: Array<{ serverId: string; configId: string }>;
  unmetRequirements: PipelinePackageEnvironmentRequirement[];
}> {
  const packages = [
    ...(input.package ? [{ package: input.package }] : []),
    ...(input.skillPackages ?? []),
  ];
  const installed = new Map<string, { sourceId: string; skillName: string }>();
  const mcpServerRefs = new Map<
    string,
    { serverId: string; configId: string }
  >();
  const unmetRequirements = new Map<
    string,
    PipelinePackageEnvironmentRequirement
  >();
  for (const item of packages) {
    const clientKey = 'clientKey' in item ? item.clientKey : undefined;
    const download = await dependencies.getPackage(
      input.externalId,
      item.package.digest,
      clientKey,
    );
    // Before this package's install, so a refused read writes nothing for it.
    for (const requirement of download.manifest.environmentRequirements) {
      if (requirement.kind !== 'mcp') continue;
      const status =
        (await dependencies.getMcpByCatalogId(requirement.displayName)) ??
        (await dependencies.getMcpByName(requirement.displayName));
      const config = status?.configs[0];
      if (!status || !config) {
        unmetRequirements.set(requirement.id, requirement);
        continue;
      }
      mcpServerRefs.set(`${status.serverId}/${config.configId}`, {
        serverId: status.serverId,
        configId: config.configId,
      });
    }
    const result = await dependencies.installPackage({
      owner: { kind: 'blueprint', localId: input.projectId },
      originExternalId: input.externalId,
      packageRef: {
        version: item.package.version,
        digest: item.package.digest,
      },
      download,
      fetchBlob: (sha256) =>
        dependencies.getBlob(
          input.externalId,
          item.package.digest,
          sha256,
          clientKey,
        ),
      localContentHash: input.contentHash,
    });
    for (const skill of result.installedSkills) {
      installed.set(skill.localName, {
        sourceId: CUSTOM_SOURCE_ID,
        skillName: skill.localName,
      });
    }
  }
  return {
    skillRefs: Array.from(installed.values()),
    mcpServerRefs: Array.from(mcpServerRefs.values()),
    unmetRequirements: Array.from(unmetRequirements.values()),
  };
}

export async function resolveDesktopWorkspaceTemplate(
  document: SharedWorkspaceTemplateDocument,
  dependencies: WorkspaceTemplateImportDependencies = defaultWorkspaceTemplateImportDependencies,
): Promise<ResolvedDesktopWorkspaceTemplate> {
  const refs = new Map(
    document.plugins.map((ref) => [getShareablePluginRefKey(ref), ref]),
  );
  const uniqueRefs = Array.from(refs.values());
  await dependencies.prepareRefs(uniqueRefs);
  // CAN-10044 rule W5 (slice 4a P1): a pinned plugin is matched only to a
  // copy here, never from the listing.
  const matches = await dependencies.matchRefs(uniqueRefs, {
    pinnedKeys: pinnedRefKeys(uniqueRefs),
  });
  const skillRefs = new Map<string, { sourceId: string; skillName: string }>();
  const pluginRefs = new Map<
    string,
    { marketplaceId: string; pluginName: string }
  >();
  const unresolvedRefs: string[] = [];
  for (const match of matches) {
    if (match.matchState === 'unmatched') {
      unresolvedRefs.push(getShareablePluginRefKey(match.ref));
    } else if (match.selection.kind === 'skill') {
      skillRefs.set(match.catalogKey, {
        sourceId: match.selection.sourceId,
        skillName: match.selection.skillName,
      });
    } else {
      pluginRefs.set(match.catalogKey, {
        marketplaceId: match.selection.marketplaceId,
        pluginName: match.selection.pluginName,
      });
    }
  }
  const customSkills = new Map<string, string>();
  for (const customSkill of document.customSkills) {
    if (customSkills.has(customSkill.clientKey)) continue;
    const written = await dependencies.writeCustomSkill({
      skillName: customSkill.name,
      rawSkill: customSkill.rawSkill,
    });
    customSkills.set(customSkill.clientKey, written.skillName);
    skillRefs.set(`${CUSTOM_SOURCE_ID}/${written.skillName}`, {
      sourceId: CUSTOM_SOURCE_ID,
      skillName: written.skillName,
    });
  }
  return {
    selections: {
      collectionIds: [],
      skillRefs: Array.from(skillRefs.values()),
      pluginRefs: Array.from(pluginRefs.values()),
      mcpServerRefs: [...(document.mcpServerRefs ?? [])],
    },
    unresolvedRefs,
  };
}

/** The installers, narrowed to what this reads. */
interface WorkspaceTemplateRefPreparationDependencies {
  addMarketplace(repo: string): Promise<{
    readonly success: boolean;
    readonly data?: {
      readonly marketplace: {
        readonly id: string;
        readonly plugins: ReadonlyArray<
          { readonly name: string } & Parameters<
            typeof hostedPluginFilesMissing
          >[0]
        >;
      };
    };
  }>;
  /** `revision`: the commit a shared Bot pinned (CAN-9546), or none. */
  installPlugin(
    marketplaceId: string,
    pluginName: string,
    sourceUrl: string,
    revision: string | undefined,
  ): Promise<{ readonly success: boolean; readonly error?: string }>;
  installSkills: typeof installSkillsReporting;
  recordShared: typeof recordSharedPluginRefs;
}

/** Why a shared ref did not install. Fixed codes, never remote text. */
export type SharedRefInstallFailure =
  | 'occupied'
  | 'not_found'
  | 'ambiguous'
  | 'not_offered'
  | 'install_failed'
  | 'unsupported_source'
  | 'revision_unavailable';

/** What one shared ref's install came to (CAN-9774, Rule O1). */
export type SharedRefInstallOutcome =
  | { readonly key: string; readonly outcome: 'installed' | 'kept' }
  | {
      readonly key: string;
      readonly outcome: 'failed';
      readonly reason: SharedRefInstallFailure;
    };

/** A skill install error, after every repository was tried, with outcomes. */
export class SharedRefInstallError extends Error {
  constructor(
    message: string,
    readonly outcomes: readonly SharedRefInstallOutcome[],
  ) {
    super(message);
    this.name = 'SharedRefInstallError';
  }
}

const failed = (
  ref: ShareablePluginRef,
  reason: SharedRefInstallFailure,
): SharedRefInstallOutcome => ({
  key: getShareablePluginRefKey(ref),
  outcome: 'failed',
  reason,
});

/**
 * Installs shared skill and plugin refs from their GitHub repositories and
 * reports one outcome per ref (CAN-9774). Rule M1: a repository is added as
 * a marketplace only when its refs include a plugin; a skill-only group
 * never registers one. With `keepExistingSkills`, a skill whose folder is
 * taken is kept, never replaced (Rule K1). Rejects with the first skill
 * install error once every repository was tried, as callers expect; the
 * `SharedRefInstallError` still carries every ref's outcome. Rejects before
 * installing anything when the refs can't be recorded as shared (CAN-9968).
 */
export async function prepareDesktopWorkspaceTemplateRefs(
  refs: readonly PinnedShareablePluginRef[],
  dependencies: WorkspaceTemplateRefPreparationDependencies = {
    addMarketplace: (repo) => addMarketplace(repo),
    // Someone else's refs choose the marketplace, and its manifest the
    // address, so the strict source rule applies (CAN-9924): also, some
    // callers are reachable over Remote Control. `sourceUrl` is the row's own.
    installPlugin: async (marketplaceId, pluginName, sourceUrl, revision) => {
      const { installImportedPlugin } = await import('./plugin-import-install');
      const request = {
        marketplaceId,
        pluginName,
        sourceUrl,
        remote: true,
        revision,
      };
      return installImportedPlugin(request, () =>
        installPluginForPrincipal(request, installPlugin, () =>
          Promise.resolve(sourceUrl),
        ),
      );
    },
    installSkills: installSkillsReporting,
    recordShared: recordSharedPluginRefs,
  },
  {
    keepExistingSkills = false,
  }: { readonly keepExistingSkills?: boolean } = {},
): Promise<SharedRefInstallOutcome[]> {
  await dependencies.recordShared(refs);
  const outcomes = new Map<string, SharedRefInstallOutcome>();
  let skillError: string | null = null;
  const repositories = new Map<
    string,
    { repo: string; refs: PinnedShareablePluginRef[] }
  >();
  for (const ref of refs) {
    const source = ref.type === 'skill' ? ref.source : ref.marketplace;
    // Someone else's ref, checked so far only for its "a/b" shape, which an
    // SSH address or a local path can have too. Only a GitHub repository is
    // ever added or downloaded (CAN-9924).
    if (
      source.type !== 'github' ||
      parseShareableGitHubSource(source.repo) === undefined
    ) {
      outcomes.set(
        getShareablePluginRefKey(ref),
        failed(ref, 'unsupported_source'),
      );
      continue;
    }
    const key = source.repo.trim().toLowerCase();
    const group = repositories.get(key) ?? { repo: source.repo, refs: [] };
    group.refs.push(ref);
    repositories.set(key, group);
  }

  for (const { repo, refs: repositoryRefs } of Array.from(
    repositories.values(),
  )) {
    // One install per ref key: keys that differ only in case are one skill.
    const skillRefs = Array.from(
      new Map(
        repositoryRefs.flatMap((ref) =>
          ref.type === 'skill'
            ? [[getShareablePluginRefKey(ref), ref] as const]
            : [],
        ),
      ).values(),
    );
    const pluginRefs = repositoryRefs.filter((ref) => ref.type !== 'skill');
    if (skillRefs.length > 0) {
      const installed = await dependencies.installSkills(
        repo,
        Array.from(new Set(skillRefs.map((ref) => ref.skill_name))),
        { keepExisting: keepExistingSkills },
      );
      if (!installed.success)
        skillError ??=
          installed.error || `Failed to install skills from ${repo}.`;
      const byName = new Map(
        (installed.data ?? []).map((entry) => [entry.name, entry.outcome]),
      );
      for (const ref of skillRefs) {
        const outcome = byName.get(ref.skill_name) ?? 'install_failed';
        if (outcomes.has(getShareablePluginRefKey(ref))) continue;
        outcomes.set(
          getShareablePluginRefKey(ref),
          outcome === 'installed' || outcome === 'kept'
            ? { key: getShareablePluginRefKey(ref), outcome }
            : failed(ref, outcome),
        );
      }
    }
    // Rule M1: no plugin, no marketplace.
    if (pluginRefs.length === 0) continue;
    const added = await dependencies
      .addMarketplace(repo)
      .catch(() => ({ success: false, data: undefined }));
    for (const ref of pluginRefs) {
      const key = getShareablePluginRefKey(ref);
      const revision = 'revision' in ref ? ref.revision : undefined;
      const plugin = added.success
        ? sharedPluginRow(
            added.data?.marketplace.plugins ?? [],
            ref.plugin_name,
          )
        : undefined;
      if (!added.success || !added.data || plugin === undefined) {
        outcomes.set(
          key,
          failed(
            ref,
            added.success && added.data ? 'not_offered' : 'install_failed',
          ),
        );
        continue;
      }
      // A plugin hosted in the marketplace itself is available once it is
      // added. Any other is fetched from its own source, as Plugins does,
      // never from the marketplace's address (CAN-9924).
      if (plugin.externalSource === undefined) {
        // CAN-9546 R5: a pinned plugin is never taken from the marketplace's
        // own copy, which is at whatever commit it was added at.
        outcomes.set(
          key,
          revision !== undefined
            ? failed(ref, 'revision_unavailable')
            : (await hostedPluginFilesMissing(plugin))
              ? failed(ref, 'not_found')
              : { key, outcome: 'installed' },
        );
        continue;
      }
      // A strict download would replace the person's own copy, its LFS files
      // with pointers (CAN-9968).
      if (await hasOwnPluginCopy(plugin)) {
        outcomes.set(key, { key, outcome: 'installed' });
        continue;
      }
      const sourceUrl = storedPluginSourceUrl(plugin);
      const result = await dependencies
        .installPlugin(
          added.data.marketplace.id,
          plugin.name,
          sourceUrl ?? '',
          revision,
        )
        .catch(() => ({ success: false, error: undefined }));
      // A source with no address was never refused: nothing can download it.
      if (
        !result.success &&
        sourceUrl !== undefined &&
        strictSourceRefused(result.error)
      )
        // As listed: an older share calls it by its own name, which another
        // plugin can have too.
        await dependencies.recordShared(
          [{ ...ref, plugin_name: listedPluginName(plugin) }],
          { refused: true },
        );
      outcomes.set(
        key,
        result.success
          ? { key, outcome: 'installed' }
          : failed(
              ref,
              // CAN-10045: our own fixed refusal for a pin that can't be
              // downloaded; any other text keeps the general reason.
              result.error === REVIEWED_REVISION_UNAVAILABLE_MESSAGE
                ? 'revision_unavailable'
                : 'install_failed',
            ),
      );
    }
  }
  const reported = Array.from(outcomes.values());
  if (skillError !== null)
    throw new SharedRefInstallError(skillError, reported);
  return reported;
}

/** The keys of those `refs` that carry a pin (the pin is never in the key). */
export function pinnedRefKeys(
  refs: readonly PinnedShareablePluginRef[],
): Set<string> {
  return new Set(
    refs
      .filter(
        (ref) =>
          (ref.type === 'plugin' || ref.type === 'claude_plugin') &&
          ref.revision !== undefined,
      )
      .map(getShareablePluginRefKey),
  );
}

/**
 * CAN-10044 rule P2: a share-started import installs its refs, and a pinned
 * ref whose install failed refuses the whole import with the pin wording; it
 * is never matched from the listing instead. Checked before a skill's error
 * is rethrown, so that error never hides a failed pin. Callers pass only
 * refs whose pins come from a checked source, never from a renderer.
 */
export async function prepareSharedImportRefs(
  refs: readonly PinnedShareablePluginRef[],
): Promise<void> {
  const pinned = pinnedRefKeys(refs);
  const refuseFailedPin = (
    outcomes: readonly SharedRefInstallOutcome[],
  ): void => {
    if (
      outcomes.some(
        ({ key, outcome }) => outcome === 'failed' && pinned.has(key),
      )
    )
      throw new Error(SHARED_PLUGIN_PIN_UNAVAILABLE);
  };
  // Pinned refs install first, so an unpinned twin (`plugin` and
  // `claude_plugin` of one plugin) never lands a default-branch copy the
  // pinned ref would then take as its own.
  const ordered = [
    ...refs.filter((ref) => pinned.has(getShareablePluginRefKey(ref))),
    ...refs.filter((ref) => !pinned.has(getShareablePluginRefKey(ref))),
  ];
  let outcomes: readonly SharedRefInstallOutcome[];
  try {
    outcomes = await prepareDesktopWorkspaceTemplateRefs(ordered);
  } catch (error) {
    if (error instanceof SharedRefInstallError) refuseFailedPin(error.outcomes);
    throw error;
  }
  refuseFailedPin(outcomes);
}

const defaultWorkspaceTemplateImportDependencies: WorkspaceTemplateImportDependencies =
  {
    prepareRefs: prepareSharedImportRefs,
    matchRefs: matchSharedImportRefs,
    writeCustomSkill: writeRawSkill,
  };
