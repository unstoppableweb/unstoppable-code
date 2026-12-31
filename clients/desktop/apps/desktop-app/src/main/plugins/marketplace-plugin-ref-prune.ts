export { pruneMarketplacePluginRefsFromValue } from '@canopy/core-runtime/node/chat/history-selections';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function inheritedPluginLayersOf(
  parsed: unknown,
): Record<string, unknown> {
  if (!isRecord(parsed)) return {};
  return structuredClone({
    defaultPluginSelections: parsed.defaultPluginSelections,
    disabledGlobalPluginSelections: parsed.disabledGlobalPluginSelections,
    globalPluginSelections: parsed.globalPluginSelections,
    mcpScopeFills: parsed.mcpScopeFills,
  });
}
