// ---------------------------------------------------------------------------
// The Slack reply consumer (CAN-7608). One job names one dispatched mention by
// its Slack triple (`channel_dispatches`, written by CAN-7607 once the
// computer acknowledged the send). Each delivery is one bounded attempt: it
// waits a short while for the dispatched Orchestrator turn, reads its final
// answer (from a tab the desktop auto-closed too) and posts at most one reply
// or one terminal status in the thread. Nothing is held between attempts;
// Pub/Sub's redelivery is the poll.
//
// Replay safety: one final slot per event holds the reply or exactly one
// terminal status, and the first kind reserved sticks. A post is reserved
// (restamped before a re-send) and confirmed after; a copy that finds a
// reservation without a confirmation reads the thread for the keyed message
// before it re-sends. Zero or one post is acceptable; two is not.
//
// Consent: no new post and no computer read happens before the sender's link
// re-resolves to the same link and computer as the mapping. A changed link
// ends the row with no post. A gate that reads off (or unavailable) retries
// without reading the computer and ends at the deadline with no post.
//
// Thread follow-ups (CAN-7832): a follow-up row whose turn answers with
// exactly the no-reply marker posts nothing (or only its task handoff note),
// removes 👀 and never confirms the final slot, so the follow-up window is
// not extended. A mention or DM row never honors the marker.
//
// Ambient messages (CAN-9801): an `ambient` row resolves its owner and posts
// only a useful answer, through the ambient reservation (the thread's stop,
// one agent post per human message, and the channel's hourly limits), with
// the owner-mention token turned into a mention of the owner. Everything
// else it could post (statuses, the approval note, the marker) stays silent.
//
// Direct messages (CAN-8124): a `direct_message` row is answered like a
// mention, and nothing it posts carries the sender's mention.
//
// Attribution (CAN-9800): every post and card edit starts with the owner's
// "<display name>'s agent" line and picture (`attribution.ts`). That line
// says whose agent answers, so a post starts with the sender's mention only
// when it needs them to act: the approval status, and a tracking update that
// moves into blocked (`reply-copy.ts`).
//
// Pending signals: after a reply the bot only removes 👀 (there is no ✅;
// the reply is the signal). A mention or DM row also sets the thread's
// agent-session status back to `active` (`releaseStatus`), best effort, at
// its first release point: completion, a confirmed approval, or a confirmed
// acknowledgment that promised a result. The status belongs to the thread,
// so it is released only when no other row of the thread still holds it.
// Each row's own release is written before that check runs, so two rows
// finishing at once never both skip. A failed status call never changes the
// outcome or the ack.
//
// Results after an acknowledgment: when the turn armed a completion watcher
// on work it started (a `DispatchAction` receipt listing a watcher it
// created), its
// final reply is an acknowledgment and the row stays open. Later attempts
// claim the first unclaimed watcher-fired turn after it in the tab and post
// that turn's answer once in the result slot, with the same reservation and
// read-back as the final post; 👀 is removed only then. The 2-hour deadline
// still bounds the row: a result that hasn't come by then posts the deadline
// status in the result slot.
//
// Work tracking (slack work tracking): when the acknowledgment's turn armed a
// watcher, the desktop reported watcher facts and the tracking waker runs
// (`trackingEnabled`), the row tracks the work instead of waiting for one
// result. The acknowledgment becomes a status card. Each watcher-started turn
// in the tab after it is an update, claimed by message ID and processed
// oldest first: its status line edits the card (`chat.update`), and a body
// becomes a thread post, at most 5 progress posts plus one reserved final
// post. Between updates the row is parked (acked with no claim); the waker
// republishes it when the desktop pushes a wake or the 20-minute backstop
// passes. Tracking ends on a `done` marker, when nothing still targets the
// tab, on ✋, after 72 hours (one unmentioned post), when a newer tracked
// request in the tab takes over, or on a permanent Slack error or a changed
// link. The card gets one last edit saying why, except after a `done`
// marker. Older desktops, desktops that can't push, and workers without the
// waker keep the one-result path below.
//
// The state machine is the channel core's reply worker
// (`messaging-channels/core/reply.ts`, CAN-9003): this module binds Slack's
// store, Web API calls, copy and log names to it
// (`messaging-channels/adapters/slack/reply-binding.ts`) and keeps the Slack
// names its callers and goldens use.
//
// Logs carry IDs, attempt counts, outcomes, turn states and refusal codes
// only: never text, tokens, or Slack user or channel IDs. A failed status
// call logs its Slack error code only, and nothing when the agent view is
// just unavailable.
// ---------------------------------------------------------------------------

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

