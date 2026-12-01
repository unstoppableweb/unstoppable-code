// Matching a portable skill or plugin ref to the cloud selection ref the
// bundle producer understands (CAN-6439), read-only. A cloud run's
// collection defaults and a cloud chat's organization defaults (CAN-6237)
// share it. Pure: no database or service imports, so the cloud service can
// use it without an import cycle through the cloud run modules.
import type { PipelinePluginDefault } from '@canopy/pipeline-interop';

/** The curated catalog's skill source and plugin marketplace on the web. */
const CLOUD_CURATED = 'cloud-curated';

/** The cloud capabilities a run owner may select, as the catalog serves them. */
export interface CloudRunCapabilityCatalog {
  /** The `builtin:app` skills the run's runner stages (`builtinAppSkillNames`). */
  readonly builtinSkills: ReadonlySet<string>;
  readonly skills: readonly { sourceId: string; skillName: string }[];
  readonly plugins: readonly {
    marketplaceId: string;
    pluginName: string;
    /**
     * `owner/repo` of the GitHub repository its marketplace syncs from; a
     * GitHub default names the marketplace's repository, not where each
     * plugin's files live.
     */
    marketplaceRepo?: string;
    /** The plugin's member skill names. */
    skills?: readonly string[];
  }[];
}

/** One default as a cloud selection ref, or how it stays out. */
export type CloudPluginDefaultMatch =
  | { readonly kind: 'builtin_skill'; readonly skillName: string }
  | {
      readonly kind: 'skill';
      readonly sourceId: string;
      readonly skillName: string;
      /** The marketplace plugin whose trees carry the skill; none for a curated skill. */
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

/** Whether a cloud plugin row's marketplace syncs from `owner/repo` on GitHub. */
function fromRepository(
  marketplaceRepo: string | undefined,
  repo: string,
): boolean {
  return (
    marketplaceRepo !== undefined &&
    sameName(marketplaceRepo, repo.replace(/\.git$/, ''))
  );
}

/**
 * The cloud selection ref a collection default names, read-only. Nothing is
 * added or synced on the run owner's behalf: a GitHub default matches only a
 * marketplace the owner already has.
 */
export function matchCloudPluginDefault(
  defaultRef: PipelinePluginDefault,
  catalog: CloudRunCapabilityCatalog,
): CloudPluginDefaultMatch {
  if (defaultRef.type === 'codex_plugin') return null;
  if (defaultRef.type === 'skill') {
    const source = defaultRef.source;
    if (source.type === 'builtin') {
      // Normalization admits only `app`, which names both the skills every
      // brand ships and the curated catalog's.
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
