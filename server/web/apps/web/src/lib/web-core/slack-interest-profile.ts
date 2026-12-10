import 'server-only';
import {
  CORE_SLACK_INTEREST_PROFILE_INSTRUCTIONS,
  SLACK_INTEREST_PROFILE_ERROR_CODES,
} from '@canopy/protocol/canopy-core';
import { readSlackAppId } from '@/lib/slack/config';
import { putSlackInterestProfile } from '@/lib/slack/interest-profiles';
import type { WebCoreSession } from './connections';
import { defineWebCoreOperation, refuse } from './operations';

/**
 * `core.slack.interestProfile.put` (CAN-9803): the signed-in person's Slack
 * interest profile, from their computer. A desktop key only (desktop main is
 * the only caller), an active non-guest account, while this web server has
 * Slack configured. The dispatcher runs `available` on every call. The terms
 * are stored encrypted and never logged.
 */

export const PUT_METHOD = 'core.slack.interestProfile.put';

function available(session: WebCoreSession): boolean {
  return (
    session.auth.kind === 'desktop-key' &&
    !session.user.isAnonymous &&
    session.user.status === 'ACTIVE' &&
    readSlackAppId() !== null
  );
}

export const WEB_CORE_SLACK_INTEREST_PROFILE_OPERATIONS = {
  [PUT_METHOD]: defineWebCoreOperation(
    PUT_METHOD,
    CORE_SLACK_INTEREST_PROFILE_INSTRUCTIONS[PUT_METHOD],
    async ({ session, params }) => {
      const outcome = await putSlackInterestProfile(
        session.user.id,
        params.terms,
        new Date(),
      );
      if (outcome.kind === 'not_linked')
        throw refuse(
          'failed_precondition',
          'Connect Slack before sharing what you work on.',
          { code: SLACK_INTEREST_PROFILE_ERROR_CODES.notLinked },
        );
      return {
        stored: outcome.stored,
        expiresAt:
          outcome.expiresAt === null ? null : outcome.expiresAt.getTime(),
      };
    },
    available,
  ),
};
