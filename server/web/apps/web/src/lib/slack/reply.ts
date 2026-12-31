import 'server-only';
import {
  channelReplyOutcomes,
  CHANNEL_REPLY_ATTEMPT_CUTOFF,
  CHANNEL_REPLY_CALL_TIMEOUT_MS,
  CHANNEL_REPLY_CLAIM_LEASE_MS,
  CHANNEL_REPLY_DEADLINE_MS,
  CHANNEL_REPLY_EXPIRY_MS,
  CHANNEL_REPLY_NOT_FOUND_GRACE_MS,
  CHANNEL_REPLY_OPEN_TIMEOUT_MS,
  CHANNEL_REPLY_RATE_LIMIT_WAIT_MAX_MS,
  CHANNEL_REPLY_READBACK_AFTER_MS,
  CHANNEL_REPLY_READBACK_BEFORE_MS,
  CHANNEL_REPLY_READBACK_FLOOR_MS,
  CHANNEL_REPLY_RESULT_POLL_MS,
  CHANNEL_REPLY_WAIT_BUDGET_MS,
  CHANNEL_REPLY_WAIT_WINDOW_MS,
  CHANNEL_REPLY_WORK_TIMEOUT_MS,
  CHANNEL_TRACKING_BACKSTOP_MS,
  CHANNEL_TRACKING_CARD_EDIT_FLOOR_MS,
  CHANNEL_TRACKING_MAX_MS,
  CHANNEL_TRACKING_POST_CAP,
  CHANNEL_TRACKING_UPDATE_ATTEMPTS_MAX,
  CHANNEL_TRACKING_UPDATES_PER_RUN,
  handleChannelReplyJob,
} from '@/lib/messaging-channels/core/reply';
import {
  slackReplyBinding,
  slackReplyKeyOf,
} from '@/lib/messaging-channels/adapters/slack/reply-binding';
import type { SlackSessionOpenResult } from '@/lib/mcp-server/remotes/direct/slack-orchestrator';
import type { SlackAttributionResolver } from './attribution';
import type { SlackBotToken } from './bot-token';
import type { SlackCopyContext } from './dispatch-copy';
import type { SlackMentionInput, SlackMentionTarget } from './link/resolve';
import { SLACK_STATUS_LINE_MAX } from './reply-format';
import type { SlackReplyJob } from './reply-publisher';
import type { SlackReplyStore } from './reply-store';
import type {
  SlackAgentSessionStatusTarget,
  SlackApiResult,
  SlackDispatchMetadata,
  SlackKeyedMessageResult,
  SlackKeyedMessageTarget,
  SlackMessageBlock,
} from './web-api';

export {
  cardBase,
  cardText,
} from '@/lib/messaging-channels/adapters/slack/text';

export const SLACK_REPLY_WAIT_BUDGET_MS = CHANNEL_REPLY_WAIT_BUDGET_MS;
export const SLACK_REPLY_OPEN_TIMEOUT_MS = CHANNEL_REPLY_OPEN_TIMEOUT_MS;
export const SLACK_REPLY_WORK_TIMEOUT_MS = CHANNEL_REPLY_WORK_TIMEOUT_MS;
export const SLACK_REPLY_CLAIM_LEASE_MS = CHANNEL_REPLY_CLAIM_LEASE_MS;
export const SLACK_REPLY_WAIT_WINDOW_MS = CHANNEL_REPLY_WAIT_WINDOW_MS;
export const SLACK_REPLY_RESULT_POLL_MS = CHANNEL_REPLY_RESULT_POLL_MS;
export const SLACK_REPLY_DEADLINE_MS = CHANNEL_REPLY_DEADLINE_MS;
export const SLACK_REPLY_ATTEMPT_CUTOFF = CHANNEL_REPLY_ATTEMPT_CUTOFF;
export const SLACK_REPLY_EXPIRY_MS = CHANNEL_REPLY_EXPIRY_MS;
export const SLACK_REPLY_NOT_FOUND_GRACE_MS = CHANNEL_REPLY_NOT_FOUND_GRACE_MS;
export const SLACK_REPLY_READBACK_FLOOR_MS = CHANNEL_REPLY_READBACK_FLOOR_MS;
export const SLACK_REPLY_READBACK_BEFORE_MS = CHANNEL_REPLY_READBACK_BEFORE_MS;
export const SLACK_REPLY_READBACK_AFTER_MS = CHANNEL_REPLY_READBACK_AFTER_MS;
export const SLACK_REPLY_READBACK_PAGE_LIMIT = 15;
export const SLACK_REPLY_READBACK_MAX_PAGES = 2;
export const SLACK_REPLY_RATE_LIMIT_WAIT_MAX_MS =
  CHANNEL_REPLY_RATE_LIMIT_WAIT_MAX_MS;
