import { existsSync } from 'node:fs';
import type {
  CatalogHarnessId,
  CatalogPluginHarness,
  CatalogPluginHarnesses,
} from '@canopy/protocol/canopy-core';
import type {
  MarketplaceInfo,
  PluginInfo,
} from '@canopy/execution-engine/types/plugins';
import {
  cursorPluginFacetProvider,
  cursorPluginFacetSupport,
  cursorLoadsPluginMemberKind,
} from '@canopy/plugin-interop/cursor-support';
import { discoverCursorPluginMembers } from '@canopy/desktop-shared/node/cursor/capability-projection';
import {
  loadPluginManifest,
  readPluginMcpConfigObjects,
  resolvePluginInfoPath,
} from './plugin-resolver';

type PluginMember = CatalogPluginHarness['members'][number];

function providerAllowsPluginSupport(
  plugin: PluginInfo,
  provider: CatalogHarnessId,
): boolean {
  if (provider === 'opencode' || provider === 'antigravity') {
    return cursorPluginFacetSupport(plugin.facets).supported;
  }
  if (provider === 'codex') {
    return plugin.providerSupport.codex !== 'none';
  }
  return plugin.providerSupport.claude === 'native';
}

function providerHasInstalledPluginFacet(
  plugin: PluginInfo,
  provider: CatalogHarnessId,
): boolean {
  const projected = provider === 'opencode' || provider === 'antigravity';
  if (!projected && plugin.cachePath && existsSync(plugin.cachePath)) {
    return true;
  }
  const facets = projected
    ? [plugin.facets[cursorPluginFacetProvider(plugin.facets)]]
    : provider === 'codex'
      ? plugin.providerSupport.codex === 'native'
        ? [plugin.facets.codex]
        : [plugin.facets.codexCompatibility, plugin.facets.claude]
      : [plugin.facets.claude];
  return facets.some(
    (facet) =>
      facet !== undefined &&
      ((facet.cachePath !== undefined && existsSync(facet.cachePath)) ||
        (facet.installLocation.length > 0 &&
          existsSync(facet.installLocation))),
  );
}

function pluginMembersForProvider(
  plugin: PluginInfo,
  provider: CatalogHarnessId,
): PluginMember[] {
  const projected = provider === 'opencode' || provider === 'antigravity';
  const details = projected
    ? plugin.facets[cursorPluginFacetProvider(plugin.facets)]?.details
    : provider === 'codex'
      ? (plugin.facets.codex?.details ??
        plugin.facets.codexCompatibility?.details ??
        plugin.details)
      : (plugin.facets.claude?.details ?? plugin.details);
  if (!details) return [];

  const members: PluginMember[] = [];
  const seen = new Set<string>();
  for (const member of details.skills) {
    const key = `skill\0${member.name.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    members.push({
      kind: 'skill',
      name: member.name,
      description: member.description,
    });
  }
  const commands =
    projected &&
    !cursorLoadsPluginMemberKind(
      cursorPluginFacetProvider(plugin.facets),
      'commands',
    )
      ? []
      : details.commands;
  for (const member of commands) {
    const key = `command\0${member.name.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    members.push({
      kind: 'command',
      name: member.name,
      description: member.description,
    });
  }
  return members;
}

async function copilotHarness(
  marketplace: MarketplaceInfo,
  plugin: PluginInfo,
): Promise<CatalogPluginHarness> {
  const provider = plugin.facets.claude ? 'claude' : 'codex';
  const root = await resolvePluginInfoPath(
    plugin,
    marketplace,
    [],
    false,
    provider,
  );
  if (!root)
    return { supported: false, enabled: true, installed: false, members: [] };
  const members = discoverCursorPluginMembers(root, provider);
  const mcpServers = Object.keys(
    readPluginMcpConfigObjects(root, loadPluginManifest(root, provider)),
  ).length;
  return {
    supported: members.length > 0 || mcpServers > 0,
    enabled: true,
    installed: true,
    members: members.map((member) => ({
      kind: member.kind === 'plugin_skill' ? 'skill' : 'command',
      name: member.name,
      description:
        member.kind === 'plugin_skill'
          ? member.skill.description
          : member.command.description,
    })),
  };
}

function facetHarness(
  plugin: PluginInfo,
  provider: Exclude<CatalogHarnessId, 'copilot'>,
): CatalogPluginHarness {
  return {
    supported: providerAllowsPluginSupport(plugin, provider),
    enabled: !(
      provider === 'codex' &&
      plugin.providerSupport.codex === 'compat' &&
      plugin.codexCompatDisabled === true
    ),
    installed: providerHasInstalledPluginFacet(plugin, provider),
    members: pluginMembersForProvider(plugin, provider),
  };
}

export async function pluginHarnessFacts(
  marketplace: MarketplaceInfo,
  plugin: PluginInfo,
): Promise<CatalogPluginHarnesses> {
  return {
    claude: facetHarness(plugin, 'claude'),
    codex: facetHarness(plugin, 'codex'),
    ollama: facetHarness(plugin, 'ollama'),
    copilot: await copilotHarness(marketplace, plugin),
    opencode: facetHarness(plugin, 'opencode'),
    antigravity: facetHarness(plugin, 'antigravity'),
  };
}
