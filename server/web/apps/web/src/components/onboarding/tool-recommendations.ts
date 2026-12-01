import { normalizeCapabilityName } from '@canopy/protocol/capability-name';
import type { ProfileRoleId } from '@canopy/protocol/plugin-catalog';
import {
  remoteControlCatalogEntryBlocker,
  remoteControlCatalogMcpServerConnectable,
  type RemoteControlChatTabPluginSelections,
  type RemoteControlPluginCatalog,
} from '@canopy/protocol/remote-control/shell';
import {
  orderedRolePluginNames,
  ROLE_PLUGIN_PROMPT_OVERRIDES,
  UNIVERSAL_PLUGIN_SUGGESTIONS,
} from '@canopy/ui-shared/lib/onboarding-recommendations';
import {
  MCP_PROMPT_INDEX,
  GENERIC_FALLBACK_PROMPTS,
  synthesizedPromptForServer,
} from '@canopy/ui-shared/lib/mcp-prompt-index';
import {
  pluginDetailPath,
  mcpServerDetailPath,
} from '@/components/remote-control/plugins/plugin-browse-paths';
export function isTechnicalProfile(roles: readonly ProfileRoleId[]): boolean {
  return (
    roles.length === 0 ||
    roles.some((role) =>
      ['software-engineer', 'engineering-leader', 'data-analytics'].includes(
        role,
      ),
    )
  );
}

export interface ToolExampleStep {
  id: string;
  title: string;
  label: string;
  kind: 'advanced';
  prompt: string;
  pluginRef?: { marketplaceId: string; pluginName: string };
  mcpServerRef?: { serverId: string; configId: string };
  tool?: { key: string; name: string };
}

export interface OnboardingTool {
  id: string;
  /** Canonical plugin name, which also selects the bundled brand mark. */
  key: string;
  name: string;
  description: string;
  href: string;
  connected: boolean;
  rolePriority: boolean;
  prompts: readonly string[];
  mcpServerRef?: { serverId: string; configId: string };
  pluginRef?: { marketplaceId: string; pluginName: string };
  /**
   * The servers Set up attaches in place of the plugin: an MCP-only plugin,
   * which the cloud picker offers only as its servers (REG-3030).
   */
  mcpServerRefs?: readonly { serverId: string; configId: string }[];
}

type CatalogEntry = NonNullable<RemoteControlPluginCatalog['entries']>[number];

/**
 * Whether a chat here can take a plugin: as itself, or, for an MCP-only
 * plugin, through the servers it brings that this surface can connect.
 */
function pluginAttachable(
  entry: CatalogEntry | undefined,
  serverRefs: readonly unknown[] | undefined,
): boolean {
  const blocker = entry ? remoteControlCatalogEntryBlocker(entry) : null;
  return (
    blocker === null ||
    (blocker === 'mcp_only_plugin' && serverRefs !== undefined)
  );
}

/**
 * Resolve shared desktop recommendations against this execution target's
 * inventory. Only tools a chat here can take are suggested, by the rule the
 * cloud Plugins picker uses (`remoteControlCatalogEntryBlocker`): a server only the
 * desktop can sign in to, a plugin the picker can't add, and an MCP-only
 * plugin with no server left that this surface can connect are left out. A
 * linked server turned off for the brand is not in the catalog at all.
 */
