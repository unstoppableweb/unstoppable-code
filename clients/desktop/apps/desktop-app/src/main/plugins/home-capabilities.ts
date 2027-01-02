import type {
  ChatTabPluginSelections,
  PluginSelectionTombstones,
} from '@canopy/desktop-shared/types';
import {
  discoverInheritedCursorCapabilities,
  emptyInheritedCursorCapabilities,
  type InheritedCursorCapabilities,
} from '@canopy/desktop-shared/node/cursor/inherited-capabilities';
import { resolveInheritedCursorRoots } from '@canopy/desktop-shared/node/cursor/inherited-roots';
import {
  inheritedClaudePluginRefs,
  type InheritedPluginRef,
} from '@canopy/desktop-shared/node/cursor/inherited-cursor-plugins';
import { readClaudeEnabledPlugins } from '@canopy/execution-engine/node/claude/claude-enabled-plugins';
import { loadMarketplacesCacheOnly } from './plugin-service';
import { readInstalledItemPolicy } from '../installed-items/installed-item-policy';

export interface HomeCapabilities {
  inherited: InheritedCursorCapabilities;
  inheritedPluginRefs: InheritedPluginRef[];
}

export async function discoverHomeCapabilities(input: {
  cwd: string;
  selections: ChatTabPluginSelections;
  tombstones?: PluginSelectionTombstones;
  signal?: AbortSignal;
}): Promise<HomeCapabilities> {
  input.signal?.throwIfAborted();
  const roots = resolveInheritedCursorRoots();
  let inherited = emptyInheritedCursorCapabilities();
  try {
    inherited = await discoverInheritedCursorCapabilities(roots);
  } catch (error) {
    input.signal?.throwIfAborted();
    // eslint-disable-next-line no-console
    console.error('[inherited-capabilities] discovery failed:', error);
  }
  input.signal?.throwIfAborted();
  const enabled = await readClaudeEnabledPlugins(
    roots.claudeConfigDir,
    input.cwd,
  );
  if (!enabled?.size) return { inherited, inheritedPluginRefs: [] };
  const marketplaces = await loadMarketplacesCacheOnly()
    .then((result) =>
      result.success && result.data ? result.data.marketplaces : [],
    )
    .catch(() => []);
  input.signal?.throwIfAborted();
  const inheritedPluginRefs = inheritedClaudePluginRefs(
    marketplaces,
    input.selections,
    input.tombstones,
    enabled,
    (await readInstalledItemPolicy()).disabledPluginRefs,
  );
  return { inherited, inheritedPluginRefs };
}
