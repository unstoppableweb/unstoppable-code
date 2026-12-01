import type { LDContext } from '@launchdarkly/node-server-sdk';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { variation } from './server';

/**
 * `canopy-desktop-cloud-chats` for the caller's own targeting context. It
 * gates reach-back (CAN-6176) with the account MCP connections flag; both
 * default off when LaunchDarkly is unconfigured or unavailable.
 */
export async function isDesktopCloudChatsEnabledFor(
  context: LDContext,
): Promise<boolean> {
  return (
    (await variation(
      CLIENT_FEATURE_FLAGS.canopyDesktopCloudChats.key,
      context,
    )) === true
  );
}
