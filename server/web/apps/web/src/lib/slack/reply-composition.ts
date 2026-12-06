// ---------------------------------------------------------------------------
// The Slack reply consumer's production wiring (CAN-7608): the Prisma reply
// store, the mention resolver, the worker's shared session pool, the bot token
// read and the Slack Web API client. The Slack worker loads this with a
// dynamic import after its secrets are mounted.
// ---------------------------------------------------------------------------

import 'server-only';
import { randomUUID } from 'node:crypto';
import { WEB_BRANDS } from '@canopy/brand/web';
import { loggerFor } from '@/lib/logger';
import { loadHostedAdmissionUser } from '@/lib/mcp-server/remotes/direct/admission-user';
import type { HostedSessionPool } from '@/lib/mcp-server/remotes/direct/session-pool';
import { openSlackOrchestratorSession } from '@/lib/mcp-server/remotes/direct/slack-orchestrator';
import { getSlackBotToken } from './bot-token';
import type { SlackCopyContext } from './dispatch-copy';
import { readSlackTableMode, type SlackTableMode } from './channel-tables/mode';
import { slackReplyStoreFor } from './channel-tables/stores';
import {
  resolveSlackMentionTarget,
  slackResolverDepsFor,
} from './link/resolve';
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

/**
 * The reply consumer over the worker's shared session `pool`.
 * `trackingEnabled` is true only while the tracking waker runs (the reply
 * publisher is configured); without it, no row starts work tracking.
 */
export function createSlackReplyConsumer(
  copy: SlackCopyContext,
  pool: HostedSessionPool,
  options: { readonly trackingEnabled: boolean } = { trackingEnabled: false },
): SlackReplyConsumer {
  const slackOptions = { timeoutMs: SLACK_REPLY_SLACK_CALL_TIMEOUT_MS };
  // The paired computer records `DispatchAction` under its own build's tool
  // namespace, which need not be the Slack bot's brand, so every web brand's
  // names count. Each brand's namespace is distinct, so none matches another
  // tool.
  const dispatchActionToolNames = new Set(
    WEB_BRANDS.flatMap((brand) => [...slackDispatchActionToolNames(brand)]),
  );
  // The read-back's `conversations.replies` calls spend the workspace's
  // shared thread-read budget (CAN-7749): each is noted after it settles. A
  // note never fails or changes the read-back; it waits at most its lock
  // timeout.
  const repliesNotes = createSlackRepliesNoteBinding(
    createPrismaSlackRepliesBudget(),
  );
  // One table set per job (CAN-9008): the row's ids and its link id are
  // that set's.
  const depsFor = (mode: SlackTableMode): SlackReplyDeps => ({
    store: slackReplyStoreFor(mode),
    resolve: (input) =>
      resolveSlackMentionTarget(input, { deps: slackResolverDepsFor(mode) }),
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
      removeReaction: (token, target) =>
        removeReaction(token, target, slackOptions),
    },
    copy,
    dispatchActionToolNames,
    trackingEnabled: options.trackingEnabled,
    logger: loggerFor('slack/reply'),
    now: () => new Date(),
    sleep: abortableSleep,
    newToken: randomUUID,
  });
  const deps = { slack: depsFor('slack'), channel: depsFor('channel') };
  return {
    handle: async (job, context) =>
      handleSlackReplyJob(job, context, deps[await readSlackTableMode()]),
  };
}
