import type {
  HarnessCompatibility,
  HarnessCompatibilityHarness,
  HarnessCompatibilityPart,
  HarnessCompatibilityResult,
  HARNESS_COMPATIBILITY_VERSION,
  HARNESS_COMPATIBILITY_RULES_VERSION,
  PluginDetails,
} from '@canopy/protocol/plugins';
import { cursorLoadsPluginMemberKind } from './cursor-support';
import { PLUGIN_HARNESSES } from './harness-support';
import { opencodeSupportsCommandHook } from './opencode-support';
import type { PluginHookMember } from './types';

export const COMPATIBILITY_WIRE_VERSION: typeof HARNESS_COMPATIBILITY_VERSION = 1;
export const COMPATIBILITY_RULES_VERSION: typeof HARNESS_COMPATIBILITY_RULES_VERSION = 1;

const HARNESSES = PLUGIN_HARNESSES.filter(
  (id): id is HarnessCompatibilityHarness => id !== 'antigravity',
);

const PARTS: readonly HarnessCompatibilityPart[] = [
  'skills',
  'commands',
  'agents',
  'apps',
  'hooks',
  'mods',
  'mcpServers',
  'lspServers',
];

export interface PublisherPluginManifest {
  path: string;
  manifest: unknown;
}

const NATIVE_PATHS: Partial<Record<HarnessCompatibilityHarness, string>> = {
  claude: '.claude-plugin/plugin.json',
  codex: '.codex-plugin/plugin.json',
  cursor: '.cursor-plugin/plugin.json',
  copilot: '.github/plugin/plugin.json',
};

export function publisherNativeHarnesses(
  manifests: readonly PublisherPluginManifest[],
): HarnessCompatibilityHarness[] {
  return HARNESSES.filter((harness) =>
    manifests.some(
      ({ path, manifest }) =>
        path === NATIVE_PATHS[harness] &&
        typeof manifest === 'object' &&
        manifest !== null &&
        !Array.isArray(manifest) &&
        'name' in manifest &&
        typeof manifest.name === 'string' &&
        manifest.name.trim().length > 0,
    ),
  );
}

export interface CompatibilityInventory {
  skills: readonly unknown[];
  commands: readonly unknown[];
  agents: readonly unknown[];
  apps?: readonly unknown[];
  hooks: readonly PluginHookMember[];
  mods?: readonly unknown[];
  mcpServers: readonly unknown[];
  lspServers: readonly unknown[];
}

export interface CompatibilityFacetEvidence {
  complete: boolean;
  mayOmitParts?: boolean;
  inventory: CompatibilityInventory;
  rootApp: boolean;
  cursorSkillCount?: number;
  cursorMissingSkills?: boolean;
  mcpHarnesses?: readonly (
    | readonly HarnessCompatibilityHarness[]
    | undefined
  )[];
  mcpAccountOnly?: readonly boolean[];
}

export type HarnessCompatibilityEvidence =
  | {
      kind: 'plugin';
      publisherManifests: readonly PublisherPluginManifest[];
      unreadPublisherManifests?: readonly string[];
      facets: {
        claude?: CompatibilityFacetEvidence;
        codex?: CompatibilityFacetEvidence;
      };
    }
  | { kind: 'skill'; complete: boolean; hasContent: boolean }
  | {
      kind: 'mcp';
      complete: boolean;
      hasContent: boolean;
      supportedHarnesses: readonly HarnessCompatibilityHarness[];
      providerAccountOnly: boolean;
    };

