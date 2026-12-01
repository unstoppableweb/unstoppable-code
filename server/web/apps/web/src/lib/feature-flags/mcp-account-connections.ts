import type { LDContext } from '@launchdarkly/node-server-sdk';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import {
  buildApiUserFeatureFlagContext,
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import { loggerFor } from '../logger';
import { variation } from './server';

export const MCP_ACCOUNT_CONNECTIONS_FLAG_KEY =
  'canopy-shared-mcp-account-connections';

/**
 * Shared gate for account-scoped MCP connections, evaluated for the caller's
 * own targeting context (browser session or API user).
 *
 * Test-only reachability seam, mirroring isCloudPluginMarketplacesEnabled: the
 * cloud E2E harness runs without a LaunchDarkly SDK key and both production
 * defaults fail closed (every connection route would 404). The paired marker +
 * opt-in lets the cloud specs exercise the routes without weakening either
 * fallback; the NODE_ENV gate keeps a stray env pair from becoming a
 * kill-switch bypass in a deployed environment.
 */
export async function isMcpAccountConnectionsEnabledFor(
  context: LDContext,
): Promise<boolean> {
  if (
    process.env.NODE_ENV !== 'production' &&
    process.env.CANOPY_PORTAL_E2E === '1' &&
    process.env.CANOPY_PORTAL_E2E_CLOUD_MCP_ACCOUNT_CONNECTIONS === '1'
  ) {
    return true;
  }
  return (await variation(MCP_ACCOUNT_CONNECTIONS_FLAG_KEY, context)) === true;
}

/** The same gate for an authenticated API user (bundle production, catalog reads). */
export function isMcpAccountConnectionsEnabled(
  user: CurrentCanopyApiUser,
): Promise<boolean> {
  return isMcpAccountConnectionsEnabledFor(
    buildApiUserFeatureFlagContext(user),
  );
}

/**
 * The same gate for a browser session user, for server-rendered pages. A
 * context failure resolves to the flag's fail-closed default.
 */
export async function isMcpAccountConnectionsEnabledForBrowserUser(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  try {
    return await isMcpAccountConnectionsEnabledFor(
      await buildBrowserUserFeatureFlagContext(user),
    );
  } catch (error) {
    loggerFor('feature-flags').warn(
      'Browser account MCP connections context failed',
      { error },
    );
    return false;
  }
}
