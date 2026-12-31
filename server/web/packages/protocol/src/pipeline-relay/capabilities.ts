import {
  CAPABILITY_BUNDLE_DIGEST_PREFIX,
  createCapabilitySkillNameAllocator,
  isCapabilityBundleDigest,
  type CapabilityBundleV1,
} from '../capability-bundle';

export const CLOUD_RUN_CAPABILITY_SOURCE_PREFIX = 'cloud-run:';

export const CLOUD_RUN_CAPABILITIES_DIR = 'cloud-capabilities';

export const CLOUD_RUN_CAPABILITY_MCP_PLUGIN = 'cloud-mcp';

const PLUGIN_TREE_ROOT = /^plugins\/(claude|codex)\/(.+)$/;

export interface CloudRunCapabilityPlugin {
  readonly name: string;
  readonly claudeRoot?: string;
  readonly codexRoot?: string;
}

export type CloudRunCapabilitySelections = {
  collectionIds: string[];
  skillRefs: { sourceId: string; skillName: string }[];
  pluginRefs: { marketplaceId: string; pluginName: string }[];
  mcpServerRefs: { serverId: string; configId: string }[];
};

export interface CloudRunCapabilityPlan {
  readonly key: string;
  readonly source: string;
  readonly skills: readonly string[];
  readonly plugins: readonly CloudRunCapabilityPlugin[];
  readonly ignoredRoots: readonly string[];
  readonly mcpPlugin: boolean;
  readonly selections: CloudRunCapabilitySelections;
}

export function cloudRunCapabilitySource(digest: string): string {
  if (!isCapabilityBundleDigest(digest))
    throw new Error('Not a capability bundle digest.');
  return `${CLOUD_RUN_CAPABILITY_SOURCE_PREFIX}${digest.slice(CAPABILITY_BUNDLE_DIGEST_PREFIX.length)}`;
}

export function cloudRunCapabilityKeyOf(source: string): string | null {
  if (!source.startsWith(CLOUD_RUN_CAPABILITY_SOURCE_PREFIX)) return null;
  const key = source.slice(CLOUD_RUN_CAPABILITY_SOURCE_PREFIX.length);
  return isCapabilityBundleDigest(`${CAPABILITY_BUNDLE_DIGEST_PREFIX}${key}`)
    ? key
    : null;
}

export function cloudRunCapabilityPlan(
  digest: string,
  bundle: CapabilityBundleV1,
): CloudRunCapabilityPlan {
  const source = cloudRunCapabilitySource(digest);
  const key = source.slice(CLOUD_RUN_CAPABILITY_SOURCE_PREFIX.length);
  const trees = new Map<string, { claude?: string; codex?: string }>();
  const ignoredRoots: string[] = [];
  for (const tree of bundle.fileTrees ?? []) {
    const match = PLUGIN_TREE_ROOT.exec(tree.root);
    const provider = match?.[1];
    const pluginKey = match?.[2];
    if (
      match === null ||
      pluginKey === undefined ||
      (provider !== 'claude' && provider !== 'codex')
    ) {
      ignoredRoots.push(tree.root);
      continue;
    }
    const pair = trees.get(pluginKey) ?? {};
    if (pair[provider] !== undefined) {
      ignoredRoots.push(tree.root);
      continue;
    }
    pair[provider] = tree.root;
    trees.set(pluginKey, pair);
  }
  const names = createCapabilitySkillNameAllocator();
  names.claim(CLOUD_RUN_CAPABILITY_MCP_PLUGIN);
  const plugins: CloudRunCapabilityPlugin[] = [];
  for (const [pluginKey, pair] of trees) {
    const segments = pluginKey.split('/');
    const name = names.claim(
      (segments[segments.length - 1] ?? pluginKey).toLowerCase(),
    );
    plugins.push({
      name,
      ...(pair.claude !== undefined && { claudeRoot: pair.claude }),
      ...(pair.codex !== undefined && { codexRoot: pair.codex }),
    });
  }
  const mcpPlugin = bundle.mcpServers.length > 0;
  const skills = bundle.skills.map((skill) => skill.name);
  return {
    key,
    source,
    skills,
    plugins,
    ignoredRoots,
    mcpPlugin,
    selections: {
      collectionIds: [],
      skillRefs: skills.map((skillName) => ({ sourceId: source, skillName })),
      pluginRefs: [
        ...plugins.map(({ name }) => ({
          marketplaceId: source,
          pluginName: name,
        })),
        ...(mcpPlugin
          ? [
              {
                marketplaceId: source,
                pluginName: CLOUD_RUN_CAPABILITY_MCP_PLUGIN,
              },
            ]
          : []),
      ],
      mcpServerRefs: [],
    },
  };
}
