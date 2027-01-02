import type { UnifiedPluginEntry } from '@canopy/ui-shared';

export function curatedLogoKey(entry: UnifiedPluginEntry): string | undefined {
  if (entry.ref.type === 'curated-mcp') return entry.ref.key;
  if (
    entry.ref.type === 'provider-connector' ||
    entry.ref.type === 'claude-code-mcp'
  )
    return entry.ref.curatedKey;
  if (entry.ref.type === 'local-mcp') return entry.ref.curatedKey;
  return undefined;
}
