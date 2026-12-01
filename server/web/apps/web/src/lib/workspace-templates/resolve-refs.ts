import {
  getShareablePluginRefKey,
  type RemoteControlChatTabPluginSelections,
  type ShareablePluginRef,
  type SharedWorkspaceTemplateCustomSkill,
  type SharedWorkspaceTemplateDocument,
} from '@canopy/protocol';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import {
  buildCapabilityCatalog,
  marketplaceCatalogSourceId,
} from '@/lib/capabilities/capability-catalog-service';
import { isCloudPluginMarketplacesEnabled } from '@/lib/feature-flags/plugin-marketplaces';
import {
  addPluginMarketplace,
  syncOwnedPluginMarketplace,
} from '@/lib/plugin-marketplaces/marketplace-service';
import { parseMarketplaceSourceSpec } from '@/lib/plugin-marketplaces/source-spec';
import { createSharedSkill } from '@/lib/skills/skill-service';

export interface WorkspaceTemplateResolveDependencies {
  materializeCustomSkill(
    skill: SharedWorkspaceTemplateCustomSkill,
  ): Promise<string>;
  prepareGitHubRefs(
    refs: readonly Exclude<ShareablePluginRef, { type: 'codex_plugin' }>[],
  ): Promise<void>;
  resolveBuiltinRef(ref: ShareablePluginRef): Promise<boolean>;
  resolveGitHubRef(
    ref: Exclude<ShareablePluginRef, { type: 'codex_plugin' }>,
  ): Promise<
    | { kind: 'skill'; sourceId: string; skillName: string }
    | { kind: 'plugin'; marketplaceId: string; pluginName: string }
    | null
  >;
}

export interface ResolvedWorkspaceTemplateRefs {
  selections: RemoteControlChatTabPluginSelections;
  unresolvedRefs: string[];
}

export async function resolveWorkspaceTemplateRefs(
  document: SharedWorkspaceTemplateDocument,
  dependencies: WorkspaceTemplateResolveDependencies,
): Promise<ResolvedWorkspaceTemplateRefs> {
  const nonCodexRefs = document.plugins.filter(
    (ref): ref is Exclude<ShareablePluginRef, { type: 'codex_plugin' }> =>
      ref.type !== 'codex_plugin',
  );
  await dependencies.prepareGitHubRefs(nonCodexRefs);

  const skillRefs = new Map<string, { sourceId: string; skillName: string }>();
  const pluginRefs = new Map<
    string,
    { marketplaceId: string; pluginName: string }
  >();
  const unresolved = new Set<string>();
  for (const ref of document.plugins) {
    const refKey = getShareablePluginRefKey(ref);
    if (ref.type === 'codex_plugin') {
      unresolved.add(refKey);
      continue;
    }
    const source = ref.type === 'skill' ? ref.source : ref.marketplace;
    if (source.type === 'github') {
      const resolved = await dependencies.resolveGitHubRef(ref);
      if (!resolved) {
        unresolved.add(refKey);
        continue;
      }
      if (resolved.kind === 'skill') {
        skillRefs.set(`${resolved.sourceId}:${resolved.skillName}`, {
          sourceId: resolved.sourceId,
          skillName: resolved.skillName,
        });
      } else {
        pluginRefs.set(`${resolved.marketplaceId}:${resolved.pluginName}`, {
          marketplaceId: resolved.marketplaceId,
          pluginName: resolved.pluginName,
        });
      }
      continue;
    }
    if (!(await dependencies.resolveBuiltinRef(ref))) {
      unresolved.add(refKey);
      continue;
    }
    if (ref.type === 'skill') {
      skillRefs.set(`cloud-curated:${ref.skill_name}`, {
        sourceId: 'cloud-curated',
        skillName: ref.skill_name,
      });
    } else {
      pluginRefs.set(`cloud-curated:${ref.plugin_name}`, {
        marketplaceId: 'cloud-curated',
        pluginName: ref.plugin_name,
      });
    }
  }

  const materialized = new Map<string, Promise<string>>();
  for (const customSkill of document.customSkills) {
    let externalId = materialized.get(customSkill.clientKey);
    if (!externalId) {
      externalId = dependencies.materializeCustomSkill(customSkill);
      materialized.set(customSkill.clientKey, externalId);
    }
    const skillName = await externalId;
    skillRefs.set(`cloud-custom:${skillName}`, {
      sourceId: 'cloud-custom',
      skillName,
    });
  }

  return {
    selections: {
      collectionIds: [],
      skillRefs: [...skillRefs.values()],
      pluginRefs: [...pluginRefs.values()],
      mcpServerRefs: [...(document.mcpServerRefs ?? [])],
    },
    unresolvedRefs: [...unresolved],
  };
}

