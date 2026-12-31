import 'server-only';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { prisma } from '@/lib/prisma';
import {
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import { loggerFor } from '../logger';
import { variation } from './server';

const FLAG = CLIENT_FEATURE_FLAGS.canopySharedArtifactRename;

async function evaluate(
  load: () => Promise<BrowserFeatureFlagUser | null>,
): Promise<boolean> {
  try {
    const user = await load();
    if (user === null) return false;
    return await variation(
      FLAG.key,
      await buildBrowserUserFeatureFlagContext(user),
    );
  } catch (error) {
    loggerFor('feature-flags').warn('Artifact rename flag context failed', {
      error,
    });
    return FLAG.launchDarklyEnabledUnavailableValue;
  }
}

export function isSharedArtifactRenameEnabledFor(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  return evaluate(() => Promise.resolve(user));
}

export function isSharedArtifactRenameEnabledForUserId(
  userId: number,
): Promise<boolean> {
  return evaluate(() =>
    prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        externalId: true,
        email: true,
        name: true,
        role: true,
      },
    }),
  );
}
