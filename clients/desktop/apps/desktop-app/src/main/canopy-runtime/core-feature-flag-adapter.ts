import type { CoreFeatureFlagHandlers } from '@canopy/core-runtime/feature-flag';
import { createDaemonFeatureFlagRelay } from './daemon-feature-flags-route';

export function createCoreFeatureFlagAdapter(): CoreFeatureFlagHandlers {
  return createDaemonFeatureFlagRelay();
}
