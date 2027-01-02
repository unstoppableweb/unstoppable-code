import 'server-only';
import {
  CORE_SLACK_MESSAGE_INSTRUCTIONS,
  SLACK_MESSAGE_SEND_ERROR_CODES,
  SLACK_MESSAGE_SEND_ERROR_KINDS,
} from '@canopy/protocol/canopy-core';
import { sendSlackAgentPost } from '@/lib/slack/agent-post';
import { readSlackAppId } from '@/lib/slack/config';
import type { WebCoreSession } from './connections';
import { defineWebCoreOperation, refuse } from './operations';

const SEND_METHOD = 'core.slack.message.send';

const RETRYABLE: ReadonlySet<string> = new Set([
  SLACK_MESSAGE_SEND_ERROR_CODES.rateLimited,
  SLACK_MESSAGE_SEND_ERROR_CODES.deliveryUnknown,
]);

function available(session: WebCoreSession): boolean {
  return (
    session.auth.kind === 'desktop-key' &&
    !session.user.isAnonymous &&
    session.user.status === 'ACTIVE' &&
    readSlackAppId() !== null
  );
}

export const WEB_CORE_SLACK_MESSAGE_SEND_OPERATIONS = {
  [SEND_METHOD]: defineWebCoreOperation(
    SEND_METHOD,
    CORE_SLACK_MESSAGE_INSTRUCTIONS[SEND_METHOD],
    async ({ session, params }) => {
      const outcome = await sendSlackAgentPost(session.user, params);
      if (outcome.kind === 'sent') {
        return {
          workspaceId: outcome.workspaceId,
          channelId: outcome.channelId,
          messageTs: outcome.messageTs,
          threadTs: outcome.threadTs,
          replayed: outcome.replayed,
        };
      }
      const delay =
        outcome.retryAfterMs === undefined
          ? {}
          : { delayMs: outcome.retryAfterMs };
      if (outcome.kind === 'unavailable')
        throw refuse('unavailable', "Slack couldn't be reached.", {
          retry: { kind: 'same_idempotency_key', ...delay },
        });
      throw refuse(
        SLACK_MESSAGE_SEND_ERROR_KINDS[outcome.code],
        'The Slack message was not sent.',
        {
          code: outcome.code,
          ...(RETRYABLE.has(outcome.code)
            ? { retry: { kind: 'same_idempotency_key' as const, ...delay } }
            : {}),
          ...(outcome.workspaces === undefined
            ? {}
            : {
                details: {
                  workspaces: outcome.workspaces.map((each) => ({ ...each })),
                },
              }),
        },
      );
    },
    available,
  ),
};
