import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import {
  buildApiUserFeatureFlagContext,
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import { loggerFor } from '../logger';
import {
  clientFlagUnconfiguredValue,
  isLaunchDarklyConfigured,
  variation,
} from './server';

const MODEL_ROUTING_FLAG = CLIENT_FEATURE_FLAGS.canopySharedAutoModelRouting;
const MODEL_ROUTING_CAPABILITY = 'model-routing-v1';

function modelRoutingE2eOverride(
  user: BrowserFeatureFlagUser,
): boolean | undefined {
  // Development-mode harness only: the `NODE_ENV` test in the same expression
  // as the switch reads lets a production build strip the whole seam,
  // scenario prefixes included (CAN-8179).
  if (
    process.env.NODE_ENV !== 'production' &&
    process.env.CANOPY_PORTAL_E2E === '1' &&
    process.env.CANOPY_PORTAL_E2E_MODEL_ROUTING_SCENARIOS === '1'
  ) {
    // The cloud E2E server is shared by all scenarios. These isolated seeded
    // principals let the browser suite exercise operation-boundary rollout
    // loss without a live LaunchDarkly project or another expensive Next
    // server.
    if (user.email.startsWith('model-routing-flag-off-')) return false;
    if (user.email.startsWith('model-routing-unavailable-')) {
      // Exercise the exact configured-but-unavailable contract value while
      // the unit suite covers the SDK failure that selects it.
      return MODEL_ROUTING_FLAG.launchDarklyEnabledUnavailableValue;
    }
  }
  return undefined;
}

function unavailableDefault(): boolean {
  return isLaunchDarklyConfigured()
    ? MODEL_ROUTING_FLAG.launchDarklyEnabledUnavailableValue
    : clientFlagUnconfiguredValue(MODEL_ROUTING_FLAG.key);
}

function warn(error: unknown): void {
  loggerFor('feature-flags').warn('Auto model routing flag failed', { error });
}

export async function isModelRoutingEnabledForApiUser(
  user: CurrentCanopyApiUser,
): Promise<boolean> {
  const e2eOverride = modelRoutingE2eOverride(user);
  if (e2eOverride !== undefined) return e2eOverride;
  try {
    return await variation(
      MODEL_ROUTING_FLAG.key,
      buildApiUserFeatureFlagContext(user),
    );
  } catch (error) {
    warn(error);
    return unavailableDefault();
  }
}

export async function isModelRoutingEnabledForBrowserUser(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  const e2eOverride = modelRoutingE2eOverride(user);
  if (e2eOverride !== undefined) return e2eOverride;
  try {
    return await variation(
      MODEL_ROUTING_FLAG.key,
      await buildBrowserUserFeatureFlagContext(user),
    );
  } catch (error) {
    warn(error);
    return unavailableDefault();
  }
}

export function applyModelRoutingCapability(
  capabilities: readonly string[],
  enabled: boolean,
): string[] {
  return enabled
    ? [...capabilities]
    : capabilities.filter(
        (capability) => capability !== MODEL_ROUTING_CAPABILITY,
      );
}