export const SLACK_REPLY_SLACK_CALL_TIMEOUT_MS = CHANNEL_REPLY_CALL_TIMEOUT_MS;
export const SLACK_REPLY_PENDING_REACTION = 'eyes';

export const SLACK_TRACKING_MAX_MS = CHANNEL_TRACKING_MAX_MS;
export const SLACK_TRACKING_BACKSTOP_MS = CHANNEL_TRACKING_BACKSTOP_MS;
export const SLACK_TRACKING_POST_CAP = CHANNEL_TRACKING_POST_CAP;
export const SLACK_TRACKING_UPDATES_PER_RUN = CHANNEL_TRACKING_UPDATES_PER_RUN;
export const SLACK_TRACKING_CARD_EDIT_FLOOR_MS =
  CHANNEL_TRACKING_CARD_EDIT_FLOOR_MS;
export const SLACK_TRACKING_UPDATE_ATTEMPTS_MAX =
  CHANNEL_TRACKING_UPDATE_ATTEMPTS_MAX;
export { SLACK_STATUS_LINE_MAX };

export interface SlackReplyContext {
  readonly deliveryAttempt: number | undefined;
  readonly signal: AbortSignal;
}

export interface SlackReplySlackApi {
  updateMessage(
    token: string,
    message: {
      readonly channel: string;
      readonly ts: string;
      readonly text: string;
      readonly blocks?: readonly SlackMessageBlock[];
    },
  ): Promise<SlackApiResult>;
  postMessage(
    token: string,
    message: {
      readonly channel: string;
      readonly text: string;
      readonly threadTs?: string;
      readonly metadata?: SlackDispatchMetadata;
      readonly blocks?: readonly SlackMessageBlock[];
    },
  ): Promise<SlackApiResult>;
  findKeyedBotMessage(
    token: string,
    target: SlackKeyedMessageTarget,
  ): Promise<SlackKeyedMessageResult>;
  setAgentSessionStatus(
    token: string,
    target: SlackAgentSessionStatusTarget,
  ): Promise<SlackApiResult>;
  addReaction(
    token: string,
    target: {
      readonly channel: string;
      readonly timestamp: string;
      readonly name: string;
    },
  ): Promise<SlackApiResult>;
  removeReaction(
    token: string,
    target: {
      readonly channel: string;
      readonly timestamp: string;
      readonly name: string;
    },
  ): Promise<SlackApiResult>;
}

export interface SlackReplyLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface SlackReplyDeps {
  readonly store: SlackReplyStore;
  resolve(input: SlackMentionInput): Promise<SlackMentionTarget>;
  openSession(input: {
    readonly userId: number;
    readonly relayDeviceId: string;
    readonly online: boolean;
  }): Promise<SlackSessionOpenResult>;
  botToken(teamId: string, appId: string): Promise<SlackBotToken | null>;
  readonly slack: SlackReplySlackApi;
  readonly copy: SlackCopyContext;
  readonly attribution: SlackAttributionResolver;
  readonly dispatchActionToolNames: ReadonlySet<string>;
  readonly trackingEnabled?: boolean;
  readonly logger: SlackReplyLogger;
  now(): Date;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  newToken(): string;
}

export function slackReplyOutcomes(): readonly string[] {
  return channelReplyOutcomes();
}

export function handleSlackReplyJob(
  job: SlackReplyJob | null,
  context: SlackReplyContext,
  deps: SlackReplyDeps,
): Promise<'ack' | 'nack'> {
  return handleChannelReplyJob(
    slackReplyKeyOf(job),
    context,
    slackReplyBinding(deps),
  );
}
