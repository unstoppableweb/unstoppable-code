import type { LDContext } from '@launchdarkly/node-server-sdk';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import {
  buildApiUserFeatureFlagContext,
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import { serverOnlyVariation } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

const FLAG = SERVER_ONLY_FEATURE_FLAGS.cloudAgentActions;

export const CLOUD_AGENT_ACTIONS_FLAG_KEY = FLAG.key;

/**
 * The hermetic E2E stack runs agent actions only for a spec that opts in
 * with `CANOPY_PORTAL_E2E_CLOUD_AGENT_ACTIONS=1`, so every other cloud spec
 * keeps its bundles free of the built-in server. Null outside that stack.
 */
function e2eAgentActionsOverride(): boolean | null {
  if (
    process.env.NODE_ENV === 'production' ||
    process.env.CANOPY_PORTAL_E2E !== '1'
  ) {
    return null;
  }
  return process.env.CANOPY_PORTAL_E2E_CLOUD_AGENT_ACTIONS === '1';
}

export function isCloudAgentActionsEnabledFor(
  context: LDContext,
): Promise<boolean> {
  const override = e2eAgentActionsOverride();
  if (override !== null) return Promise.resolve(override);
  return serverOnlyVariation(FLAG.key, context);
}

/** The gate for the cloud chat owner a cowork session credential names. */
export function isCloudAgentActionsEnabledForApiUser(
  user: CurrentCanopyApiUser,
): Promise<boolean> {
  return isCloudAgentActionsEnabledFor(buildApiUserFeatureFlagContext(user));
}

/** The same gate for a chat owner acting through a browser session. */
export async function isCloudAgentActionsEnabledForBrowserUser(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  if (e2eAgentActionsOverride() === false) return false;
  return isCloudAgentActionsEnabledFor(
    await buildBrowserUserFeatureFlagContext(user),
  );
}
