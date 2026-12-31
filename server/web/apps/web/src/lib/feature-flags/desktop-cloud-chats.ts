import type { LDContext } from '@launchdarkly/node-server-sdk';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { variation } from './server';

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
