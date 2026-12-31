import { useMemo } from 'react';
import {
  offeredPluginHarnesses,
  type PluginHarnessId,
} from '@canopy/plugin-interop/harness-support';
import { useModelCatalogStore } from '@/stores/modelCatalogStore';

export function useOfferedPluginHarnesses(): readonly PluginHarnessId[] {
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
