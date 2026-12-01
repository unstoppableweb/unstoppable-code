import type { LDContext } from '@launchdarkly/node-server-sdk';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import {
  buildApiUserFeatureFlagContext,
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import { serverOnlyVariation } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

const MCP_SERVER_FLAG = SERVER_ONLY_FEATURE_FLAGS.mcpServer;
const MCP_REMOTE_CONTROL_FLAG = SERVER_ONLY_FEATURE_FLAGS.mcpRemoteControl;

export const MCP_SERVER_FLAG_KEY = MCP_SERVER_FLAG.key;
export const MCP_REMOTE_CONTROL_FLAG_KEY = MCP_REMOTE_CONTROL_FLAG.key;

/**
 * The hermetic E2E stack keeps these surfaces off unless a spec opts in: with
 * the marker set outside a production build, the opt-in alone decides (`1` on,
 * anything else, unset included, off); otherwise `null` defers to the flag.
 * Each switch read sits inside its own `NODE_ENV` expression so a production
 * build strips the name (CAN-8179). Production E2E uses the local LaunchDarkly
 * stub instead of runtime env reads.
 */
function mcpServerE2eOverride(): boolean | null {
  return process.env.NODE_ENV !== 'production' &&
    process.env.CANOPY_PORTAL_E2E === '1'
    ? process.env.CANOPY_PORTAL_E2E_MCP_SERVER === '1'
    : null;
}

function mcpRemoteControlE2eOverride(): boolean | null {
  return process.env.NODE_ENV !== 'production' &&
    process.env.CANOPY_PORTAL_E2E === '1'
    ? process.env.CANOPY_PORTAL_E2E_MCP_REMOTE_CONTROL === '1'
    : null;
}

export function isMcpServerEnabledFor(context: LDContext): Promise<boolean> {
  const override = mcpServerE2eOverride();
  if (override !== null) return Promise.resolve(override);
  return serverOnlyVariation(MCP_SERVER_FLAG.key, context);
}

/**
 * The environment-level gate for routes that have no user: public OAuth and
 * protected-resource metadata, token and revocation. A stable anonymous
 * context, so a per-user rollout must also target this context key.
 */
export function isMcpServerEnabledForEnvironment(): Promise<boolean> {
  return isMcpServerEnabledFor({
    kind: 'user',
    key: MCP_SERVER_FLAG.key,
    anonymous: true,
  });
}

export function isMcpServerEnabledForApiUser(
  user: CurrentCanopyApiUser,
): Promise<boolean> {
  return isMcpServerEnabledFor(buildApiUserFeatureFlagContext(user));
}

export async function isMcpServerEnabledForBrowserUser(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  if (mcpServerE2eOverride() === false) return false;
  return isMcpServerEnabledFor(await buildBrowserUserFeatureFlagContext(user));
}

export function isMcpRemoteControlEnabledFor(
  context: LDContext,
): Promise<boolean> {
  const override = mcpRemoteControlE2eOverride();
  if (override !== null) return Promise.resolve(override);
  return serverOnlyVariation(MCP_REMOTE_CONTROL_FLAG.key, context);
}

export function isMcpRemoteControlEnabledForApiUser(
  user: CurrentCanopyApiUser,
): Promise<boolean> {
  return isMcpRemoteControlEnabledFor(buildApiUserFeatureFlagContext(user));
}

export async function isMcpRemoteControlEnabledForBrowserUser(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  if (mcpRemoteControlE2eOverride() === false) return false;
  return isMcpRemoteControlEnabledFor(
    await buildBrowserUserFeatureFlagContext(user),
  );
}
