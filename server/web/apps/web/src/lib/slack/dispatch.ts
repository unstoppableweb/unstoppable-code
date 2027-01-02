import 'server-only';
import type { PublishResult } from '@canopy/pubsub';
import {
  slackChannelDispatchJob,
  slackDispatchBinding,
} from '@/lib/messaging-channels/adapters/slack/dispatch-binding';
import {
  SLACK_PENDING_REACTION,
  SLACK_STOP_REACTION,
} from '@/lib/messaging-channels/adapters/slack/egress';
import {
  channelDispatchOutcomes,
  CHANNEL_DISPATCH_CLAIM_LEASE_MS,
  CHANNEL_DISPATCH_CLAIM_POLL_MS,
  CHANNEL_DISPATCH_MAX_ATTEMPTS,
  CHANNEL_DISPATCH_OUTDATED_AFTER_ATTEMPT,
  CHANNEL_DISPATCH_RATE_LIMIT_WAIT_MAX_MS,
  CHANNEL_DISPATCH_SEND_TIMEOUT_MS,
  CHANNEL_DISPATCH_SILENT_AFTER_MS,
  CHANNEL_DISPATCH_STALE_AFTER_MS,
  CHANNEL_DISPATCH_WORK_TIMEOUT_MS,
  classifyChannelSendRefusal,
  handleChannelDispatchJob,
  isChannelStopCommand,
  type ChannelSendRefusalClass,
} from '@/lib/messaging-channels/core/dispatch';
import type { SlackSessionOpenResult } from '@/lib/mcp-server/remotes/direct/slack-orchestrator';
import type {
  decryptSlackAgentPostText,
  SlackAgentThreadStore,
} from './agent-thread-store';
import type { SlackAttributionResolver } from './attribution';
import type {
  SlackConversationMembersCall,
  SlackMemberDispatchStore,
} from './channel-members';
import type { SlackBotToken } from './bot-token';
import type { SlackCopyContext } from './dispatch-copy';
import type { SlackDispatchJob } from './dispatch-publisher';
import type {
  SlackDispatchStore,
  SlackSetupNoticeStore,
} from './dispatch-store';
import type { SlackFollowUpDispatchStore } from './follow-up-store';
import type { SlackDispatchEventStore, SlackEventKey } from './event-store';
import type {
  SlackMentionInput,
  SlackMentionRefusalReason,
  SlackMentionTarget,
} from './link/resolve';
import type { SlackReplyJob } from './reply-publisher';
import type {
  SlackAgentSessionStatusTarget,
  SlackApiResult,
  SlackDispatchMetadata,
  SlackMessageBlock,
} from './web-api';

export { prepareSlackMentionText } from '@/lib/messaging-channels/adapters/slack/text';

export const SLACK_DISPATCH_STALE_AFTER_MS = CHANNEL_DISPATCH_STALE_AFTER_MS;
export const SLACK_DISPATCH_SILENT_AFTER_MS = CHANNEL_DISPATCH_SILENT_AFTER_MS;
export const SLACK_DISPATCH_CLAIM_LEASE_MS = CHANNEL_DISPATCH_CLAIM_LEASE_MS;
export const SLACK_DISPATCH_WORK_TIMEOUT_MS = CHANNEL_DISPATCH_WORK_TIMEOUT_MS;
export const SLACK_DISPATCH_SEND_TIMEOUT_MS = CHANNEL_DISPATCH_SEND_TIMEOUT_MS;
export const SLACK_DISPATCH_CLAIM_POLL_MS = CHANNEL_DISPATCH_CLAIM_POLL_MS;
export const SLACK_DISPATCH_RATE_LIMIT_WAIT_MAX_MS =
  CHANNEL_DISPATCH_RATE_LIMIT_WAIT_MAX_MS;
export const SLACK_DISPATCH_MAX_ATTEMPTS = CHANNEL_DISPATCH_MAX_ATTEMPTS;
export const SLACK_DISPATCH_OUTDATED_AFTER_ATTEMPT =
  CHANNEL_DISPATCH_OUTDATED_AFTER_ATTEMPT;
