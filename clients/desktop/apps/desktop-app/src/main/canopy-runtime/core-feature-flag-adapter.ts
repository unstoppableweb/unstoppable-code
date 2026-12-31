import type { CoreFeatureFlagHandlers } from '@canopy/core-runtime/feature-flag';
import {
  createDaemonFeatureFlagRelay,
  type FeatureFlagDaemonClient,
} from './daemon-feature-flags-route';

/*
 * `core.featureFlag.*` (CAN-4181) on Electron main's dispatcher. Core-daemon
 * runs the one evaluator (CAN-9905); main relays its clients' snapshot reads
 * and event streams to it, the core view only, and answers nothing in
 * process. Main-process gates read main's read-only mirror
 * (`feature-flags/service.ts`) of the same daemon state.
 */
export function createCoreFeatureFlagAdapter(
  session?: () => Promise<FeatureFlagDaemonClient>,
): CoreFeatureFlagHandlers {
  return createDaemonFeatureFlagRelay(session);
}
