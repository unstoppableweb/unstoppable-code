import type { PluginProviderSupport } from '@canopy/execution-engine/types/plugins';

export type PluginSelectorProviderScope =
  | 'claude'
  | 'codex'
  | 'ollama'
  | 'cursor'
  | 'copilot'
  | 'antigravity'
  | 'opencode'
  | 'mixed';

export function getUnsupportedReason(
  support: PluginProviderSupport | undefined,
  scope: PluginSelectorProviderScope,
): string | null {
  if (!support) return null;
  if (
    scope === 'mixed' ||
    scope === 'cursor' ||
    scope === 'copilot' ||
    scope === 'opencode'
  )
    return null;
  if (scope === 'codex') {
    if (support.codex !== 'none') return null;
    return 'Only available for Claude';
  }
  if (support.claude === 'native') return null;
  return 'Only available for Codex';
}
