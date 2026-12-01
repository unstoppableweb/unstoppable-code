import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import { loggerFor } from '../logger';
import { errorLogFields } from '../slack/response';
import { variation } from './server';

const FLAG = CLIENT_FEATURE_FLAGS.canopyDesktopSlackOrchestratorRequests;

/**
 * Slack mentions for a signed-in person (`canopy-desktop-slack-orchestrator-requests`,
 * CAN-7606): whether they may link a Slack user to their account and computer,
 * and whether a mention of theirs resolves to that computer. The same flag
 * gates the desktop's Slack session (CAN-7604). Anonymous users never get it.
 * A context that cannot be built falls back as the flag's own unavailable
 * value does.
 */
export async function isSlackMentionsEnabledFor(
  user: BrowserFeatureFlagUser & { readonly isAnonymous: boolean },
): Promise<boolean> {
  if (user.isAnonymous) return false;
  try {
    return await variation(
      FLAG.key,
      await buildBrowserUserFeatureFlagContext(user),
    );
  } catch (error) {
    loggerFor('feature-flags').warn('Slack mentions flag context failed', {
      error,
    });
    return FLAG.launchDarklyEnabledUnavailableValue;
  }
}

/**
 * Whether the Slack events endpoint records and announces mentions from this
 * Slack workspace (`canopy-desktop-slack-orchestrator-requests`, CAN-7605).
 * The account is not known at ingress, so the workspace is the context:
 * `slack-team:<teamId>`, which a LaunchDarkly rule can target without
 * changing the desktop fallthrough. A thrown error answers the flag's
 * unavailable value (`false`); the endpoint bounds how long it waits
 * (`SLACK_MENTION_FLAG_TIMEOUT_MS` in `lib/slack/events.ts`) and treats a
 * slow answer the same way.
 */
export async function isSlackMentionIngressEnabled(
  teamId: string,
): Promise<boolean> {
  try {
    return await variation(FLAG.key, {
      kind: 'user',
      key: `slack-team:${teamId}`,
      anonymous: true,
    });
  } catch (error) {
    loggerFor('feature-flags').warn('Slack mention ingress flag failed', {
      ...errorLogFields(error),
    });
    return FLAG.launchDarklyEnabledUnavailableValue;
  }
}
