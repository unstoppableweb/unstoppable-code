import { normalizeShareablePluginRef } from '@canopy/protocol/plugins';
import { isPublicCatalogPluginKey } from '@/lib/plugin-marketplaces/public-system-ids';

export interface PluginShareCatalogRef {
  marketplaceId: string;
  pluginKey: string;
}

/** Accept untrusted stored refs. Extra pin/identity fields cannot be discarded
 * by protocol normalization: they may describe a revision we cannot enrich. */
export function pluginShareCatalogRef(
  value: unknown,
): PluginShareCatalogRef | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return null;
  if (
    Object.keys(value).some(
      (key) => !['type', 'marketplace', 'plugin_name'].includes(key),
    )
  )
    return null;
  if (
    !('marketplace' in value) ||
    typeof value.marketplace !== 'object' ||
    value.marketplace === null ||
    Array.isArray(value.marketplace)
  )
    return null;
  const marketplaceKeys =
    'type' in value.marketplace && value.marketplace.type === 'github'
      ? ['type', 'repo']
      : ['type', 'id'];
  if (
    Object.keys(value.marketplace).some((key) => !marketplaceKeys.includes(key))
  )
    return null;
  try {
    const ref = normalizeShareablePluginRef(value);
    if (
      ref.type === 'skill' ||
      !isPublicCatalogPluginKey(ref.plugin_name) ||
      !('plugin_name' in value) ||
      value.plugin_name !== ref.plugin_name
    )
      return null;
    if (ref.type === 'codex_plugin') {
      // The identity is exact, including whitespace and case.
      if (
        !('id' in value.marketplace) ||
        value.marketplace.id !== 'openai-curated' ||
        ref.marketplace.id !== 'openai-curated'
      )
        return null;
      return { marketplaceId: 'openai-curated', pluginKey: ref.plugin_name };
    }
    if (ref.marketplace.type !== 'github') return null;
    const marketplaceId =
      ref.marketplace.repo === 'anthropics/claude-plugins-official'
        ? 'claude-plugins-official'
        : ref.marketplace.repo === 'anthropics/skills'
          ? 'anthropic-skills'
          : null;
    return marketplaceId ? { marketplaceId, pluginKey: ref.plugin_name } : null;
  } catch {
    return null;
  }
}
