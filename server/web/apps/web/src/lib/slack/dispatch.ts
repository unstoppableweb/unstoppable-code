// ---------------------------------------------------------------------------
// The Slack mention dispatch consumer (CAN-7607). One job names one recorded
// `app_mention`, one thread follow-up `message` (CAN-7832) or one direct
// message to the bot (`direct_message`, CAN-8124), by its triple. This is the
// one place that decides whether a mention may run on a paired computer: it
// claims the row, resolves the sender's link, sends the mention text to the
// linked computer's Orchestrator, records where it went
// (`channel_dispatches`) and hands off to the reply worker (CAN-7608)
// with an IDs-only reply job.
//
// Trust boundary (CAN-7604 accepted risks):
// - Only the row's own sender reaches the resolver, so a mention runs only on
//   its sender's linked computer. A job names an event, never a sender.
// - The tab is derived from the workspace, channel, root thread and sender
//   only (`dispatch-ids.ts`).
//
// Exactly once: the turn can only start through the derived `chatId` and
// `userMessageId`, which the computer dedupes on, so every retry resends the
// same IDs. A row with a mapping skips the resend. The reply job is
// published only after the mapping commits, and completion only after the
// publish. Every write after the claim checks the claim token.
//
// Thread follow-ups (CAN-7832): the row's `event_type` decides, never the job
// attribute. A follow-up re-checks its eligibility under the claim, is sent
// with the follow-up note (`follow-up-copy.ts`) and records `source`
// `follow_up`. A mention whose whole text is "stop" closes the sender's
// follow-up window in that thread and gets a 👍, with no send.
//
// Context notes: only the text reaches the Orchestrator, so a mention made
// as a reply inside a thread is sent with the thread-reply note, and a message
// Slack listed files on with the attachment note (`context-copy.ts`), after
// any follow-up or DM note. A message with files and no text is sent, not
// greeted.
//
// Ambient messages (CAN-9801): another person's untagged reply in a thread
// the owner's agent replied in. The row's owner, never its sender, is
// resolved, and the message goes to the owner's tab as an ambient turn
// (`ambient-copy.ts`, `turn: 'ambient'`, an `ambient-` message ID), after it
// re-checks its claim, the thread's stop and newer human messages. It sets
// no mark or status, and every exit is silent: its sender didn't ask this
// agent, and never hears about the owner's computer.
//
// Tagged messages (CAN-9802): a message that tags linked people is an
// ambient message too, with the same re-checks and silence. Under the claim,
// before anything reads the owner, it goes to the first tagged person who is
// a member of the channel (`channel-members.ts`: the cached member list,
// filled when missing or a day old); the row's owner is rewritten when that
// isn't the first one tagged. A failed fill, or nobody being a member, ends
// it silently: a private channel's post never reaches someone outside it.
//
// Direct messages (CAN-8124): a DM is handled like a mention, with no
// eligibility check and no stop command ("stop" is ordinary text). It is sent
// with the DM note (`direct-message-copy.ts`) and records `source`
// `direct_message`. Only the sender is in a DM, so its statuses, notices and
// greeting are unprefixed in-thread messages under the per-event status
// reservation; a DM notice is never suppressed by an earlier one.
//
// The pending signal: a mention or a DM gets the agent-session "thinking"
// status (`agents.sessions.setStatus` `processing`) on its first handoff,
// and 👀 only when that call fails. A follow-up keeps 👀 on every handoff,
// since it can end with the bot staying silent. A resend sets neither: the
// reply worker may already have posted and cleared them.
//
// The state machine is the channel core's dispatch worker
// (`messaging-channels/core/dispatch.ts`, CAN-9003): this module binds
// Slack's stores, Web API calls, copy, IDs and log names to it
// (`messaging-channels/adapters/slack/dispatch-binding.ts`) and keeps the
// Slack names its callers and goldens use.
//
// No silent dead ends: a resolved sender always sees something (the reaction
// and a reply, a greeting, a setup notice or an ephemeral status), apart from
// the exceptions the golden names. Follow-ups add silent exits: an ineligible
// follow-up, a stale one and a resolver refusal post nothing, since the
// sender didn't address the bot. The status and 👀 are set only after a
// send, so none of these, and not the stop, leaves them behind. Logs carry
// IDs, outcomes and classes only: never text, tokens, Slack user or channel
// IDs, session titles, refusal prose or names.
// ---------------------------------------------------------------------------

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

