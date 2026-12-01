import type { LDContext } from '@launchdarkly/node-server-sdk';
import { serverOnlyVariation } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

const WINDOWS_DOWNLOAD_FLAG = SERVER_ONLY_FEATURE_FLAGS.windowsDownloadEnabled;

const ANONYMOUS_CONTEXT: LDContext = {
  kind: 'user',
  key: 'anonymous-web-windows-download',
  anonymous: true,
};

/**
 * Anonymous evaluation of the Windows-download rollout gate. The only download
 * resolver route (`GET /api/download`) is public and has no session to target,
 * so the flag is evaluated with a stable anonymous LaunchDarkly context — a
 * coarse global rollout toggle rather than per-user targeting. This single
 * helper backs the Windows-visibility decision for every caller, including
 * authed dashboard users hitting the shared public endpoint.
 */
export async function isWindowsDownloadEnabledForAnonymous(): Promise<boolean> {
  return serverOnlyVariation(WINDOWS_DOWNLOAD_FLAG.key, ANONYMOUS_CONTEXT);
}