function classifyFacet(
  target: HarnessCompatibilityHarness,
  provider: 'claude' | 'codex',
  evidence: CompatibilityFacetEvidence,
): HarnessCompatibilityResult | undefined {
  if (!evidence.complete) return undefined;
  const inventory = evidence.inventory;
  const counts: Record<HarnessCompatibilityPart, number> = {
    skills: inventory.skills.length,
    commands: inventory.commands.length,
    agents: inventory.agents.length,
    apps: (inventory.apps?.length ?? 0) + Number(evidence.rootApp),
    hooks: inventory.hooks.length,
    mods: inventory.mods?.length ?? 0,
    mcpServers: inventory.mcpServers.length,
    lspServers: inventory.lspServers.length,
  };
  const total = PARTS.reduce((sum, part) => sum + counts[part], 0);
  if (total === 0) return { level: 'unsupported', reason: 'no_content' };

  const loaded: Record<HarnessCompatibilityPart, number> = {
    skills: 0,
    commands: 0,
    agents: 0,
    apps: 0,
    hooks: 0,
    mods: 0,
    mcpServers: 0,
    lspServers: 0,
  };
  if (target === 'claude' && provider === 'codex') {
    loaded.skills = counts.skills;
    loaded.mcpServers = counts.mcpServers;
  } else if (target === 'claude') {
    for (const part of PARTS) if (part !== 'apps') loaded[part] = counts[part];
  } else if (target === 'codex') {
    loaded.skills = counts.skills;
    loaded.mcpServers = counts.mcpServers;
    if (provider === 'claude') {
      loaded.commands = counts.commands;
      loaded.agents = counts.agents;
      loaded.apps = Number(evidence.rootApp);
    } else {
      loaded.apps = counts.apps;
    }
  } else {
    for (const part of ['skills', 'commands', 'mcpServers'] as const) {
      if (cursorLoadsPluginMemberKind(provider, part))
        loaded[part] = counts[part];
    }
    loaded.skills = Math.min(
      counts.skills,
      evidence.cursorSkillCount ?? counts.skills,
    );
    if (target === 'opencode' && provider === 'claude') {
      loaded.hooks = inventory.hooks.filter(opencodeSupportsCommandHook).length;
    }
  }
  if (counts.mcpServers > 0) {
    const restrictions = evidence.mcpHarnesses;
    if (
      restrictions === undefined ||
      restrictions.length !== counts.mcpServers ||
      restrictions.some((harnesses) => harnesses === undefined)
    )
      return undefined;
    loaded.mcpServers = restrictions.filter((harnesses) =>
      harnesses?.includes(target),
    ).length;
  }
  const missing = PARTS.filter(
    (part) =>
      loaded[part] < counts[part] ||
      (part === 'skills' &&
        target !== 'claude' &&
        target !== 'codex' &&
        evidence.cursorMissingSkills === true),
  );
  const surviving = PARTS.reduce((sum, part) => sum + loaded[part], 0);
  if (surviving === 0) {
    return {
      level: 'unsupported',
      reason:
        counts.apps === total
          ? 'app_only'
          : counts.mcpServers === total &&
              evidence.mcpAccountOnly?.length === counts.mcpServers &&
              evidence.mcpAccountOnly.every(Boolean)
            ? 'provider_account_only'
            : 'nothing_loadable',
    };
  }
  if (missing.length > 0) return { level: 'partial', missing };
  return evidence.mayOmitParts ? undefined : { level: 'full' };
}

export function classifyHarnessCompatibility(
  evidence: HarnessCompatibilityEvidence,
): HarnessCompatibility | undefined {
  const harnesses: HarnessCompatibility['harnesses'] = {};
  const native =
    evidence.kind === 'plugin'
      ? publisherNativeHarnesses(evidence.publisherManifests)
      : [];
  for (const target of HARNESSES) {
    if (native.includes(target)) {
      harnesses[target] = { level: 'native' };
    } else if (
      evidence.kind === 'plugin' &&
      NATIVE_PATHS[target] !== undefined &&
      evidence.unreadPublisherManifests?.includes(NATIVE_PATHS[target])
    ) {
      continue;
    } else if (evidence.kind === 'skill' || evidence.kind === 'mcp') {
      if (!evidence.complete) continue;
      harnesses[target] = !evidence.hasContent
        ? { level: 'unsupported', reason: 'no_content' }
        : evidence.kind === 'skill' ||
            evidence.supportedHarnesses.includes(target)
          ? { level: 'full' }
          : {
              level: 'unsupported',
              reason: evidence.providerAccountOnly
                ? 'provider_account_only'
                : 'nothing_loadable',
            };
    } else {
      const provider =
        target === 'codex' && evidence.facets.codex
          ? 'codex'
          : evidence.facets.claude
            ? 'claude'
            : 'codex';
      const facet = evidence.facets[provider];
      if (facet === undefined) continue;
      const result = classifyFacet(target, provider, facet);
      if (result !== undefined) harnesses[target] = result;
    }
  }
  return Object.keys(harnesses).length === 0
    ? undefined
    : {
        version: COMPATIBILITY_WIRE_VERSION,
        rulesVersion: COMPATIBILITY_RULES_VERSION,
        harnesses,
      };
}

