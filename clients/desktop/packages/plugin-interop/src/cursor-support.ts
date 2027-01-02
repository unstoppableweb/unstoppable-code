export type CursorPluginProvider = 'claude' | 'codex';

export const CURSOR_PLUGIN_SKILL_ROOT_MODE = 'children-only';

export interface CursorPluginFacetPresence {
  claude?: unknown;
  codex?: unknown;
  codexCompatibility?: unknown;
}

export function cursorPluginFacetProvider(
  facets: CursorPluginFacetPresence,
): CursorPluginProvider {
  return facets.claude ? 'claude' : 'codex';
}

export interface CursorLoadablePluginDetails {
  mcpServers: readonly unknown[];
  skills: readonly unknown[];
  commands: readonly unknown[];
}

export type CursorLoadablePluginMemberKind = keyof CursorLoadablePluginDetails;

export const CURSOR_LOADABLE_PLUGIN_MEMBER_KINDS: readonly CursorLoadablePluginMemberKind[] =
  ['mcpServers', 'skills', 'commands'];

export function cursorLoadsPluginMemberKind(
  provider: CursorPluginProvider,
  kind: CursorLoadablePluginMemberKind,
): boolean {
  return kind !== 'commands' || provider === 'claude';
}

export interface CursorPluginFacetSupport {
  provider: CursorPluginProvider;
  supported: boolean;
}

interface CursorPluginFacets extends CursorPluginFacetPresence {
  claude?: { details?: CursorLoadablePluginDetails | null } | undefined;
  codex?: { details?: CursorLoadablePluginDetails | null } | undefined;
}

export function cursorPluginFacetSupport(
  facets: CursorPluginFacets,
): CursorPluginFacetSupport {
  const provider = cursorPluginFacetProvider(facets);
  const details = facets[provider]?.details;
  if (!details) return { provider, supported: false };
  return {
    provider,
    supported: CURSOR_LOADABLE_PLUGIN_MEMBER_KINDS.some(
      (kind) =>
        cursorLoadsPluginMemberKind(provider, kind) && details[kind].length > 0,
    ),
  };
}