/** How long one attempt waits for the turn to settle. */
export const SLACK_REPLY_WAIT_BUDGET_MS = CHANNEL_REPLY_WAIT_BUDGET_MS;
/** How long the session open may take. */
export const SLACK_REPLY_OPEN_TIMEOUT_MS = CHANNEL_REPLY_OPEN_TIMEOUT_MS;
/** The whole attempt's bound. */
export const SLACK_REPLY_WORK_TIMEOUT_MS = CHANNEL_REPLY_WORK_TIMEOUT_MS;
/** Longer than the work timeout, so a running copy never loses its claim. */
export const SLACK_REPLY_CLAIM_LEASE_MS = CHANNEL_REPLY_CLAIM_LEASE_MS;
/** No wait ends past this offset into the attempt; the rest is for posting. */
export const SLACK_REPLY_WAIT_WINDOW_MS = CHANNEL_REPLY_WAIT_WINDOW_MS;
/** How often a waiting row re-reads the tab for its result turn. */
export const SLACK_REPLY_RESULT_POLL_MS = CHANNEL_REPLY_RESULT_POLL_MS;
/** The overall deadline, from `sent_at`. */
export const SLACK_REPLY_DEADLINE_MS = CHANNEL_REPLY_DEADLINE_MS;
/** The backstop on Pub/Sub's own counter; `reply_attempts` is diagnostic. */
export const SLACK_REPLY_ATTEMPT_CUTOFF = CHANNEL_REPLY_ATTEMPT_CUTOFF;
/** A row with no reservation this far past `sent_at` expires silently. */
export const SLACK_REPLY_EXPIRY_MS = CHANNEL_REPLY_EXPIRY_MS;
/** How long a turn the computer can't find may still appear. */
export const SLACK_REPLY_NOT_FOUND_GRACE_MS = CHANNEL_REPLY_NOT_FOUND_GRACE_MS;
/** No read-back sooner than this after the latest send (see the core). */
export const SLACK_REPLY_READBACK_FLOOR_MS = CHANNEL_REPLY_READBACK_FLOOR_MS;
/** The read-back window around the latest send. */
export const SLACK_REPLY_READBACK_BEFORE_MS = CHANNEL_REPLY_READBACK_BEFORE_MS;
export const SLACK_REPLY_READBACK_AFTER_MS = CHANNEL_REPLY_READBACK_AFTER_MS;
/** Slack's strict `conversations.replies` tier: 15 a page. */
export const SLACK_REPLY_READBACK_PAGE_LIMIT = 15;
export const SLACK_REPLY_READBACK_MAX_PAGES = 2;
/** A 429 up to this long is waited out in the handler, once. */
export const SLACK_REPLY_RATE_LIMIT_WAIT_MAX_MS =
  CHANNEL_REPLY_RATE_LIMIT_WAIT_MAX_MS;
export const SLACK_REPLY_SLACK_CALL_TIMEOUT_MS = CHANNEL_REPLY_CALL_TIMEOUT_MS;
/** The reaction dispatch adds, which a reply removes. */
export const SLACK_REPLY_PENDING_REACTION = 'eyes';

/** How long a tracked row follows its work, from `tracking_started_at`. */
export const SLACK_TRACKING_MAX_MS = CHANNEL_TRACKING_MAX_MS;
/** A parked tracked row runs again after this long with no wake request. */
export const SLACK_TRACKING_BACKSTOP_MS = CHANNEL_TRACKING_BACKSTOP_MS;
/** Thread posts per tracked row; progress posts stop one short of it. */
export const SLACK_TRACKING_POST_CAP = CHANNEL_TRACKING_POST_CAP;
/** Updates one run processes before it nacks for the rest. */
export const SLACK_TRACKING_UPDATES_PER_RUN = CHANNEL_TRACKING_UPDATES_PER_RUN;
/** The least time between card edits for a progress status. */
export const SLACK_TRACKING_CARD_EDIT_FLOOR_MS =
  CHANNEL_TRACKING_CARD_EDIT_FLOOR_MS;
/** Runs that may fail to find an update's turn before it is skipped. */
export const SLACK_TRACKING_UPDATE_ATTEMPTS_MAX =
  CHANNEL_TRACKING_UPDATE_ATTEMPTS_MAX;
export { SLACK_STATUS_LINE_MAX };

export interface SlackReplyContext {
  /** Pub/Sub's delivery attempt; unset when the subscription gives none. */
  readonly deliveryAttempt: number | undefined;
  /** Fires on shutdown: in-flight work releases and nacks. */
  readonly signal: AbortSignal;
}

/** The Slack calls the handler makes, token first. Never throw. */
export interface SlackReplySlackApi {
  /** `chat.update` on the bot's own message, for the status card. */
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
  /** The agent-session status call (CAN-8124); see `web-api.ts`. */
  setAgentSessionStatus(
    token: string,
    target: SlackAgentSessionStatusTarget,
  ): Promise<SlackApiResult>;
  /** Adds a follow-up's 👀 once its turn decided to reply (CAN-9846). */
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
  /** `getSlackBotToken`; null when the install is disabled. */
  botToken(teamId: string, appId: string): Promise<SlackBotToken | null>;
  readonly slack: SlackReplySlackApi;
  readonly copy: SlackCopyContext;
  /**
   * The owner's attribution line on every post and card edit (CAN-9800);
   * one resolver per worker, so its cache outlives a job.
   */
  readonly attribution: SlackAttributionResolver;
  /** The App Advisor `DispatchAction` names, for the handoff note. */
  readonly dispatchActionToolNames: ReadonlySet<string>;
  /**
   * True only while the tracking waker runs (the reply publisher is
   * configured). Without it no row starts tracking: a parked row would have
   * nothing to wake it.
   */
  readonly trackingEnabled?: boolean;
  readonly logger: SlackReplyLogger;
  now(): Date;
  /** Resolves after `ms`, or at once when `signal` fires. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  /** A fresh claim token (a UUID). */
  newToken(): string;
}

/** Every outcome this worker writes; each fits `reply_outcome` (48). */
export function slackReplyOutcomes(): readonly string[] {
  return channelReplyOutcomes();
}

/**
 * Handles one reply job: `ack` when the row is settled (or never will be),
 * `nack` to redeliver. Never throws.
 */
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
