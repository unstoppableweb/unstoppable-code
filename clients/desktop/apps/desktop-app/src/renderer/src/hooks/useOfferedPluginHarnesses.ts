import { useMemo } from 'react';
import {
  offeredPluginHarnesses,
  type PluginHarnessId,
} from '@canopy/plugin-interop/harness-support';
import { useModelCatalogStore } from '@/stores/modelCatalogStore';

/**
 * The harnesses this build offers for plugins. The plugin page's Works with
 * table and New Customize's tile chips both list exactly these.
 */
export function useOfferedPluginHarnesses(): readonly PluginHarnessId[] {
  // Labs: listed only where Google models were discovered, as in the picker.
  const antigravity = useModelCatalogStore(
    (state) => (state.snapshot?.antigravity?.length ?? 0) > 0,
  );
  return useMemo(
    () =>
      offeredPluginHarnesses({
        cursor: true,
        copilot: true,
        opencode: true,
        antigravity,
      }),
    [antigravity],
  );
}
