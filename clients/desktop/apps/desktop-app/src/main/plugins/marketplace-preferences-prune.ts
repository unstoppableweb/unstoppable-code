import type { PreferencesData } from '@canopy/desktop-shared/types';
import { updatePreferencesFile } from '../lib/preferences-store';
import { pruneMarketplacePluginRefsFromValue } from './marketplace-plugin-ref-prune';
import { bumpGlobalPluginDefaultsRevision } from './plugin-defaults-revision';

const PLUGIN_SELECTION_KEYS = [
  'globalPluginSelections',
  'appAdvisorPluginSelections',
  'pipelineEditorPluginSelections',
  'branchNamingPluginSelections',
  'commitGenerationPluginSelections',
  'prGenerationPluginSelections',
  'worktreeSummaryPluginSelections',
] as const satisfies readonly (keyof PreferencesData)[];

export async function pruneMarketplaceRefsFromPreferences(
  marketplaceId: string,
): Promise<void> {
  let globalDefaultsChanged = false;
  await updatePreferencesFile(
    (latest) => {
      globalDefaultsChanged = false;
      const patch: Partial<PreferencesData> = {};
      let changed = false;
      for (const key of PLUGIN_SELECTION_KEYS) {
        const selections = structuredClone(latest[key]);
        if (pruneMarketplacePluginRefsFromValue(selections, marketplaceId)) {
          patch[key] = selections;
          changed = true;
        }
      }
      if (!changed) return null;
      globalDefaultsChanged = patch.globalPluginSelections !== undefined;
      return patch;
    },
    () => {
      if (globalDefaultsChanged) bumpGlobalPluginDefaultsRevision();
    },
  );
}