const CURSOR_FAMILY: readonly HarnessCompatibilityHarness[] = [
  'cursor',
  'copilot',
  'opencode',
];

interface RatedFacet {
  readonly name: string;
  readonly details?: PluginDetails | null;
}

export interface RatedPlugin {
  readonly facets: {
    readonly claude?: RatedFacet;
    readonly codex?: RatedFacet;
  };
  readonly harnessCompatibility?: HarnessCompatibility;
}

function detailsEvidence(details: PluginDetails): CompatibilityFacetEvidence {
  return {
    complete: true,
    mayOmitParts: details.rootApp === undefined || details.scanGaps === true,
    rootApp: details.rootApp === true,
    inventory: {
      skills: details.skills,
      commands: details.commands,
      agents: details.agents,
      apps: details.apps ?? [],
      hooks: details.hooks,
      mods: details.mods ?? [],
      mcpServers: details.mcpServers,
      lspServers: details.lspServers,
    },
    mcpHarnesses: details.mcpServers.map(() => HARNESSES),
  };
}

export function pluginHarnessCompatibility(
  plugin: RatedPlugin,
): HarnessCompatibility | undefined {
  const local = localPluginHarnessCompatibility(plugin);
  const catalog = plugin.harnessCompatibility;
  if (catalog === undefined) return local;
  const harnesses: HarnessCompatibility['harnesses'] = {
    ...catalog.harnesses,
  };
  const { claude, codex } = plugin.facets;
  const converted: readonly HarnessCompatibilityHarness[] = [
    ...CURSOR_FAMILY,
    ...(claude && !codex ? (['codex'] as const) : []),
    ...(codex && !claude ? (['claude'] as const) : []),
  ];
  for (const harness of HARNESSES) {
    const rated = harnesses[harness];
    const stale =
      (rated?.level === 'unsupported' && rated.reason === 'no_conversion') ||
      (rated?.level === 'native' && converted.includes(harness));
    if (!stale) continue;
    const derived = local?.harnesses[harness];
    if (derived === undefined) delete harnesses[harness];
    else harnesses[harness] = derived;
  }
  return { ...catalog, harnesses };
}

function localPluginHarnessCompatibility(
  plugin: RatedPlugin,
): HarnessCompatibility | undefined {
  const claude = plugin.facets.claude?.details;
  const codex = plugin.facets.codex?.details;
  const manifests: PublisherPluginManifest[] = [];
  if (plugin.facets.claude)
    manifests.push({
      path: '.claude-plugin/plugin.json',
      manifest: { name: plugin.facets.claude.name },
    });
  if (plugin.facets.codex)
    manifests.push({
      path: '.codex-plugin/plugin.json',
      manifest: { name: plugin.facets.codex.name },
    });
  if (!claude && !codex) return undefined;
  return classifyHarnessCompatibility({
    kind: 'plugin',
    publisherManifests: manifests,
    facets: {
      ...(claude ? { claude: detailsEvidence(claude) } : {}),
      ...(codex ? { codex: detailsEvidence(codex) } : {}),
    },
  });
}
