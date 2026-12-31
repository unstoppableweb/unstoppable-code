import { evaluateBrowserUserServerFlag } from './browser-user-server-flag';
import {
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import { serverOnlyVariationReason } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

const FLAG = SERVER_ONLY_FEATURE_FLAGS.githubAppReviews;

export function isGitHubAppReviewsEnabledFor(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  return evaluateBrowserUserServerFlag(FLAG, user, 'GitHub App reviews');
}

export async function gitHubAppReviewsFlagReasonFor(
  user: BrowserFeatureFlagUser,
): Promise<string> {
  try {
    return await serverOnlyVariationReason(
      FLAG.key,
      await buildBrowserUserFeatureFlagContext(user),
    );
  } catch (error) {
    return `context_failed:${error instanceof Error ? error.message : String(error)}`;
  }
}