/** A mention older than this after `event_time` is stale and not sent. */
export const SLACK_DISPATCH_STALE_AFTER_MS = CHANNEL_DISPATCH_STALE_AFTER_MS;
/** A stale mention older than this posts nothing (a backlog after an outage). */
export const SLACK_DISPATCH_SILENT_AFTER_MS = CHANNEL_DISPATCH_SILENT_AFTER_MS;
/** How long a claim holds. */
export const SLACK_DISPATCH_CLAIM_LEASE_MS = CHANNEL_DISPATCH_CLAIM_LEASE_MS;
/** The work after the claim; below the lease. */
export const SLACK_DISPATCH_WORK_TIMEOUT_MS = CHANNEL_DISPATCH_WORK_TIMEOUT_MS;
/** The session open and the send together. */
export const SLACK_DISPATCH_SEND_TIMEOUT_MS = CHANNEL_DISPATCH_SEND_TIMEOUT_MS;
/** How often a copy that met a live claim checks it again. */
export const SLACK_DISPATCH_CLAIM_POLL_MS = CHANNEL_DISPATCH_CLAIM_POLL_MS;
/** The longest in-handler wait on a Slack 429. */
export const SLACK_DISPATCH_RATE_LIMIT_WAIT_MAX_MS =
  CHANNEL_DISPATCH_RATE_LIMIT_WAIT_MAX_MS;
/** The subscription's dead-letter limit. */
export const SLACK_DISPATCH_MAX_ATTEMPTS = CHANNEL_DISPATCH_MAX_ATTEMPTS;
/** From this attempt, an unreachable computer reads as "needs an update". */
export const SLACK_DISPATCH_OUTDATED_AFTER_ATTEMPT =
  CHANNEL_DISPATCH_OUTDATED_AFTER_ATTEMPT;
/** Each Slack call's own timeout. */
export const SLACK_DISPATCH_SLACK_CALL_TIMEOUT_MS = 5_000;

/**
 * The reaction a dispatched follow-up gets, and a mention or DM when the
 * agent-session status can't be set.
 */
export const SLACK_DISPATCH_REACTION = SLACK_PENDING_REACTION;
/** The reaction a stop command gets (CAN-7832). */
export const SLACK_DISPATCH_STOP_REACTION = SLACK_STOP_REACTION;

/** Whether a prepared mention text is the stop command. */
export function isSlackStopCommand(text: string): boolean {
  return isChannelStopCommand(text);
}

export type SlackSendRefusalClass = ChannelSendRefusalClass;

/**
 * The class of a computer's `rejected` reason. The five strings are a
 * contract with the desktop (`@canopy/protocol/remote-control/channels`).
 */
export function classifySlackSendRefusal(
  reason: string | undefined,
): SlackSendRefusalClass {
  return classifyChannelSendRefusal('slack', reason);
}

export interface SlackDispatchContext {
  /** Pub/Sub's delivery attempt; 1 when the subscription doesn't report it. */
  readonly deliveryAttempt: number;
  /** Fires on shutdown: waiters and in-flight work release and nack. */
  readonly signal: AbortSignal;
}

/** The Slack calls the handler makes, token first. Never throw. */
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
  /**
   * `users.info` for one user (`users:read`): an ambient message's sender is
   * checked to be a full member, never a guest (CAN-9801).
   */
  userInfo(token: string, user: string): Promise<SlackApiResult>;
  /**
   * One page of `conversations.members` (`channels:read`, `groups:read`):
   * a tagged message reaches only a member of its channel (CAN-9802).
   */
  conversationMembers: SlackConversationMembersCall;
  /** The agent-session status call (CAN-8124); see `web-api.ts`. */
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
      /** The mention's `ts`: the greeting is posted after it (CAN-7749). */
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
  /** Follow-up eligibility and the stop command (CAN-7832). */
  readonly followUps: SlackFollowUpDispatchStore;
  /** The channel member lists a tagged message is checked against (CAN-9802). */
  readonly members: SlackMemberDispatchStore;
  resolve(input: SlackMentionInput): Promise<SlackMentionTarget>;
  /**
   * Stamps the Slack connection's last use (`touchConnectionLastUsed`), so
   * External agents shows when Slack last reached the computer. Slack holds
   * no bearer token, so the MCP endpoint never stamps it.
   */
  markConnectionUsed(connectionId: number): Promise<void>;
  openSession(input: {
    readonly userId: number;
    readonly relayDeviceId: string;
    readonly online: boolean;
  }): Promise<SlackSessionOpenResult>;
  /** `getSlackBotToken`; null when the install is disabled. */
  botToken(teamId: string, appId: string): Promise<SlackBotToken | null>;
  readonly slack: SlackDispatchSlackApi;
  /** The owner's attribution line on the greeting (CAN-9800). */
  readonly attribution: SlackAttributionResolver;
  publishReply(job: SlackReplyJob): Promise<PublishResult>;
  decryptText(key: SlackEventKey, textEnc: string, keyVersion: string): string;
  readonly copy: SlackCopyContext;
  readonly logger: SlackDispatchLogger;
  now(): Date;
  /** Resolves after `ms`, or at once when `signal` fires. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  /** A fresh claim token (a UUID). */
  newToken(): string;
}

/** Every outcome this worker writes; each fits `dispatch_outcome` (48). */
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

/**
 * Handles one dispatch job: `ack` when the event is settled (or never will
 * be), `nack` to redeliver. Never throws.
 */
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
