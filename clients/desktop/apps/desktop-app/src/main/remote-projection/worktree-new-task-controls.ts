import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { getFeatureFlagService } from '../feature-flags';
import { peekCanopyCloudAccount } from '../lib/canopy-cloud-account-store';

const MODEL_ROUTING_CAPABILITY = 'model-routing-v1';

export function isDesktopModelRoutingSupported(): boolean {
  return (
    getFeatureFlagService().isEnabled(
      CLIENT_FEATURE_FLAGS.canopySharedAutoModelRouting.key,
    ) &&
    peekCanopyCloudAccount()?.capabilities.includes(
      MODEL_ROUTING_CAPABILITY,
    ) === true
  );
}