export const SLACK_DISPATCH_SLACK_CALL_TIMEOUT_MS = 5_000;

export const SLACK_DISPATCH_REACTION = SLACK_PENDING_REACTION;
export const SLACK_DISPATCH_STOP_REACTION = SLACK_STOP_REACTION;

export function isSlackStopCommand(text: string): boolean {
  return isChannelStopCommand(text);
}

export type SlackSendRefusalClass = ChannelSendRefusalClass;

export function classifySlackSendRefusal(
  reason: string | undefined,
): SlackSendRefusalClass {
  return classifyChannelSendRefusal('slack', reason);
}

export interface SlackDispatchContext {
  readonly deliveryAttempt: number;
  readonly signal: AbortSignal;
}

export interface SlackDispatchSlackApi {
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
  postEphemeral(
    token: string,
    message: {
      readonly channel: string;
      readonly user: string;
      readonly text: string;
      readonly threadTs?: string;
    },
  ): Promise<SlackApiResult>;
  addReaction(
    token: string,
    target: {
      readonly channel: string;
      readonly timestamp: string;
      readonly name: string;
    },
  ): Promise<SlackApiResult>;
  userInfo(token: string, user: string): Promise<SlackApiResult>;
  conversationMembers: SlackConversationMembersCall;
  setAgentSessionStatus(
    token: string,
    target: SlackAgentSessionStatusTarget,
  ): Promise<SlackApiResult>;
  findBotMessageWithKey(
    token: string,
    target: {
      readonly channel: string;
      readonly threadTs: string;
      readonly botUserId: string;
      readonly key: string;
      readonly oldest?: string;
    },
  ): Promise<
    'found' | 'not_found' | { readonly error: string; retryAfterMs?: number }
  >;
}

export interface SlackDispatchLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface SlackDispatchDeps {
  readonly events: SlackDispatchEventStore;
  readonly dispatches: SlackDispatchStore;
  readonly notices: SlackSetupNoticeStore;
  readonly followUps: SlackFollowUpDispatchStore;
  readonly agentThreads: SlackAgentThreadStore;
  readonly members: SlackMemberDispatchStore;
  resolve(input: SlackMentionInput): Promise<SlackMentionTarget>;
  markConnectionUsed(connectionId: number): Promise<void>;
  openSession(input: {
    readonly userId: number;
    readonly relayDeviceId: string;
    readonly online: boolean;
  }): Promise<SlackSessionOpenResult>;
  botToken(teamId: string, appId: string): Promise<SlackBotToken | null>;
  readonly slack: SlackDispatchSlackApi;
  readonly attribution: SlackAttributionResolver;
  publishReply(job: SlackReplyJob): Promise<PublishResult>;
  decryptText(key: SlackEventKey, textEnc: string, keyVersion: string): string;
  decryptAgentPost(
    post: Parameters<typeof decryptSlackAgentPostText>[0],
  ): string;
  readonly copy: SlackCopyContext;
  readonly logger: SlackDispatchLogger;
  now(): Date;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  newToken(): string;
}

export function slackDispatchOutcomes(): readonly string[] {
  const refusals: readonly SlackMentionRefusalReason[] = [
    'slack_unavailable',
    'not_installed',
    'not_linked',
    'team_mismatch',
    'not_enabled',
    'account_inactive',
    'connection_invalid',
    'client_disabled',
    'connection_paused',
    'connection_revoked',
    'connection_expired',
    'desktop_unpaired',
  ];
  return channelDispatchOutcomes(refusals);
}

export function handleSlackDispatchJob(
  job: SlackDispatchJob | null,
  context: SlackDispatchContext,
  deps: SlackDispatchDeps,
): Promise<'ack' | 'nack'> {
  return handleChannelDispatchJob(
    slackChannelDispatchJob(job),
    context,
    slackDispatchBinding(deps),
  );
}
