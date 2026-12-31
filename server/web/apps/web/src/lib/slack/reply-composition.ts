import 'server-only';
import { randomUUID } from 'node:crypto';
import { WEB_BRANDS } from '@canopy/brand/web';
import { loggerFor } from '@/lib/logger';
import { loadHostedAdmissionUser } from '@/lib/mcp-server/remotes/direct/admission-user';
import type { HostedSessionPool } from '@/lib/mcp-server/remotes/direct/session-pool';
import { openSlackOrchestratorSession } from '@/lib/mcp-server/remotes/direct/slack-orchestrator';
import { slackAttributionResolver } from './attribution-composition';
import { getSlackBotToken } from './bot-token';
import type { SlackCopyContext } from './dispatch-copy';
import { CHANNEL_SLACK_REPLY_STORE } from './channel-tables/reply-store';
import { resolveSlackMentionTarget } from './link/resolve';
import {
  handleSlackReplyJob,
  SLACK_REPLY_READBACK_MAX_PAGES,
  SLACK_REPLY_READBACK_PAGE_LIMIT,
  SLACK_REPLY_SLACK_CALL_TIMEOUT_MS,
  type SlackReplyContext,
  type SlackReplyDeps,
} from './reply';
import { slackDispatchActionToolNames } from './reply-format';
import type { SlackReplyJob } from './reply-publisher';
import {
  createPrismaSlackRepliesBudget,
  createSlackRepliesNoteBinding,
} from './replies-budget';
import {
  addReaction,
  findKeyedBotMessage,
  postMessage,
  removeReaction,
  setAgentSessionStatus,
  updateMessage,
} from './web-api';
import { abortableSleep } from './worker-composition';

export interface SlackReplyConsumer {
  handle(
    job: SlackReplyJob | null,
    context: SlackReplyContext,
  ): Promise<'ack' | 'nack'>;
}

export function createSlackReplyConsumer(
  copy: SlackCopyContext,
  pool: HostedSessionPool,
  options: { readonly trackingEnabled: boolean } = { trackingEnabled: false },
): SlackReplyConsumer {
  const slackOptions = { timeoutMs: SLACK_REPLY_SLACK_CALL_TIMEOUT_MS };
  const dispatchActionToolNames = new Set(
    WEB_BRANDS.flatMap((brand) => [...slackDispatchActionToolNames(brand)]),
  );
  const repliesNotes = createSlackRepliesNoteBinding(
    createPrismaSlackRepliesBudget(),
  );
  const deps: SlackReplyDeps = {
    store: CHANNEL_SLACK_REPLY_STORE,
    resolve: (input) => resolveSlackMentionTarget(input),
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
      updateMessage: (token, message) =>
        updateMessage(token, message, slackOptions),
      findKeyedBotMessage: async (token, target) => {
        const found = await findKeyedBotMessage(token, target, {
          ...slackOptions,
          pageLimit: SLACK_REPLY_READBACK_PAGE_LIMIT,
          maxPages: SLACK_REPLY_READBACK_MAX_PAGES,
        });
        await repliesNotes.after(token, found);
        return found;
      },
      setAgentSessionStatus: (token, target) =>
        setAgentSessionStatus(token, target, slackOptions),
      addReaction: (token, target) => addReaction(token, target, slackOptions),
      removeReaction: (token, target) =>
        removeReaction(token, target, slackOptions),
    },
    copy,
    attribution: slackAttributionResolver(),
    dispatchActionToolNames,
    trackingEnabled: options.trackingEnabled,
    logger: loggerFor('slack/reply'),
    now: () => new Date(),
    sleep: abortableSleep,
    newToken: randomUUID,
  };
  return {
    handle: (job, context) => handleSlackReplyJob(job, context, deps),
  };
}
