// ---------------------------------------------------------------------------
// The Slack dispatch consumer's production wiring (CAN-7607): the channel stores,
// the mention resolver, the worker's shared session pool (owned by
// `worker-composition.ts`, CAN-7608), the bot token read,
// the Slack Web API client and the reply publisher. The Slack worker loads
// this with a dynamic import after its secrets are mounted, so every module
// that reads the environment sees them.
// ---------------------------------------------------------------------------

import 'server-only';
import { randomUUID } from 'node:crypto';
import { resolveBrandById } from '@/lib/brand';
import { loggerFor } from '@/lib/logger';
import { loadHostedAdmissionUser } from '@/lib/mcp-server/remotes/direct/admission-user';
import type { HostedSessionPool } from '@/lib/mcp-server/remotes/direct/session-pool';
import { openSlackOrchestratorSession } from '@/lib/mcp-server/remotes/direct/slack-orchestrator';
import { touchConnectionLastUsed } from '@/lib/oauth-server/bearer';
import { canonicalOriginFor } from '@/lib/oauth-server/issuer';
import { slackAttributionResolver } from './attribution-composition';
import { getSlackBotToken } from './bot-token';
import { abortableSleep } from './worker-composition';
import type { SlackCopyContext } from './dispatch-copy';
import {
  handleSlackDispatchJob,
  SLACK_DISPATCH_SLACK_CALL_TIMEOUT_MS,
  type SlackDispatchContext,
  type SlackDispatchDeps,
} from './dispatch';
import type { SlackDispatchJob } from './dispatch-publisher';
import {
  createPrismaSlackRepliesBudget,
  createSlackRepliesNoteBinding,
} from './replies-budget';
import { CHANNEL_SLACK_MEMBER_STORE } from './channel-tables/member-store';
import {
  CHANNEL_SLACK_DISPATCH_EVENT_STORE,
  CHANNEL_SLACK_DISPATCH_STORE,
  CHANNEL_SLACK_FOLLOW_UP_STORE,
  CHANNEL_SLACK_SETUP_NOTICE_STORE,
} from './channel-tables/message-stores';
import { decryptSlackEventText } from './event-store';
import { resolveSlackMentionTarget } from './link/resolve';
import {
  closeSlackReplyPublisher,
  publishSlackReplyJob,
} from './reply-publisher-composition';
import {
  addReaction,
  conversationMembers,
  findBotMessageWithKey,
  postEphemeral,
  postMessage,
  setAgentSessionStatus,
  userInfo,
} from './web-api';

/** The brand the Slack bot speaks for; the worker has no request host. */
export const SLACK_BOT_BRAND_ID = 'unstoppable-code';

/**
 * The bot's product name and link origin, or null when neither the brand's
 * canonical origin nor `BETTER_AUTH_URL` gives one. The consumer doesn't
 * start without it.
 */
export function resolveSlackBotCopyContext(
  env: NodeJS.ProcessEnv = process.env,
): SlackCopyContext | null {
  const brand = resolveBrandById(SLACK_BOT_BRAND_ID);
  if (brand === null) return null;
  let origin = canonicalOriginFor(SLACK_BOT_BRAND_ID, env);
  if (origin === null) {
    const authUrl = env.BETTER_AUTH_URL?.trim();
    if (authUrl) {
      try {
        origin = new URL(authUrl).origin;
      } catch {
        origin = null;
      }
    }
  }
  if (origin === null) return null;
  return { product: brand.displayName, origin: origin.replace(/\/+$/, '') };
}

export interface SlackDispatchConsumer {
  handle(
    job: SlackDispatchJob | null,
    context: SlackDispatchContext,
  ): Promise<'ack' | 'nack'>;
  /** Closes the reply publisher's own Pub/Sub client. */
  closePublisher(): Promise<void>;
}

/** The dispatch consumer over the worker's shared session `pool`. */
export function createSlackDispatchConsumer(
  copy: SlackCopyContext,
  pool: HostedSessionPool,
): SlackDispatchConsumer {
  const slackOptions = { timeoutMs: SLACK_DISPATCH_SLACK_CALL_TIMEOUT_MS };
  // The greeting dedupe's `conversations.replies` calls spend the workspace's
  // shared thread-read budget (CAN-7749): each is noted after it settles. A
  // note never fails or changes the read; it waits at most its lock timeout.
  const repliesNotes = createSlackRepliesNoteBinding(
    createPrismaSlackRepliesBudget(),
  );
  const deps: SlackDispatchDeps = {
    events: CHANNEL_SLACK_DISPATCH_EVENT_STORE,
    dispatches: CHANNEL_SLACK_DISPATCH_STORE,
    notices: CHANNEL_SLACK_SETUP_NOTICE_STORE,
    followUps: CHANNEL_SLACK_FOLLOW_UP_STORE,
    members: CHANNEL_SLACK_MEMBER_STORE,
    resolve: (input) => resolveSlackMentionTarget(input),
    markConnectionUsed: (connectionId) => touchConnectionLastUsed(connectionId),
    openSession: (input) =>
      openSlackOrchestratorSession(input, {
        loadUser: loadHostedAdmissionUser,
        pool: () => pool,
      }),
    botToken: async (teamId, appId) => {
      const token = await getSlackBotToken(teamId, appId);
      if (token !== null) repliesNotes.remember(token.botToken, teamId, appId);
      return token;
    },
    slack: {
      postMessage: (token, message) =>
        postMessage(token, message, slackOptions),
      postEphemeral: (token, message) =>
        postEphemeral(token, message, slackOptions),
      addReaction: (token, target) => addReaction(token, target, slackOptions),
      userInfo: (token, user) => userInfo(token, user, slackOptions),
      conversationMembers: (token, page) =>
        conversationMembers(token, page, slackOptions),
      setAgentSessionStatus: (token, target) =>
        setAgentSessionStatus(token, target, slackOptions),
      findBotMessageWithKey: async (token, target) => {
        const found = await findBotMessageWithKey(token, target, slackOptions);
        await repliesNotes.after(token, found);
        return found;
      },
    },
    attribution: slackAttributionResolver(),
    publishReply: publishSlackReplyJob,
    decryptText: decryptSlackEventText,
    copy,
    logger: loggerFor('slack/dispatch'),
    now: () => new Date(),
    sleep: abortableSleep,
    newToken: randomUUID,
  };
  return {
    handle: (job, context) => handleSlackDispatchJob(job, context, deps),
    closePublisher: closeSlackReplyPublisher,
  };
}