export function onboardingTools(
  catalog: RemoteControlPluginCatalog | null,
  roles: readonly ProfileRoleId[],
  selections?: RemoteControlChatTabPluginSelections,
): OnboardingTool[] {
  if (!catalog) return [];
  const roleNames = orderedRolePluginNames(roles, new Set());
  const universalNames = UNIVERSAL_PLUGIN_SUGGESTIONS.flatMap(
    (def) => def.pluginNames,
  );
  const technical = isTechnicalProfile(roles);
  const order = [
    ...(technical ? ['github', 'linear'] : []),
    ...universalNames,
    ...roleNames,
  ];
  const knownNames = [...order, ...Object.keys(MCP_PROMPT_INDEX)];
  const canonicalName = (name: string): string => {
    const normalized = normalizeCapabilityName(name);
    return (
      knownNames.find(
        (candidate) => normalizeCapabilityName(candidate) === normalized,
      ) ?? name.toLowerCase()
    );
  };
  const describe = (name: string, displayName: string) => {
    const universal = UNIVERSAL_PLUGIN_SUGGESTIONS.find((def) =>
      def.pluginNames.includes(name),
    );
    const promptKey = universal?.logoName ?? name;
    const indexed = Object.hasOwn(MCP_PROMPT_INDEX, promptKey)
      ? MCP_PROMPT_INDEX[promptKey]!
      : [];
    const rolePriority = roleNames.includes(name);
    const primary =
      (rolePriority && Object.hasOwn(ROLE_PLUGIN_PROMPT_OVERRIDES, name)
        ? ROLE_PLUGIN_PROMPT_OVERRIDES[name]
        : undefined) ?? universal?.promptText;
    return {
      rolePriority,
      prompts: [
        ...new Set([
          ...(primary ? [primary] : []),
          ...indexed.map((prompt) => prompt.text),
        ]),
      ],
      fallback: synthesizedPromptForServer(name, displayName).text,
    };
  };
  const rows: OnboardingTool[] = catalog.plugins.flatMap((plugin) => {
    const key = canonicalName(plugin.pluginName);
    const entry = catalog.entries?.find(
      (row) =>
        row.selectionRef.type === 'marketplace-plugin' &&
        row.selectionRef.marketplaceId === plugin.marketplaceId &&
        row.selectionRef.pluginName === plugin.pluginName,
    );
    // An MCP-only plugin is attached through its servers, the way the
    // cloud picker offers it (REG-3030), and only those this surface can
    // connect. Only the cloud catalog lists a plugin's account servers
    // (`mcpServerRefs`), on every curated plugin: an empty list is a plugin
    // whose servers come only from its own `.mcp.json`, which nothing here
    // can sign in to.
    const pluginServers = entry?.mcpServerRefs?.filter((ref) =>
      catalog.mcpServers.some(
        (server) =>
          server.serverId === ref.serverId &&
          server.configId === ref.configId &&
          remoteControlCatalogMcpServerConnectable(server),
      ),
    );
    const mcpOnlyPlugin =
      entry !== undefined &&
      entry.mcpServerRefs !== undefined &&
      entry.cloudCapabilities.mcpOnly;
    const serverRefs =
      mcpOnlyPlugin && pluginServers !== undefined && pluginServers.length > 0
        ? pluginServers
        : undefined;
    const selected =
      selections?.pluginRefs.some(
        (ref) =>
          ref.marketplaceId === plugin.marketplaceId &&
          ref.pluginName === plugin.pluginName,
      ) === true ||
      (serverRefs !== undefined &&
        serverRefs.every((server) =>
          (selections?.mcpServerRefs ?? []).some(
            (ref) =>
              ref.serverId === server.serverId &&
              ref.configId === server.configId,
          ),
        ));
    const info = describe(key, plugin.name);
    // A curated plugin that brings account servers is ready once the draft
    // has it and every one of them is connected: a chat carries only
    // connected servers, including those that need no sign-in, which are
    // turned on by a request that can still be running or fail (REG-3030).
    const accountServers = pluginServers ?? [];
    const serversConnected = accountServers.every((ref) =>
      catalog.mcpServers.some(
        (server) =>
          server.serverId === ref.serverId &&
          server.configId === ref.configId &&
          server.connectionState === 'connected',
      ),
    );
    const connected =
      entry?.connectionState === 'connected' ||
      (selected &&
        (accountServers.length > 0
          ? serversConnected
          : entry?.connectionRequiresAuth === false ||
            entry?.memberSummary?.mcpServers === 0));
    // A tool already connected stays listed; nothing on its chip sets it up.
    if (!connected && !pluginAttachable(entry, serverRefs)) return [];
    return {
      id: `plugin:${JSON.stringify([plugin.marketplaceId, plugin.pluginName])}`,
      key,
      name: plugin.name,
      description: plugin.description,
      href: pluginDetailPath(plugin.marketplaceId, plugin.pluginName),
      connected,
      pluginRef: {
        marketplaceId: plugin.marketplaceId,
        pluginName: plugin.pluginName,
      },
      ...(serverRefs === undefined ? {} : { mcpServerRefs: serverRefs }),
      rolePriority: info.rolePriority,
      prompts: info.prompts.length ? info.prompts : [info.fallback],
    };
  });
  for (const server of catalog.mcpServers) {
    if (!remoteControlCatalogMcpServerConnectable(server)) continue;
    const key = canonicalName(server.serverName);
    const info = describe(key, server.serverName);
    rows.push({
      id: `mcp:${JSON.stringify([server.serverId, server.configId])}`,
      mcpServerRef: { serverId: server.serverId, configId: server.configId },
      key,
      name: server.serverName,
      description: server.description,
      href: mcpServerDetailPath(server.serverId),
      connected: server.connectionState === 'connected',
      rolePriority: info.rolePriority,
      prompts: info.prompts.length ? info.prompts : [info.fallback],
    });
  }
  // One chip per tool, as on desktop. The same tool reaches the catalog as a
  // plugin from each marketplace and as the curated MCP server. Connected
  // rows come before unconnected ones; within each, the curated server comes
  // before the plugin listings; the first in catalog order settles the rest.
  const rank = (row: OnboardingTool): number =>
    (row.connected ? 0 : 2) + (row.mcpServerRef ? 0 : 1);
  const byKey = new Map<string, OnboardingTool>();
  for (const row of rows) {
    const current = byKey.get(row.key);
    if (!current || rank(row) < rank(current)) byKey.set(row.key, row);
  }
  return [...byKey.values()]
    .filter(
      (row) =>
        (technical ||
          !['github', 'linear', 'datadog', 'vercel'].includes(row.key)) &&
        (order.includes(row.key) || row.connected),
    )
    .sort((a, b) => {
      const rank = (key: string) =>
        order.includes(key) ? order.indexOf(key) : order.length;
      return rank(a.key) - rank(b.key) || a.id.localeCompare(b.id);
    });
}

