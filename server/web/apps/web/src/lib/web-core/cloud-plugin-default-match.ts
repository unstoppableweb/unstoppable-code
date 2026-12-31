import type { PipelinePluginDefault } from '@canopy/pipeline-interop';

const CLOUD_CURATED = 'cloud-curated';

export interface CloudRunCapabilityCatalog {
  readonly builtinSkills: ReadonlySet<string>;
  readonly skills: readonly { sourceId: string; skillName: string }[];
  readonly plugins: readonly {
    marketplaceId: string;
    pluginName: string;
    marketplaceRepo?: string;
    skills?: readonly string[];
  }[];
}

export type CloudPluginDefaultMatch =
  | { readonly kind: 'builtin_skill'; readonly skillName: string }
  | {
      readonly kind: 'skill';
      readonly sourceId: string;
      readonly skillName: string;
      readonly pluginName?: string;
    }
  | {
      readonly kind: 'plugin';
      readonly marketplaceId: string;
      readonly pluginName: string;
    }
  | null;

function sameName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function fromRepository(
  marketplaceRepo: string | undefined,
  repo: string,
): boolean {
  return (
    marketplaceRepo !== undefined &&
    sameName(marketplaceRepo, repo.replace(/\.git$/, ''))
  );
}

export function matchCloudPluginDefault(
  defaultRef: PipelinePluginDefault,
  catalog: CloudRunCapabilityCatalog,
): CloudPluginDefaultMatch {
  if (defaultRef.type === 'codex_plugin') return null;
  if (defaultRef.type === 'skill') {
    const source = defaultRef.source;
    if (source.type === 'builtin') {
      if (catalog.builtinSkills.has(defaultRef.skill_name))
        return { kind: 'builtin_skill', skillName: defaultRef.skill_name };
      const curated = catalog.skills.find(
        (skill) =>
          skill.sourceId === CLOUD_CURATED &&
          sameName(skill.skillName, defaultRef.skill_name),
      );
      return curated
        ? {
            kind: 'skill',
            sourceId: CLOUD_CURATED,
            skillName: curated.skillName,
          }
        : null;
    }
    for (const plugin of catalog.plugins) {
      if (!fromRepository(plugin.marketplaceRepo, source.repo)) continue;
      const skillName = plugin.skills?.find((name) =>
        sameName(name, defaultRef.skill_name),
      );
      if (skillName !== undefined)
        return {
          kind: 'skill',
          sourceId: plugin.marketplaceId,
          skillName,
          pluginName: plugin.pluginName,
        };
    }
    return null;
  }
  const marketplace = defaultRef.marketplace;
  const plugin = catalog.plugins.find(
    (candidate) =>
      sameName(candidate.pluginName, defaultRef.plugin_name) &&
      (marketplace.type === 'builtin'
        ? candidate.marketplaceId === CLOUD_CURATED
        : fromRepository(candidate.marketplaceRepo, marketplace.repo)),
  );
  return plugin
    ? {
        kind: 'plugin',
        marketplaceId: plugin.marketplaceId,
        pluginName: plugin.pluginName,
      }
    : null;
}
