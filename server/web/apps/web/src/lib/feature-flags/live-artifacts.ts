import 'server-only';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { prisma } from '@/lib/prisma';
import {
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import { loggerFor } from '../logger';
import { variation } from './server';

const FLAG = CLIENT_FEATURE_FLAGS.canopySharedLiveArtifacts;

export async function isLiveArtifactsEnabledFor(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  try {
    return await variation(
      FLAG.key,
      await buildBrowserUserFeatureFlagContext(user),
    );
  } catch (error) {
    loggerFor('feature-flags').warn('Live artifacts flag context failed', {
      error,
    });
    return FLAG.launchDarklyEnabledUnavailableValue;
  }
}

export async function isLiveArtifactsEnabledForUserId(
  userId: number,
): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, externalId: true, email: true, name: true, role: true },
  });
  return user === null ? false : isLiveArtifactsEnabledFor(user);
}