type ToolAttachment = Pick<
  OnboardingTool,
  'pluginRef' | 'mcpServerRef' | 'mcpServerRefs'
>;

/**
 * What a tool attaches to a chat: its plugin, its MCP server, or an MCP-only
 * plugin's servers.
 */
export function toolSelections(
  tool: ToolAttachment,
): Pick<RemoteControlChatTabPluginSelections, 'pluginRefs' | 'mcpServerRefs'> {
  if (tool.mcpServerRefs !== undefined)
    return { pluginRefs: [], mcpServerRefs: [...tool.mcpServerRefs] };
  return {
    pluginRefs: tool.pluginRef ? [tool.pluginRef] : [],
    mcpServerRefs: tool.mcpServerRef ? [tool.mcpServerRef] : [],
  };
}

/**
 * `selections` with what the tool attaches added, or `selections` itself
 * when it already has all of it: what Set up saves to the draft.
 */
export function selectionsWithTool(
  selections: RemoteControlChatTabPluginSelections | undefined,
  tool: ToolAttachment,
): RemoteControlChatTabPluginSelections {
  const base = selections ?? {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
  };
  const attached = toolSelections(tool);
  const pluginRefs = attached.pluginRefs.filter(
    (pluginRef) =>
      !base.pluginRefs.some(
        (ref) =>
          ref.marketplaceId === pluginRef.marketplaceId &&
          ref.pluginName === pluginRef.pluginName,
      ),
  );
  const mcpServerRefs = (attached.mcpServerRefs ?? []).filter(
    (server) =>
      !(base.mcpServerRefs ?? []).some(
        (ref) =>
          ref.serverId === server.serverId && ref.configId === server.configId,
      ),
  );
  if (pluginRefs.length === 0 && mcpServerRefs.length === 0) return base;
  return {
    ...base,
    ...(pluginRefs.length > 0
      ? { pluginRefs: [...base.pluginRefs, ...pluginRefs] }
      : {}),
    ...(mcpServerRefs.length > 0
      ? { mcpServerRefs: [...(base.mcpServerRefs ?? []), ...mcpServerRefs] }
      : {}),
  };
}

export function connectedToolExamples(
  tools: readonly OnboardingTool[],
): OnboardingTool[] {
  return tools
    .filter((tool) => tool.connected)
    .sort((a, b) => Number(b.rolePriority) - Number(a.rolePriority));
}

/** The card's name for assistive tech; it shows no visible heading. */
export const ADVANCED_EXAMPLES_TITLE = 'Try an advanced example';

/**
 * Advanced examples, one entry per prompt. The checklist shows them as rows
 * of one card rather than as steps, as on desktop. Stable prompt ids retain
 * progress when role or connection ordering changes.
 */
export function advancedChecklistSteps(
  tools: readonly OnboardingTool[],
  canPlan: boolean,
  roles: readonly ProfileRoleId[],
): ToolExampleStep[] {
  const connected = connectedToolExamples(tools);
  if (connected.length === 0)
    return GENERIC_FALLBACK_PROMPTS[
      canPlan && isTechnicalProfile(roles) ? 'chat' : 'cowork'
    ].map((prompt) => ({
      id: `advanced:${prompt.id}`,
      title: ADVANCED_EXAMPLES_TITLE,
      label: prompt.text,
      kind: 'advanced',
      prompt: prompt.text,
    }));
  const steps: ToolExampleStep[] = [];
  // Round-robin, as on desktop: try each connected tool before repeating one.
  for (
    let index = 0;
    connected.some((tool) => index < tool.prompts.length);
    index++
  ) {
    for (const tool of connected) {
      const prompt = tool.prompts[index];
      if (prompt)
        steps.push({
          id: `advanced:${tool.id}:${encodeURIComponent(prompt)}`,
          title: ADVANCED_EXAMPLES_TITLE,
          label: prompt,
          kind: 'advanced',
          prompt,
          pluginRef: tool.pluginRef,
          mcpServerRef: tool.mcpServerRef,
          tool: { key: tool.key, name: tool.name },
        });
    }
  }
  return steps;
}
