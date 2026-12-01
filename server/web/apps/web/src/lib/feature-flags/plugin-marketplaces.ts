import { serverOnlyVariation } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

const CLOUD_PLUGIN_MARKETPLACES_FLAG =
  SERVER_ONLY_FEATURE_FLAGS.cloudPluginMarketplacesEnabled;

/** Fail-closed launch gate for cloud marketplace ingest and consumption. */
export async function isCloudPluginMarketplacesEnabled(): Promise<boolean> {
  // Test-only reachability seam for the cloud marketplace gate: the
  // cloud E2E harness runs without a LaunchDarkly SDK key and both production
  // defaults fail closed (every marketplace route would 404). The paired
  // marker + opt-in lets the cloud specs exercise the ingest routes without
  // weakening either fallback; the NODE_ENV gate keeps a stray env pair from
  // becoming a kill-switch bypass in a deployed environment.
  if (
    process.env.NODE_ENV !== 'production' &&
    process.env.CANOPY_PORTAL_E2E === '1' &&
    process.env.CANOPY_PORTAL_E2E_CLOUD_PLUGIN_MARKETPLACES === '1'
  ) {
    return true;
  }
  return serverOnlyVariation(CLOUD_PLUGIN_MARKETPLACES_FLAG.key, {
    kind: 'user',
    key: 'cloud-plugin-marketplaces',
    anonymous: true,
  });
}