export function workspaceTemplateResolveDependencies(
  user: CurrentCanopyApiUser,
  brandExternalId: string,
): WorkspaceTemplateResolveDependencies {
  let catalogPromise: ReturnType<typeof buildCapabilityCatalog> | undefined;
  const githubMarketplaceIds = new Map<string, string | null>();
  let githubCatalog: Awaited<ReturnType<typeof buildCapabilityCatalog>> | null =
    null;

  return {
    async materializeCustomSkill(skill) {
      const created = await createSharedSkill(
        user,
        JSON.stringify({ rawSkill: skill.rawSkill }),
      );
      return created.id;
    },
    async prepareGitHubRefs(refs) {
      const repos = [
        ...new Set(
          refs.flatMap((ref) => {
            const source = ref.type === 'skill' ? ref.source : ref.marketplace;
            return source.type === 'github' ? [source.repo] : [];
          }),
        ),
      ];
      if (repos.length === 0) return;
      if (!(await isCloudPluginMarketplacesEnabled())) {
        for (const repo of repos) githubMarketplaceIds.set(repo, null);
        return;
      }

      let syncedAny = false;
      // The shared protocol limits this list to ten repositories. Keep the
      // syncs sequential as a second bound on outbound marketplace work.
      for (const repo of repos) {
        try {
          const added = await addPluginMarketplace(
            user,
            parseMarketplaceSourceSpec(repo),
          );
          const sync = added.sync.applied
            ? added.sync
            : await syncOwnedPluginMarketplace(
                user,
                added.marketplace.externalId,
                {
                  confirm: true,
                  expectedRevision: added.sync.revision,
                },
              );
          if (!sync.applied) {
            githubMarketplaceIds.set(repo, null);
            continue;
          }
          githubMarketplaceIds.set(
            repo,
            marketplaceCatalogSourceId(added.marketplace.externalId),
          );
          syncedAny = true;
        } catch {
          githubMarketplaceIds.set(repo, null);
        }
      }
      if (syncedAny) {
        catalogPromise ??= buildCapabilityCatalog(user, brandExternalId);
        githubCatalog = await catalogPromise;
      }
    },
    async resolveBuiltinRef(ref) {
      catalogPromise ??= buildCapabilityCatalog(user, brandExternalId);
      const { catalog } = await catalogPromise;
      if (ref.type === 'skill') {
        return catalog.skills.some(
          (skill) =>
            skill.sourceId === 'cloud-curated' &&
            skill.skillName === ref.skill_name,
        );
      }
      if (ref.type === 'codex_plugin') return false;
      return catalog.plugins.some(
        (plugin) =>
          plugin.marketplaceId === 'cloud-curated' &&
          plugin.pluginName === ref.plugin_name,
      );
    },
    async resolveGitHubRef(ref) {
      const source = ref.type === 'skill' ? ref.source : ref.marketplace;
      if (source.type !== 'github') return null;
      const marketplaceId = githubMarketplaceIds.get(source.repo);
      if (!marketplaceId || !githubCatalog) return null;

      const marketplace = githubCatalog.catalog.entries?.find((entry) => {
        if (
          entry.selectionRef.type !== 'marketplace-plugin' ||
          entry.selectionRef.marketplaceId !== marketplaceId ||
          entry.state !== 'available'
        ) {
          return false;
        }
        if (ref.type !== 'skill') {
          return entry.selectionRef.pluginName === ref.plugin_name;
        }
        return entry.memberInventory?.skills.some(
          (skill) => skill.name.toLowerCase() === ref.skill_name.toLowerCase(),
        );
      });
      if (
        !marketplace ||
        marketplace.selectionRef.type !== 'marketplace-plugin'
      ) {
        return null;
      }
      if (ref.type === 'skill') {
        const canonicalSkill = marketplace.memberInventory?.skills.find(
          (skill) => skill.name.toLowerCase() === ref.skill_name.toLowerCase(),
        );
        if (!canonicalSkill) return null;
        return {
          kind: 'skill',
          sourceId: marketplace.selectionRef.marketplaceId,
          skillName: canonicalSkill.name,
        };
      }
      return {
        kind: 'plugin',
        marketplaceId: marketplace.selectionRef.marketplaceId,
        pluginName: marketplace.selectionRef.pluginName,
      };
    },
  };
}

export async function resolveWorkspaceTemplateRefsForUser(
  user: CurrentCanopyApiUser,
  brandExternalId: string,
  document: SharedWorkspaceTemplateDocument,
): Promise<ResolvedWorkspaceTemplateRefs> {
  return resolveWorkspaceTemplateRefs(
    document,
    workspaceTemplateResolveDependencies(user, brandExternalId),
  );
}
