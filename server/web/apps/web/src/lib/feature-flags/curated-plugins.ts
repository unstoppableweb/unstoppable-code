import { serverOnlyVariation } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

const CURATED_PLUGIN_CATALOG_FLAG =
  SERVER_ONLY_FEATURE_FLAGS.curatedPluginCatalogEnabled;

/**
 * Launch gate for the v1 curated plugin catalog endpoints. Off means the list
 * route serves an empty catalog and the content route 404s, which the desktop
 * already treats as "no curated plugins" (no marketplace row, no sync writes
 * beyond cleanup of previously synced content).
 *
 * Evaluated with a stable service context rather than a per-user one: this is
 * a catalog-wide kill switch, not a per-user rollout. Admin authoring routes
 * are intentionally NOT gated so the internal hub can populate content before
 * launch.
 */
export async function isCuratedPluginCatalogEnabled(): Promise<boolean> {
  return serverOnlyVariation(CURATED_PLUGIN_CATALOG_FLAG.key, {
    kind: 'user',
    key: 'curated-plugin-catalog',
    anonymous: true,
  });
}
