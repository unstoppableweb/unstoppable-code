import { serverOnlyVariation } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

const CLOUD_PLUGIN_MARKETPLACES_FLAG =
  SERVER_ONLY_FEATURE_FLAGS.cloudPluginMarketplacesEnabled;

export async function isCloudPluginMarketplacesEnabled(): Promise<boolean> {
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
