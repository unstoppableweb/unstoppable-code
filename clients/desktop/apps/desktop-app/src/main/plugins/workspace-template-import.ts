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

export interface ResolvedDesktopWorkspaceTemplate {
  selections: ChatTabPluginSelections;
  unresolvedRefs: string[];
}

export async function installDesktopWorkspaceTemplateCapabilityPackages(input: {
  projectId: string;
  externalId: string;
  contentHash: string;
  package?: PipelinePackageSummary;
  skillPackages?: Array<{
    clientKey: string;
    package: PipelinePackageSummary;
  }>;
}): Promise<{
  skillRefs: Array<{ sourceId: string; skillName: string }>;
  mcpServerRefs: Array<{ serverId: string; configId: string }>;
  unmetRequirements: PipelinePackageEnvironmentRequirement[];
}> {
  let lookups: McpServerStatusLookups | undefined;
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
    const download = await getPublicBlueprintPackage(
      input.externalId,
      item.package.digest,
      clientKey,
    );
    for (const requirement of download.manifest.environmentRequirements) {
      if (requirement.kind !== 'mcp') continue;
      lookups ??= mcpServerStatusLookups();
      const status =
        (await lookups.byCatalogId(requirement.displayName)) ??
        (await lookups.byName(requirement.displayName));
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
    const result = await installSubjectCapabilityPackage({
      owner: { kind: 'blueprint', localId: input.projectId },
      originExternalId: input.externalId,
      packageRef: {
        version: item.package.version,
        digest: item.package.digest,
      },
      download,
      fetchBlob: (sha256) =>
        getPublicBlueprintPackageBlob(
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
): Promise<ResolvedDesktopWorkspaceTemplate> {
  const refs = new Map(
    document.plugins.map((ref) => [getShareablePluginRefKey(ref), ref]),
  );
  const uniqueRefs = Array.from(refs.values());
  await prepareSharedImportRefs(uniqueRefs);
  const matches = await matchSharedImportRefs(uniqueRefs, {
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
    const written = await writeRawSkill({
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
  installPlugin(
    marketplaceId: string,
    pluginName: string,
    sourceUrl: string,
    revision: string | undefined,
  ): Promise<{ readonly success: boolean; readonly error?: string }>;
  installSkills: typeof installSkillsReporting;
  recordShared: typeof recordSharedPluginRefs;
}

export type SharedRefInstallFailure =
  | 'occupied'
  | 'not_found'
  | 'ambiguous'
  | 'not_offered'
  | 'install_failed'
  | 'unsupported_source'
  | 'revision_unavailable';

export type SharedRefInstallOutcome =
  | { readonly key: string; readonly outcome: 'installed' | 'kept' }
  | {
      readonly key: string;
      readonly outcome: 'failed';
      readonly reason: SharedRefInstallFailure;
    };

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

export async function prepareDesktopWorkspaceTemplateRefs(
  refs: readonly PinnedShareablePluginRef[],
  dependencies: WorkspaceTemplateRefPreparationDependencies = {
    addMarketplace: (repo) => addMarketplace(repo),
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
      if (plugin.externalSource === undefined) {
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
      if (
        !result.success &&
        sourceUrl !== undefined &&
        strictSourceRefused(result.error)
      )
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
