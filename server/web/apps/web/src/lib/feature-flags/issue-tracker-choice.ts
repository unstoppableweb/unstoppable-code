import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { hasIssueTrackerChoice } from '@canopy/protocol/issue-trackers';
import {
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import { variation } from './server';
import { prisma } from '@/lib/prisma';
import { loggerFor } from '../logger';

export async function isIssueTrackerChoiceEnabledForBrowserUser(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  if (!hasIssueTrackerChoice()) return false;
  try {
    return (
      (await variation(
        CLIENT_FEATURE_FLAGS.canopyDesktopIssueTrackerJira.key,
        await buildBrowserUserFeatureFlagContext(user),
      )) === true
    );
  } catch (error) {
    loggerFor('feature-flags').warn('Browser issue tracker context failed', {
      error,
    });
    return CLIENT_FEATURE_FLAGS.canopyDesktopIssueTrackerJira
      .launchDarklyEnabledUnavailableValue;
  }
}

export async function isIssueTrackerChoiceEnabledForUser(
  userExternalId: string,
): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { externalId: userExternalId },
    select: { externalId: true, email: true, name: true, role: true },
  });
  return user !== null && isIssueTrackerChoiceEnabledForBrowserUser(user);
}
