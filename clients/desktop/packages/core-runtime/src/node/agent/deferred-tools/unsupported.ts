import type {
  CatalogEntry,
  CatalogPluginHarnesses,
  DeferredToolsProvider,
} from '@canopy/protocol/canopy-core';
import { CUSTOMIZE_LABEL } from '@canopy/protocol/ui-labels';

export const MAX_UNSUPPORTED_DEFERRED_MATCHES = 5;

export interface DeferredUnsupportedMatch {
  kind: 'skill' | 'plugin' | 'mcp';
  name: string;
  reason: string;
}

const PROVIDER_LABELS: Record<DeferredToolsProvider, string> = {
  claude: 'Claude',
  codex: 'Codex',
  ollama: 'Ollama',
  opencode: 'OpenCode',
  copilot: 'Copilot',
  antigravity: 'Antigravity',
};

export function pluginInstalledFor(
  harnesses: CatalogPluginHarnesses,
  provider: DeferredToolsProvider,
): boolean {
  const own = harnesses[provider];
  if (own === undefined) return false;
  if (own.supported || provider === 'copilot') return own.installed;
  return (
    harnesses.claude.installed ||
    harnesses.codex.installed ||
    harnesses.opencode.installed ||
    harnesses.antigravity?.installed === true
  );
}

export function unsupportedPluginReason(
  provider: DeferredToolsProvider,
  harness: { readonly supported: boolean },
): string {
  if (provider === 'copilot')
    return 'This plugin has no installed skills, commands, or MCP servers supported by Copilot.';
  const label = PROVIDER_LABELS[provider];
  if (harness.supported)
    return `This plugin works with ${label}, but it's turned off there. To use it, turn it on for ${label} on the plugin's page in ${CUSTOMIZE_LABEL}.`;
  return `This plugin is installed, but it doesn't work with ${label}. To reach its service from ${label}, add the service's own MCP server in ${CUSTOMIZE_LABEL}, or switch this chat to a model the plugin works with.`;
}

export function unusableMcpServerReason({
  name,
  availability,
  content,
}: Pick<CatalogEntry, 'name' | 'availability' | 'content'>):
  | string
  | undefined {
  if (content.kind !== 'mcp_server' || availability === 'available')
    return undefined;
  if (availability === 'disabled')
    return `The MCP server "${name}" is turned off. Turn it on in MCP Servers.`;
  return availability === 'auth_required' &&
    content.connectionState !== 'not_connected'
    ? `The login for the MCP server "${name}" has expired. Tell the person to log in again in MCP Servers.`
    : `Connect "${name}" in MCP Servers.`;
}

export function unsupportedDeferredMatches(
  items: readonly {
    readonly kind: DeferredUnsupportedMatch['kind'];
    readonly name: string;
    readonly status: string;
    readonly reason?: string;
  }[],
): DeferredUnsupportedMatch[] {
  return items
    .flatMap(({ kind, name, status, reason }) =>
      status === 'unsupported' && reason ? [{ kind, name, reason }] : [],
    )
    .slice(0, MAX_UNSUPPORTED_DEFERRED_MATCHES);
}
