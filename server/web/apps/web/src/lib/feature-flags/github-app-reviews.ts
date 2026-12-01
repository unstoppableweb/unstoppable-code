import { evaluateBrowserUserServerFlag } from './browser-user-server-flag';
import {
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import { serverOnlyVariationReason } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

const FLAG = SERVER_ONLY_FEATURE_FLAGS.githubAppReviews;

/**
 * Rollout gate for packaged code reviews posted as the GitHub App, evaluated
 * for the acting user: the session's signed-in user, or a cloud run's person.
 * The review approval policy service, the review publisher and the
 * `core.pullRequest.review.publish` operation's availability all use it. Only
 * a served `true` opens it; an unconfigured provider, an unavailable one and
 * a context that cannot be built are all off.
 */
export function isGitHubAppReviewsEnabledFor(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  return evaluateBrowserUserServerFlag(FLAG, user, 'GitHub App reviews');
}

/** The flag's evaluation reason for `user`, for logs only. Never throws. */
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
