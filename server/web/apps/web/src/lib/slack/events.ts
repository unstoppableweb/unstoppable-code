// ---------------------------------------------------------------------------
// `POST /api/v1/slack/events`: the Slack app's Events API Request URL
// (CAN-7605).
//
// Slack's v0 signature over the raw body is the only authentication. A
// request whose signature does not verify is answered `401` and touches
// nothing. A verified request:
//
// - `url_verification`: echoes the challenge;
// - `app_uninstalled`, and `tokens_revoked` for the bot's own token: disables
//   the workspace's install (CAN-7603), whatever the flag says;
// - `app_mention`: records the mention once per team, app and event id, with
//   its text encrypted, and publishes an IDs-only dispatch job for the worker
//   (CAN-7607), only while the Slack flag is on for the workspace;
// - `message` (`message.channels`, `message.groups`, CAN-7832): notes a
//   thread reply as its thread's latest human message (CAN-9801), then
//   records it the same way only when it mentions nobody and is a follow-up
//   in the sender's own live conversation, or an ambient message for the
//   owner of the latest other agent's post in the thread (CAN-9801,
//   `follow-up-store.ts`; never in a Slack Connect channel); each recorded
//   message claims its Slack message once. A thread reply or a top-level
//   post that tags people (CAN-9802) is recorded as `tagged` for the tagged
//   people with a link, in the message's order, when the install granted
//   the membership scopes and the channel isn't a Slack Connect channel; the
//   dispatch worker gives it to the first one who is a member of the
//   channel. An untagged top-level post (CAN-9803) is matched against linked
//   people's interest profiles under the same scope and Slack Connect rules,
//   and recorded as `topic` only when someone's work matches; the dispatch
//   worker gives it to the matched computer that scores it most relevant,
//   or to nobody. Every other message is dropped before anything is stored,
//   and a top-level post without text before the install read;
// - `member_joined_channel`, `member_left_channel` (CAN-9802): add the person
//   to, or remove them from, the channel's cached member list when one
//   exists (`channel-members.ts`), whatever the flag says, so a list is never
//   staler than its own age when the flag turns back on; nothing else;
// - `message` in a DM with the bot (`message.im`, CAN-8124): records it as a
//   `direct_message` row, with no mention needed, only while the flag is on,
//   and publishes it like a mention. A top-level DM is the root of its own
//   thread (`thread_ts` defaults to `ts`). Group DMs (`mpim`) are dropped;
//   an `app_mention` in a `D` channel is dropped too, so the DM path is the
//   only way a DM is recorded;
// - `reaction_added` (CAN-7832): the asker's ✋ on one of the bot's replies
//   stops follow-ups in that conversation, and anyone's ✋ on any of the
//   bot's posts stops ambient replies in its thread (CAN-9801); nothing is
//   stored or published.
//
// The DM privacy guard (CAN-8124): the install grants the user scope
// `im:history` too, so a user-scope `message.im` subscription would deliver
// people's own DMs with each other. A DM is kept only when the envelope's
// `authorizations[0]` is the bot (`is_bot: true` before the install read, and
// its `user_id` the install's bot user after it); anything else, a missing or
// malformed `authorizations` included, is `ignored:not_bot_dm`, logged at
// warn with the team, app and event ids and the outcome only, since it means
// the Slack app is misconfigured.
//
// A pure pre-filter drops messages and reactions that can never count
// before the install read, so ordinary channel chatter costs no database
// access; those drops log at debug, since they cover every message and
// reaction in every channel the bot is in (the DM guard's warn aside).
// Everything from the install read on logs at info. Every eligibility failure
// logs the same outcome, so the logs can't show which threads have a live
// conversation.
//
// Slack retries a non-2xx answer, or one slower than 3 seconds, and can turn
// the subscription off when most deliveries fail, so everything a retry
// cannot fix is answered `200`: ignored events, a flag that is off or slow,
// and a publish that fails or is slow (the row stays pending and the sweeper
// republishes it). Only a failed install read, disable, encryption, insert,
// follow-up eligibility read or stop write answers `500`.
//
// Forwarding to staging (CAN-7905): after the signature verifies and a
// `url_verification` is answered, a delivery whose envelope `team_id` is in
// `SLACK_EVENTS_FORWARD_TEAM_IDS` goes to staging unchanged (`event-forward.ts`)
// and is never handled here: no store, install read, flag read or publish,
// for every envelope and event type. It runs before any flag read, so the
// team's events reach staging while the flag is off here. A delivery that
// already carries the `x-canopy-slack-forwarded` marker for a listed team is
// a loop and is dropped with `200`; a listed team while forwarding is off is
// dropped with `200` too. Staging answers 2xx → `200`; 4xx/5xx pass through;
// unreachable, timeout or a redirect → `503`, until the forwarder's breaker
// opens, after which failures answer `200` (`forward_dropped`). Unsigned,
// stale or oversized requests end before forwarding, so nothing unverified
// is forwarded. On the receiving side the marker only adds
// `forwarded: true` to the log; it is unauthenticated and never authorizes.
//
// Logged: team, app and event ids (after the signature verifies), the event
// type, Slack's retry number and reason, `forwarded` when the marker is
// present, and for forwarded events the staging status (`forwardStatus`) and,
// when the breaker drops one, its cause (`forwardCause`). Never the body,
// text, signature, timestamp, challenge, secret, the envelope `token` or the
// sender's user id, channel or message ts, the forward URL or staging's
// response body; errors only by name and code. Forwarding carries DMs too
// (CAN-8124), so a listed team's DM text reaches staging.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { loggerFor } from '@/lib/logger';
import { annotateRequestLog } from '@/lib/observability/request-context';
import {
  RequestBodyTooLargeError,
  readBoundedRequestBytes,
} from '@/lib/read-bounded-request-text';
import {
  PRISMA_SLACK_BOT_INSTALL_STORE,
  disableSlackBotInstall,
  isSlackId,
  type SlackBotInstallRow,
  type SlackBotInstallStore,
} from './bot-installs';
import {
  readSlackEventsForwardConfig,
  readSlackForwardedTeamIds,
  type SlackEventsForwardConfig,
} from './config';
import { SLACK_DISPATCH_PUBLISH_TIMEOUT_MS } from './dispatch-publisher';
import {
  SLACK_FORWARDED_HEADER,
  createSlackEventForwarder,
  type SlackEventForwardCause,
  type SlackEventForwardResult,
  type SlackEventForwarder,
} from './event-forward';
import { publishAndStamp, type PublishSlackDispatchJob } from './event-publish';
import {
  SLACK_MEMBER_FILL_COOLDOWN_MS,
  SLACK_MEMBER_LIST_MAX_AGE_MS,
  type SlackMemberDispatchStore,
  type SlackMemberIngressStore,
} from './channel-members';
import {
  CHANNEL_SLACK_INTEREST_PROFILE_READER,
  type SlackInterestProfileReader,
} from './interest-profiles';
import {
  preparePost,
  rankInterestCandidates,
} from '@/lib/messaging-channels/core/interest-match';
import { CHANNEL_SLACK_MEMBER_STORE } from './channel-tables/member-store';
import {
  CHANNEL_SLACK_EVENT_STORE,
  CHANNEL_SLACK_FOLLOW_UP_STORE,
} from './channel-tables/message-stores';
import {
  encryptSlackEventText,
  type SlackEventRecord,
  type SlackEventStore,
} from './event-store';
import type {
  SlackFollowUpIngressStore,
  SlackThreadReplyRoute,
} from './follow-up-store';
import { errorLogFields } from './response';
import { hasSlackMembershipScopes } from './scopes';

/** Slack's limit on a request's age, either way, in seconds. */
export const SLACK_SIGNATURE_MAX_AGE_SECONDS = 300;

/** The largest body read; Slack event deliveries are far smaller. */
export const SLACK_EVENT_MAX_BODY_BYTES = 256 * 1024;

/** How long a mention waits for the flag before it is dropped. */
export const SLACK_MENTION_FLAG_TIMEOUT_MS = 500;

export type SlackSignatureRejection =
  | 'missing'
  | 'malformed'
  | 'stale'
  | 'mismatch';

/** One outcome per request, from a closed list. */
type Outcome =
  | `rejected:${SlackSignatureRejection}`
  | 'challenge'
  | 'published'
  | 'publish_deferred'
  | 'duplicate'
  | `ignored:${IgnoredReason}`
  | `install_disabled:${'app_uninstalled' | 'tokens_revoked'}`
  | `reaction:${SlackReactionAction}`
  | `member:${'joined' | 'left'}`
  | 'unavailable'
  | 'too_large'
  | 'unreadable'
  | 'forwarded'
  | `forward_failed:${SlackEventForwardCause}`
  | 'forward_dropped'
  | 'error';

type IgnoredReason =
  | 'unparseable'
  | 'envelope_type'
  | 'malformed'
  | 'no_install'
  | 'install_disabled'
  | 'event_type'
  | 'user_token'
  | 'bot'
  | 'edit'
  | 'subtype'
  | 'flag_off'
  | 'not_thread'
  | 'empty'
  | 'mentions_bot'
  | 'mentions_other'
  | 'not_follow_up'
  | 'no_topic'
  | 'reaction'
  | 'forward_loop'
  | 'forward_off'
  | 'not_bot_dm';

/** What a handled reaction on the bot's own message does (CAN-7832). */
type SlackReactionAction = 'stop';

/**
 * The reactions handled, by base name (skin tone stripped). Only on the
 * bot's own message and only from its asker; the extension point for later
 * reactions.
 */
const HANDLED_REACTIONS: ReadonlyMap<string, SlackReactionAction> = new Map([
  ['raised_hand', 'stop'],
  ['hand', 'stop'],
]);

export interface SlackEventDeps {
  readonly events: SlackEventStore;
  readonly installs: SlackBotInstallStore;
  readonly publish: PublishSlackDispatchJob;
  /**
   * Thread reply routing, human-message notes and the ✋ stop (CAN-7832,
   * CAN-9801).
   */
  readonly followUps: SlackFollowUpIngressStore;
  /**
   * Channel member lists, kept current by membership events (CAN-9802), and
   * read by the topic prefilter while fresh (CAN-9803).
   */
  readonly members: SlackMemberIngressStore &
    Pick<SlackMemberDispatchStore, 'readMembers'>;
  /** Linked people's interest profiles, for the topic prefilter (CAN-9803). */
  readonly interests: SlackInterestProfileReader;
  readonly isMentionIngressEnabled: (teamId: string) => Promise<boolean>;
  readonly signingSecret: () => string | null;
  readonly now: () => Date;
  /** Teams whose events go to staging and are never handled here (CAN-7905). */
  readonly forwardedTeamIds: () => ReadonlySet<string>;
  /** The staging forward config, or `null` while forwarding is off. */
  readonly forwardConfig: () => SlackEventsForwardConfig | null;
  readonly forwarder: SlackEventForwarder;
}

const log = loggerFor('slack/events');

const TIMESTAMP_PATTERN = /^\d{1,12}$/;
const SIGNATURE_PATTERN = /^v0=[0-9a-f]{64}$/;
const MESSAGE_TS_PATTERN = /^\d{1,16}\.\d{1,9}$/;
const EVENT_ID_PATTERN = /^Ev[A-Za-z0-9]{1,30}$/;
const RETRY_NUM_PATTERN = /^\d{1,2}$/;
const RETRY_REASON_PATTERN = /^[a-z_]{1,32}$/;
const MAX_CHALLENGE_LENGTH = 256;

/** Mention subtypes that are still a person writing a message. */
const ALLOWED_MENTION_SUBTYPES: ReadonlySet<string> = new Set([
  'file_share',
  'thread_broadcast',
]);
const EDIT_SUBTYPES: ReadonlySet<string> = new Set([
  'message_changed',
  'message_deleted',
  'message_replied',
]);

let missingSecretWarned = false;

/** The Slack app signing secret, or `null` when it is not configured. */
export function readSlackSigningSecret(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const secret = env.SLACK_APP_SIGNING_SECRET?.trim() ?? '';
  return secret.length > 0 ? secret : null;
}

/**
 * Slack event ids (`Ev0PV52K21`) carry a lowercase `v`, which the shared
 * Slack id check rejects. The pattern keeps the AAD separator out.
 */
export function isSlackEventId(value: string): boolean {
  return EVENT_ID_PATTERN.test(value);
}

/** Checks the signing headers' shape and age, before the body is read. */
export function checkSlackSignatureHeaders(
  headers: Headers,
  nowSeconds: number,
):
  | { ok: true; timestamp: string; signature: string }
  | { ok: false; reason: SlackSignatureRejection } {
  const timestamp = headers.get('x-slack-request-timestamp');
  const signature = headers.get('x-slack-signature');
  if (timestamp === null || signature === null) {
    return { ok: false, reason: 'missing' };
  }
  if (
    !TIMESTAMP_PATTERN.test(timestamp) ||
    !SIGNATURE_PATTERN.test(signature)
  ) {
    return { ok: false, reason: 'malformed' };
  }
  if (
    Math.abs(nowSeconds - Number(timestamp)) > SLACK_SIGNATURE_MAX_AGE_SECONDS
  ) {
    return { ok: false, reason: 'stale' };
  }
  return { ok: true, timestamp, signature };
}

/**
 * Whether `signature` is Slack's v0 signature of `rawBody` at `timestamp`:
 * `v0=` + hex HMAC-SHA256 of `v0:{timestamp}:{rawBody}`. Constant time: both
 * sides are hashed to equal length before `timingSafeEqual`.
 */
export function verifySlackSignature(input: {
  readonly secret: string;
  readonly timestamp: string;
  readonly signature: string;
  /** A string is hashed as UTF-8; bytes are hashed as they are. */
  readonly rawBody: string | Uint8Array;
}): boolean {
  const hmac = createHmac('sha256', input.secret).update(
    `v0:${input.timestamp}:`,
    'utf8',
  );
  if (typeof input.rawBody === 'string') hmac.update(input.rawBody, 'utf8');
  else hmac.update(input.rawBody);
  const expected = `v0=${hmac.digest('hex')}`;
  return timingSafeEqual(
    createHash('sha256').update(input.signature, 'utf8').digest(),
    createHash('sha256').update(expected, 'utf8').digest(),
  );
}

// Only the fields this code reads; never `.strict()`, since Slack adds
// envelope fields over time.
const OuterSchema = z.object({ type: z.string() });
const UrlVerificationSchema = z.object({
  challenge: z.string().min(1).max(MAX_CHALLENGE_LENGTH),
});
const EventCallbackSchema = z.object({
  team_id: z.string(),
  api_app_id: z.string(),
  event_id: z.string(),
  event_time: z.unknown().optional(),
  // Enterprise Grid only; kept for the mention resolver (CAN-7607).
  enterprise_id: z.unknown().optional(),
  // Read only for a DM (CAN-8124), with its own schema, so a malformed value
  // never fails the envelope.
  authorizations: z.unknown().optional(),
  // Slack Connect (CAN-9801): only `false` lets a message reach someone
  // else's agent; a missing or malformed value never does.
  is_ext_shared_channel: z.unknown().optional(),
  event: z.object({
    type: z.string(),
    user: z.unknown().optional(),
    // The sender's own team, which differs from the install's in Slack
    // Connect channels and on Enterprise Grid.
    user_team: z.unknown().optional(),
    channel: z.unknown().optional(),
    ts: z.unknown().optional(),
    thread_ts: z.unknown().optional(),
    text: z.unknown().optional(),
    bot_id: z.unknown().optional(),
    edited: z.unknown().optional(),
    subtype: z.unknown().optional(),
    // Only counted: the dispatch worker tells the Orchestrator a file came
    // with the message, and it opens the file through the thread read.
    files: z.unknown().optional(),
    tokens: z.unknown().optional(),
    // `message` (CAN-7832): `channel`, `group`, `im` or `mpim`.
    channel_type: z.unknown().optional(),
    // `reaction_added` (CAN-7832).
    reaction: z.unknown().optional(),
    item: z.unknown().optional(),
    item_user: z.unknown().optional(),
  }),
});
type SlackEventCallback = z.infer<typeof EventCallbackSchema>;
type SlackInnerEvent = SlackEventCallback['event'];

// The forward routing key (CAN-7905): only the envelope `team_id`, read on
// its own since `EventCallbackSchema` does not match `app_rate_limited`.
const ForwardTeamSchema = z.object({ team_id: z.string() });
const ForwardIdsSchema = z.object({
  api_app_id: z.unknown().optional(),
  event_id: z.unknown().optional(),
  event: z.object({ type: z.unknown().optional() }).optional(),
});
const FORWARD_EVENT_TYPE_PATTERN = /^[a-z_]{1,64}$/;

const TokensRevokedSchema = z.object({ bot: z.array(z.unknown()) });
/** The first `authorizations` entry, as a DM's guard reads it (CAN-8124). */
const AuthorizationsSchema = z
  .array(
    z.object({
      is_bot: z.unknown().optional(),
      user_id: z.unknown().optional(),
    }),
  )
  .min(1);
const ReactionItemSchema = z.object({
  type: z.string(),
  channel: z.string(),
  ts: z.string(),
});

interface RequestIds {
  teamId?: string;
  appId?: string;
  eventId?: string;
  eventType?: string;
  retryNum?: string;
  retryReason?: string;
  /** The request carried the forward marker (CAN-7905). */
  forwarded?: true;
  /** Staging's status for a forwarded event, when there was one. */
  forwardStatus?: number;
  /** Why a forward failed while the breaker was open. */
  forwardCause?: SlackEventForwardCause;
}

function emptyResponse(status: number): Response {
  return new Response(null, { status });
}

function finish(
  status: number,
  outcome: Outcome,
  ids: RequestIds = {},
  error?: unknown,
  level: 'info' | 'debug' | 'warn' = 'info',
): Response {
  const fields = {
    outcome,
    ...ids,
    ...(error === undefined ? {} : errorLogFields(error)),
  };
  if (outcome === 'error') log.error('Slack event failed', fields);
  else if (outcome.startsWith('rejected:')) {
    log.warn('Slack event rejected', fields);
  } else if (level === 'debug') log.debug('Slack event handled', fields);
  else if (level === 'warn') log.warn('Slack event handled', fields);
  else log.info('Slack event handled', fields);
  annotateRequestLog({
    slackOutcome: outcome,
    slackTeamId: ids.teamId,
    slackAppId: ids.appId,
    slackEventId: ids.eventId,
    ...(ids.forwarded === true ? { slackForwarded: true } : {}),
  });
  return emptyResponse(status);
}

function retryFields(headers: Headers): RequestIds {
  const num = headers.get('x-slack-retry-num');
  const reason = headers.get('x-slack-retry-reason');
  return {
    ...(num !== null && RETRY_NUM_PATTERN.test(num) ? { retryNum: num } : {}),
    ...(reason !== null && RETRY_REASON_PATTERN.test(reason)
      ? { retryReason: reason }
      : {}),
  };
}

/** `forwarded: true` when the forward marker is present, with any value. */
function forwardedField(headers: Headers): RequestIds {
  return headers.has(SLACK_FORWARDED_HEADER) ? { forwarded: true } : {};
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Resolves `fallback` when `work` takes longer than `ms`; never rejects. */
async function withDeadline<T>(
  work: Promise<T>,
  ms: number,
  fallback: T,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  try {
    return await Promise.race([work.catch(() => fallback), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function defaultDeps(): SlackEventDeps {
  return {
    events: CHANNEL_SLACK_EVENT_STORE,
    installs: PRISMA_SLACK_BOT_INSTALL_STORE,
    publish: async (job) => {
      const { publishSlackDispatchJob } =
        await import('./dispatch-publisher-composition');
      return publishSlackDispatchJob(job);
    },
    followUps: CHANNEL_SLACK_FOLLOW_UP_STORE,
    members: CHANNEL_SLACK_MEMBER_STORE,
    interests: CHANNEL_SLACK_INTEREST_PROFILE_READER,
    isMentionIngressEnabled: async (teamId) => {
      const { isSlackMentionIngressEnabled } =
        await import('@/lib/feature-flags/slack-mentions');
      return isSlackMentionIngressEnabled(teamId);
    },
    signingSecret: () => readSlackSigningSecret(),
    now: () => new Date(),
    forwardedTeamIds: () => readSlackForwardedTeamIds(),
    forwardConfig: () => readSlackEventsForwardConfig(),
    forwarder: DEFAULT_FORWARDER,
  };
}

/** One per process, so the breaker state lives for the life of the pod. */
const DEFAULT_FORWARDER = createSlackEventForwarder();

/** Answers one Slack Events API delivery. `deps` is replaced only in tests. */
export async function receiveSlackEvent(
  request: Request,
  overrides: Partial<SlackEventDeps> = {},
): Promise<Response> {
  const deps: SlackEventDeps = { ...defaultDeps(), ...overrides };

  const secret = deps.signingSecret();
  if (secret === null) {
    if (!missingSecretWarned) {
      missingSecretWarned = true;
      log.warn('Slack events endpoint unavailable: no signing secret');
    }
    annotateRequestLog({ slackOutcome: 'unavailable' });
    return emptyResponse(404);
  }

  const headerCheck = checkSlackSignatureHeaders(
    request.headers,
    Math.floor(deps.now().getTime() / 1000),
  );
  if (!headerCheck.ok) return finish(401, `rejected:${headerCheck.reason}`);

  let rawBody: Uint8Array<ArrayBuffer>;
  try {
    rawBody = await readBoundedRequestBytes(
      request,
      SLACK_EVENT_MAX_BODY_BYTES,
    );
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return finish(413, 'too_large');
    }
    // The stream broke before the signature could be checked (for example
    // the client aborted). Not an acknowledgement, so not `ignored:*`.
    return finish(400, 'unreadable');
  }

  if (
    !verifySlackSignature({
      secret,
      timestamp: headerCheck.timestamp,
      signature: headerCheck.signature,
      rawBody,
    })
  ) {
    return finish(401, 'rejected:mismatch');
  }

  // Verified from here on.
  const retry: RequestIds = {
    ...retryFields(request.headers),
    ...forwardedField(request.headers),
  };
  const body = parseJson(new TextDecoder().decode(rawBody));
  const outer = OuterSchema.safeParse(body);
  if (!outer.success) return finish(200, 'ignored:unparseable', retry);

  if (outer.data.type === 'url_verification') {
    const challenge = UrlVerificationSchema.safeParse(body);
    if (!challenge.success) return finish(200, 'ignored:malformed', retry);
    finish(200, 'challenge', retry);
    return Response.json({ challenge: challenge.data.challenge });
  }

  // Before the envelope type check and any flag read (CAN-7905).
  const forwardTeam = ForwardTeamSchema.safeParse(body);
  if (
    forwardTeam.success &&
    isSlackId(forwardTeam.data.team_id) &&
    deps.forwardedTeamIds().has(forwardTeam.data.team_id)
  ) {
    return forwardEvent(
      deps,
      request.headers,
      rawBody,
      body,
      outer.data.type,
      forwardTeam.data.team_id,
      retry,
    );
  }

  if (outer.data.type !== 'event_callback') {
    return finish(200, 'ignored:envelope_type', retry);
  }

  const parsed = EventCallbackSchema.safeParse(body);
  if (
    !parsed.success ||
    !isSlackId(parsed.data.team_id) ||
    !isSlackId(parsed.data.api_app_id) ||
    !isSlackEventId(parsed.data.event_id)
  ) {
    return finish(200, 'ignored:malformed', retry);
  }
  const envelope = parsed.data;
  const ids: RequestIds = {
    teamId: envelope.team_id,
    appId: envelope.api_app_id,
    eventId: envelope.event_id,
    eventType: envelope.event.type,
    ...retry,
  };

  // Before the install read: no database access for ordinary channel
  // chatter, which every message and reaction subscription delivers.
  const intake = structuralIntake(envelope);
  if (intake.kind === 'drop') {
    if (intake.reason === 'not_bot_dm') return notBotDm(ids);
    return finish(200, `ignored:${intake.reason}`, ids, undefined, 'debug');
  }

  let install: SlackBotInstallRow | null;
  try {
    install = await deps.installs.read(envelope.team_id, envelope.api_app_id);
  } catch (error) {
    return finish(500, 'error', ids, error);
  }
  if (install === null) return finish(200, 'ignored:no_install', ids);
  if (install.disabledAt !== null) {
    return finish(200, 'ignored:install_disabled', ids);
  }

  if (intake.kind === 'message') {
    return receiveFollowUp(deps, ids, envelope, install, intake.message);
  }
  if (intake.kind === 'direct_message') {
    return receiveDirectMessage(deps, ids, envelope, install, intake.message);
  }
  if (intake.kind === 'reaction') {
    return receiveReaction(deps, ids, envelope, install, intake.reaction);
  }
  switch (envelope.event.type) {
    case 'app_uninstalled':
      return disable(deps, ids, envelope, 'app_uninstalled');
    case 'tokens_revoked': {
      const tokens = TokensRevokedSchema.safeParse(envelope.event.tokens);
      if (!tokens.success || !tokens.data.bot.includes(install.botUserId)) {
        return finish(200, 'ignored:user_token', ids);
      }
      return disable(deps, ids, envelope, 'tokens_revoked');
    }
    case 'app_mention':
      return receiveMention(deps, ids, envelope, install);
    case 'member_joined_channel':
      return receiveMembership(deps, ids, envelope, install, 'joined');
    case 'member_left_channel':
      return receiveMembership(deps, ids, envelope, install, 'left');
    default:
      return finish(200, 'ignored:event_type', ids);
  }
}

/** Log ids for a forwarded event: only values that pass the id checks. */
function forwardIds(
  body: unknown,
  envelopeType: string,
  teamId: string,
  retry: RequestIds,
): RequestIds {
  const parsed = ForwardIdsSchema.safeParse(body);
  const data = parsed.success ? parsed.data : {};
  const appId = data.api_app_id;
  const eventId = data.event_id;
  const eventType = data.event?.type;
  return {
    teamId,
    ...(typeof appId === 'string' && isSlackId(appId) ? { appId } : {}),
    ...(typeof eventId === 'string' && isSlackEventId(eventId)
      ? { eventId }
      : {}),
    ...(envelopeType === 'event_callback' &&
    typeof eventType === 'string' &&
    FORWARD_EVENT_TYPE_PATTERN.test(eventType)
      ? { eventType }
      : {}),
    ...retry,
  };
}

/**
 * Sends a listed team's verified delivery to staging (CAN-7905) and maps the
 * result to the answer for Slack. Never throws, and never handles the event
 * here.
 */
async function forwardEvent(
  deps: SlackEventDeps,
  headers: Headers,
  rawBody: Uint8Array<ArrayBuffer>,
  body: unknown,
  envelopeType: string,
  teamId: string,
  retry: RequestIds,
): Promise<Response> {
  const ids = forwardIds(body, envelopeType, teamId, retry);
  if (ids.forwarded === true) {
    return finish(200, 'ignored:forward_loop', ids, undefined, 'warn');
  }
  let config: SlackEventsForwardConfig | null;
  try {
    config = deps.forwardConfig();
  } catch {
    config = null;
  }
  if (config === null) {
    return finish(200, 'ignored:forward_off', ids, undefined, 'warn');
  }
  let result: SlackEventForwardResult;
  try {
    result = await deps.forwarder.forward({
      url: config.url,
      body: rawBody,
      headers,
    });
  } catch {
    // The forwarder never rejects; a staging failure must not become a 500.
    result = { kind: 'failed', cause: 'unreachable', breakerOpen: false };
  }
  if (result.kind === 'forwarded') {
    return finish(200, 'forwarded', { ...ids, forwardStatus: result.status });
  }
  const failedIds: RequestIds = {
    ...ids,
    ...(result.status === undefined ? {} : { forwardStatus: result.status }),
  };
  if (result.breakerOpen) {
    return finish(
      200,
      'forward_dropped',
      { ...failedIds, forwardCause: result.cause },
      undefined,
      'warn',
    );
  }
  const status = typeof result.cause === 'number' ? result.cause : 503;
  return finish(
    status,
    `forward_failed:${result.cause}`,
    failedIds,
    undefined,
    'warn',
  );
}

async function disable(
  deps: SlackEventDeps,
  ids: RequestIds,
  envelope: SlackEventCallback,
  reason: 'app_uninstalled' | 'tokens_revoked',
): Promise<Response> {
  try {
    await disableSlackBotInstall(deps.installs, {
      teamId: envelope.team_id,
      appId: envelope.api_app_id,
      reason,
    });
  } catch (error) {
    return finish(500, 'error', ids, error);
  }
  return finish(200, `install_disabled:${reason}`, ids);
}

function optionalString(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  return typeof value === 'string' ? value : null;
}

/** A Slack id, or null; never a reason to drop the mention. */
function optionalSlackId(value: unknown): string | null {
  return typeof value === 'string' && isSlackId(value) ? value : null;
}

/** How many files Slack listed on the message; 0 when it sent no list. */
function fileCountOf(event: SlackInnerEvent): number {
  return Array.isArray(event.files) ? event.files.length : 0;
}

/**
 * The bot, edit and subtype checks a mention and a follow-up share, without
 * the bot user id; `null` to keep the message.
 */
function botEditSubtypeFilter(event: SlackInnerEvent): IgnoredReason | null {
  if (event.bot_id !== undefined && event.bot_id !== null) return 'bot';
  const subtype = optionalString(event.subtype);
  if (
    (event.edited !== undefined && event.edited !== null) ||
    (typeof subtype === 'string' && EDIT_SUBTYPES.has(subtype))
  ) {
    return 'edit';
  }
  if (subtype === null) return 'malformed';
  if (subtype !== undefined && !ALLOWED_MENTION_SUBTYPES.has(subtype)) {
    return 'subtype';
  }
  return null;
}

/** Why a mention is dropped before the flag, or `null` to keep it. */
function mentionFilter(
  event: SlackInnerEvent,
  botUserId: string,
): IgnoredReason | null {
  const filtered = botEditSubtypeFilter(event);
  if (filtered !== null) return filtered;
  return event.user === botUserId ? 'bot' : null;
}

/** A thread reply that passed the structural checks (CAN-7832). */
interface FollowUpMessage {
  readonly user: string;
  readonly channel: string;
  readonly ts: string;
  /** The thread's root; a top-level post's own `ts`. */
  readonly threadTs: string;
  readonly text: string;
  readonly eventTime: number;
  /**
   * A top-level post, which only a tag can make count (CAN-9802); a DM's
   * top-level message is the root of its own thread, never this.
   */
  readonly topLevel: boolean;
}

/** A reaction that passed the structural checks (CAN-7832). */
interface ReactionIntake {
  readonly action: SlackReactionAction;
  readonly user: string;
  readonly itemUser: string;
  readonly channel: string;
  readonly ts: string;
  readonly eventTime: number;
}

type StructuralIntake =
  | { readonly kind: 'drop'; readonly reason: IgnoredReason }
  | { readonly kind: 'message'; readonly message: FollowUpMessage }
  /** A DM with the bot (CAN-8124); `text` is empty for a file-only DM. */
  | { readonly kind: 'direct_message'; readonly message: FollowUpMessage }
  | { readonly kind: 'reaction'; readonly reaction: ReactionIntake }
  | { readonly kind: 'other' };

function isEventTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/**
 * The checks that need no database: every `message` and `reaction_added`
 * that can never count is dropped here, before the install read. Other
 * event types pass through untouched.
 */
function structuralIntake(envelope: SlackEventCallback): StructuralIntake {
  switch (envelope.event.type) {
    case 'message':
      return messageIntake(envelope);
    case 'reaction_added':
      return reactionIntake(envelope);
    default:
      return { kind: 'other' };
  }
}

function messageIntake(envelope: SlackEventCallback): StructuralIntake {
  const { event } = envelope;
  const drop = (reason: IgnoredReason): StructuralIntake => ({
    kind: 'drop',
    reason,
  });
  // Group DMs are never handled; a DM with the bot has its own intake.
  if (event.channel_type === 'mpim') return drop('event_type');
  if (event.channel_type === 'im') return directMessageIntake(envelope);
  const ts = optionalString(event.ts);
  const threadTs = optionalString(event.thread_ts);
  // A reply, not the thread root, or a top-level post: one that tags
  // someone (CAN-9802), or an untagged one the topic prefilter reads
  // (CAN-9803). A top-level post without text is dropped here, before any
  // database read. Nested edits carry `thread_ts` and `text` inside
  // `message`, so they may drop here before the edit check.
  const topLevel = threadTs === undefined;
  if (topLevel) {
    const text = optionalString(event.text);
    if (typeof text !== 'string' || text.trim() === '') {
      return drop('not_thread');
    }
  } else if (
    typeof threadTs !== 'string' ||
    !MESSAGE_TS_PATTERN.test(threadTs) ||
    threadTs === ts
  ) {
    return drop('not_thread');
  }
  const filtered = botEditSubtypeFilter(event);
  if (filtered !== null) return drop(filtered);
  // Public and private channels only; DMs were handled above.
  if (event.channel_type !== 'channel' && event.channel_type !== 'group') {
    return drop('event_type');
  }
  const user = optionalString(event.user);
  const channel = optionalString(event.channel);
  const eventTime = envelope.event_time;
  if (
    typeof user !== 'string' ||
    !isSlackId(user) ||
    typeof channel !== 'string' ||
    !isSlackId(channel) ||
    typeof ts !== 'string' ||
    !MESSAGE_TS_PATTERN.test(ts) ||
    !isEventTime(eventTime)
  ) {
    return drop('malformed');
  }
  const text = optionalString(event.text);
  if (typeof text !== 'string' || text.trim() === '') return drop('empty');
  return {
    kind: 'message',
    message: {
      user,
      channel,
      ts,
      threadTs: typeof threadTs === 'string' ? threadTs : ts,
      text,
      eventTime,
      topLevel,
    },
  };
}

/**
 * The first `authorizations` entry, or null when it is missing or malformed
 * (CAN-8124). Only a DM reads it.
 */
function firstAuthorization(
  envelope: SlackEventCallback,
): { readonly isBot: unknown; readonly userId: unknown } | null {
  const parsed = AuthorizationsSchema.safeParse(envelope.authorizations);
  const first = parsed.success ? parsed.data[0] : undefined;
  return first === undefined
    ? null
    : { isBot: first.is_bot, userId: first.user_id };
}

/**
 * A DM with the bot (CAN-8124), before any database read: the bot guard,
 * then the bot, edit and subtype checks (which stop the bot's own replies
 * looping back in), the shape, and the text. A file share may have no text.
 */
function directMessageIntake(envelope: SlackEventCallback): StructuralIntake {
  const { event } = envelope;
  const drop = (reason: IgnoredReason): StructuralIntake => ({
    kind: 'drop',
    reason,
  });
  if (firstAuthorization(envelope)?.isBot !== true) return drop('not_bot_dm');
  const filtered = botEditSubtypeFilter(event);
  if (filtered !== null) return drop(filtered);
  const user = optionalString(event.user);
  const channel = optionalString(event.channel);
  const ts = optionalString(event.ts);
  const threadTs = optionalString(event.thread_ts);
  const eventTime = envelope.event_time;
  if (
    typeof user !== 'string' ||
    !isSlackId(user) ||
    typeof channel !== 'string' ||
    !isSlackId(channel) ||
    typeof ts !== 'string' ||
    !MESSAGE_TS_PATTERN.test(ts) ||
    threadTs === null ||
    (threadTs !== undefined && !MESSAGE_TS_PATTERN.test(threadTs)) ||
    !isEventTime(eventTime)
  ) {
    return drop('malformed');
  }
  const text = optionalString(event.text);
  if (text === null) return drop('malformed');
  const blank = text === undefined || text.trim() === '';
  if (blank && event.subtype !== 'file_share') return drop('empty');
  return {
    kind: 'direct_message',
    message: {
      user,
      channel,
      ts,
      // A top-level DM is the root of its own thread.
      threadTs: threadTs ?? ts,
      text: text ?? '',
      eventTime,
      topLevel: false,
    },
  };
}

/**
 * The DM guard's drop (CAN-8124): at warn, since it means the Slack app is
 * misconfigured, with the team, app and event ids and the outcome only.
 */
function notBotDm(ids: RequestIds): Response {
  return finish(
    200,
    'ignored:not_bot_dm',
    {
      ...(ids.teamId === undefined ? {} : { teamId: ids.teamId }),
      ...(ids.appId === undefined ? {} : { appId: ids.appId }),
      ...(ids.eventId === undefined ? {} : { eventId: ids.eventId }),
    },
    undefined,
    'warn',
  );
}

function reactionIntake(envelope: SlackEventCallback): StructuralIntake {
  const { event } = envelope;
  const item = ReactionItemSchema.safeParse(event.item);
  const user = optionalString(event.user);
  const itemUser = optionalString(event.item_user);
  const reaction = optionalString(event.reaction);
  const eventTime = envelope.event_time;
  const action =
    typeof reaction === 'string'
      ? HANDLED_REACTIONS.get(reaction.split('::')[0] ?? '')
      : undefined;
  if (
    !item.success ||
    item.data.type !== 'message' ||
    !isSlackId(item.data.channel) ||
    !MESSAGE_TS_PATTERN.test(item.data.ts) ||
    typeof user !== 'string' ||
    !isSlackId(user) ||
    typeof itemUser !== 'string' ||
    !isSlackId(itemUser) ||
    !isEventTime(eventTime) ||
    action === undefined
  ) {
    return { kind: 'drop', reason: 'reaction' };
  }
  return {
    kind: 'reaction',
    reaction: {
      action,
      user,
      itemUser,
      channel: item.data.channel,
      ts: item.data.ts,
      eventTime,
    },
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[^A-Za-z0-9]/g, (char) => `\\${char}`);
}

const OTHER_USER_MENTION = /<@[UW][A-Z0-9]+(?:\|[^>]*)?>/;
const USER_MENTIONS = /<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g;

/** The most tagged people one message is checked for (CAN-9802). */
export const SLACK_TAGGED_PEOPLE_MAX = 10;

/**
 * The people a message tags, in its order, once each (CAN-9802): never the
 * bot, which has its own path, and never the sender, whose own post never
 * wakes their agent uninvited.
 */
export function slackTaggedPeopleOf(
  text: string,
  botUserId: string,
  senderUserId: string,
): readonly string[] {
  const tagged: string[] = [];
  for (const match of text.matchAll(USER_MENTIONS)) {
    const userId = match[1];
    if (
      userId === undefined ||
      !isSlackId(userId) ||
      userId === botUserId ||
      userId === senderUserId ||
      tagged.includes(userId)
    ) {
      continue;
    }
    tagged.push(userId);
    if (tagged.length === SLACK_TAGGED_PEOPLE_MAX) break;
  }
  return tagged;
}
const BROADCAST_MENTION =
  /<!(?:here|channel|everyone|subteam\^[A-Z0-9]+)(?:\|[^>]*)?>/;

/** Why a follow-up's text is dropped, or `null` to keep it. */
function followUpTextFilter(
  text: string,
  botUserId: string,
): IgnoredReason | null {
  // A message that mentions the bot also arrives as `app_mention`.
  const botMention = new RegExp(`<@${escapeRegExp(botUserId)}(?:\\|[^>]*)?>`);
  if (botMention.test(text)) return 'mentions_bot';
  if (OTHER_USER_MENTION.test(text) || BROADCAST_MENTION.test(text)) {
    return 'mentions_other';
  }
  return null;
}

async function isIngressEnabled(
  deps: SlackEventDeps,
  teamId: string,
): Promise<boolean> {
  return withDeadline(
    deps.isMentionIngressEnabled(teamId),
    SLACK_MENTION_FLAG_TIMEOUT_MS,
    false,
  );
}

/**
 * A thread reply (CAN-7832, CAN-9801): noted as the thread's latest human
 * message, then recorded only when it mentions nobody and either continues
 * the sender's own conversation (a follow-up) or reaches the agent of
 * someone else whose post in the thread is the latest (an ambient message
 * for that owner), or when it tags a linked person (CAN-9802). A top-level
 * post reaches here only with a tag, and counts only as a tagged message.
 * Every other message is dropped before anything is stored.
 */
async function receiveFollowUp(
  deps: SlackEventDeps,
  ids: RequestIds,
  envelope: SlackEventCallback,
  install: SlackBotInstallRow,
  message: FollowUpMessage,
): Promise<Response> {
  if (message.user === install.botUserId) {
    return finish(200, 'ignored:bot', ids);
  }
  // The flag stays ahead of every read and write, so the kill switch also
  // stops them.
  if (!(await isIngressEnabled(deps, envelope.team_id))) {
    return finish(200, 'ignored:flag_off', ids);
  }

  const thread = {
    teamId: envelope.team_id,
    appId: envelope.api_app_id,
    channelId: message.channel,
    threadTs: message.threadTs,
  };
  // A reply that names someone is still a person answering in the thread:
  // it keeps an ambient reply to an earlier message silent. Best effort: a
  // failed note is logged and the reply is still dropped with 200, so a
  // database outage doesn't turn every such reply into a Slack retry. The
  // reply reservation also checks the agents' own posts.
  const filtered = followUpTextFilter(message.text, install.botUserId);
  if (filtered !== null || message.topLevel) {
    // A top-level post starts its own thread, which no agent is in yet.
    if (!message.topLevel) {
      try {
        await deps.followUps.noteHumanMessage(thread, message.ts, message.user);
      } catch (error) {
        log.warn('Slack human-message note failed', {
          ...ids,
          ...errorLogFields(error),
        });
      }
    }
    // A message that also mentions the bot stays the sender's own: it
    // arrives as `app_mention` too.
    const tagged =
      filtered === 'mentions_other'
        ? slackTaggedPeopleOf(message.text, install.botUserId, message.user)
        : [];
    if (tagged.length > 0) {
      return receiveTagged(deps, ids, envelope, install, message, tagged);
    }
    // An untagged top-level post, a broadcast's included, may concern
    // someone's work (CAN-9803); one that mentions the bot stays the
    // sender's own.
    if (
      message.topLevel &&
      filtered !== 'mentions_bot' &&
      !OTHER_USER_MENTION.test(message.text)
    ) {
      return receiveTopic(deps, ids, envelope, install, message);
    }
    return finish(200, `ignored:${filtered ?? 'not_thread'}`, ids);
  }

  const eventTime = new Date(message.eventTime * 1000);
  let route: SlackThreadReplyRoute;
  try {
    route = await deps.followUps.routeThreadReply({
      ...thread,
      senderUserId: message.user,
      messageTs: message.ts,
      eventTime,
      ambientAllowed: envelope.is_ext_shared_channel === false,
    });
  } catch (error) {
    return finish(500, 'error', ids, error);
  }
  // One outcome for every reason: the log never says which threads have a
  // live conversation.
  if (route.kind === 'none') return finish(200, 'ignored:not_follow_up', ids);

  return recordChannelMessage(deps, ids, envelope, message, {
    eventType: route.kind === 'ambient' ? 'ambient' : 'message',
    ...(route.kind === 'ambient' ? { owner: route.owner } : {}),
    claim: route.kind,
  });
}

/**
 * A message that tags people (CAN-9802): recorded for the tagged people
 * with a link, in the message's order, as a `tagged` message the dispatch
 * worker gives to the first one who is a member of the channel. Only for an
 * install that granted the membership scopes (until it reinstalls, a tag
 * reaches nobody, as before), and never in a channel shared with another
 * organization (Slack Connect) or one whose envelope doesn't say. The owner
 * comes from our own link records; the message only names who it tags.
 * Every drop logs the same outcome, so the logs can't show who is linked.
 */
async function receiveTagged(
  deps: SlackEventDeps,
  ids: RequestIds,
  envelope: SlackEventCallback,
  install: SlackBotInstallRow,
  message: FollowUpMessage,
  tagged: readonly string[],
): Promise<Response> {
  if (
    envelope.is_ext_shared_channel !== false ||
    !hasSlackMembershipScopes(install.scopes)
  ) {
    return finish(200, 'ignored:mentions_other', ids);
  }
  let linked: readonly string[];
  try {
    linked = await deps.followUps.linkedPeople({
      teamId: envelope.team_id,
      appId: envelope.api_app_id,
      userIds: tagged,
    });
  } catch (error) {
    return finish(500, 'error', ids, error);
  }
  const first = linked[0];
  if (first === undefined) return finish(200, 'ignored:mentions_other', ids);
  // A person answering in the thread before the agent does keeps it silent;
  // the thread has no dispatch row yet, so its state is opened here.
  try {
    await deps.followUps.openThread(
      {
        teamId: envelope.team_id,
        appId: envelope.api_app_id,
        channelId: message.channel,
        threadTs: message.threadTs,
      },
      message.ts,
      message.user,
    );
  } catch (error) {
    return finish(500, 'error', ids, error);
  }
  return recordChannelMessage(deps, ids, envelope, message, {
    eventType: 'tagged',
    // The first candidate until the worker checks who is a member; a tag
    // names a user of the install's own team.
    owner: { userId: first, teamId: envelope.team_id },
    ownerCandidates: linked,
    claim: 'ambient',
  });
}

/** The most candidates a topic post records for the dispatch worker. */
export const SLACK_TOPIC_CANDIDATES_MAX = 10;

/**
 * An untagged top-level post (CAN-9803): matched, inside the ack, against
 * the interest profiles of the people linked to the install's team (never
 * the sender), and narrowed to the channel's members when its cached list is
 * fresh. A post that matches nobody stores nothing and reaches no computer.
 * A match is recorded as a `topic` message with the candidates ranked by
 * their match sum; after the ack, the dispatch worker settles membership,
 * asks the best-matched online computers how relevant the post is, and
 * gives it to one of them, or to nobody. Only for an install that granted
 * the membership scopes, and never in a channel shared with another
 * organization (Slack Connect) or one whose envelope doesn't say. Logs
 * carry counts and timings only. A failed read drops the post: an outage
 * must not turn every channel post into a Slack retry.
 */
async function receiveTopic(
  deps: SlackEventDeps,
  ids: RequestIds,
  envelope: SlackEventCallback,
  install: SlackBotInstallRow,
  message: FollowUpMessage,
): Promise<Response> {
  if (
    envelope.is_ext_shared_channel !== false ||
    !hasSlackMembershipScopes(install.scopes)
  ) {
    return finish(200, 'ignored:no_topic', ids);
  }
  const startedAt = deps.now().getTime();
  const ref = {
    teamId: envelope.team_id,
    appId: envelope.api_app_id,
    channelId: message.channel,
  };
  let profiles: Awaited<
    ReturnType<SlackInterestProfileReader['linkedProfiles']>
  >;
  try {
    profiles = await deps.interests.linkedProfiles({
      teamId: ref.teamId,
      appId: ref.appId,
      exceptSlackUserId: message.user,
    });
  } catch (error) {
    log.warn('slack.topic.profiles_unavailable', {
      ...ids,
      ...errorLogFields(error),
    });
    // Dropped, not retried: an untagged post asked nobody, so missing one
    // costs nothing anyone waits for, and a redelivery storm on a profile
    // outage would cost every post of every team. Contrast `openThread`
    // below, which fails only after a match, for a post worth a retry.
    return finish(200, 'ignored:no_topic', ids);
  }
  // Equal sums keep this order: one that differs per post, so the same
  // people don't carry every tie.
  const tieOrder = (slackUserId: string): string =>
    createHash('sha256')
      .update(`${envelope.event_id}\u0000${slackUserId}`)
      .digest('hex');
  let candidates = rankInterestCandidates(
    preparePost(message.text),
    profiles
      .map((profile) => ({
        person: profile.slackUserId,
        terms: profile.terms,
        tie: tieOrder(profile.slackUserId),
      }))
      .sort((a, b) => (a.tie < b.tie ? -1 : a.tie > b.tie ? 1 : 0)),
    profiles.length,
  );
  const matched = candidates.length;
  if (candidates.length > 0) {
    try {
      const read = await deps.members.readMembers(
        ref,
        candidates.map((candidate) => candidate.person),
        SLACK_MEMBER_LIST_MAX_AGE_MS,
        SLACK_MEMBER_FILL_COOLDOWN_MS,
      );
      // A stale or missing list is settled by the dispatch worker.
      if (read.kind === 'fresh') {
        candidates = candidates.filter((candidate) =>
          read.members.has(candidate.person),
        );
      }
    } catch (error) {
      log.warn('slack.topic.members_unavailable', {
        ...ids,
        ...errorLogFields(error),
      });
    }
  }
  // Cut after the member filter, so a fresh list never loses a member to
  // non-members ranked above them.
  candidates = candidates.slice(0, SLACK_TOPIC_CANDIDATES_MAX);
  log.info('slack.topic.matched', {
    ...ids,
    profiles: profiles.length,
    matched,
    candidates: candidates.length,
    matchMs: deps.now().getTime() - startedAt,
  });
  const first = candidates[0];
  if (first === undefined) return finish(200, 'ignored:no_topic', ids);
  // A person answering in the thread before an agent does keeps it silent;
  // the post's thread has no dispatch row yet, so its state is opened here.
  try {
    await deps.followUps.openThread(
      { ...ref, threadTs: message.threadTs },
      message.ts,
      message.user,
    );
  } catch (error) {
    // A matched post is worth Slack's retry, unlike a failed profile read.
    return finish(500, 'error', ids, error);
  }
  return recordChannelMessage(deps, ids, envelope, message, {
    eventType: 'topic',
    // The best match until the worker picks; a profile belongs to a person
    // linked under the install's own team.
    owner: { userId: first.person, teamId: envelope.team_id },
    ownerCandidates: candidates.map((candidate) => candidate.person),
    ownerCandidateWeights: candidates.map((candidate) => candidate.sum),
    claim: 'ambient',
  });
}

/** Records a channel message for the dispatch worker, and publishes it. */
async function recordChannelMessage(
  deps: SlackEventDeps,
  ids: RequestIds,
  envelope: SlackEventCallback,
  message: FollowUpMessage,
  record: Pick<
    SlackEventRecord,
    | 'eventType'
    | 'owner'
    | 'ownerCandidates'
    | 'ownerCandidateWeights'
    | 'claim'
  >,
): Promise<Response> {
  const key = {
    teamId: envelope.team_id,
    appId: envelope.api_app_id,
    eventId: envelope.event_id,
  };
  let inserted: 'inserted' | 'duplicate';
  try {
    const encrypted = encryptSlackEventText(key, message.text);
    inserted = await deps.events.insert({
      ...key,
      ...record,
      eventTime: new Date(message.eventTime * 1000),
      channelId: message.channel,
      senderUserId: message.user,
      senderTeamId: optionalSlackId(envelope.event.user_team),
      enterpriseId: optionalSlackId(envelope.enterprise_id),
      messageTs: message.ts,
      threadTs: message.threadTs,
      ...encrypted,
      fileCount: fileCountOf(envelope.event),
      createdAt: deps.now(),
    });
  } catch (error) {
    return finish(500, 'error', ids, error);
  }
  // A Slack retry, or a message another path already claimed.
  if (inserted === 'duplicate') return finish(200, 'duplicate', ids);

  const published = await publishAndStamp(
    deps.events,
    deps.publish,
    { ...key, eventType: record.eventType },
    SLACK_DISPATCH_PUBLISH_TIMEOUT_MS,
    deps.now,
  );
  return finish(
    200,
    published === 'deferred' ? 'publish_deferred' : 'published',
    ids,
  );
}

/**
 * A membership event (CAN-9802): keeps the channel's cached member list
 * current when one exists, in Slack's event order per person, so a late
 * older join never undoes a newer leave. The bot's own join or leave
 * invalidates the list instead: it heard no events while it was out.
 * Idempotent, so Slack's retry after a 500 is safe. Whatever the flag says:
 * a leave must never be missed.
 */
async function receiveMembership(
  deps: SlackEventDeps,
  ids: RequestIds,
  envelope: SlackEventCallback,
  install: SlackBotInstallRow,
  change: 'joined' | 'left',
): Promise<Response> {
  const user = optionalString(envelope.event.user);
  const channel = optionalString(envelope.event.channel);
  const eventTime = envelope.event_time;
  if (
    typeof user !== 'string' ||
    !isSlackId(user) ||
    typeof channel !== 'string' ||
    !isSlackId(channel) ||
    !isEventTime(eventTime)
  ) {
    return finish(200, 'ignored:malformed', ids);
  }
  const ref = {
    teamId: envelope.team_id,
    appId: envelope.api_app_id,
    channelId: channel,
  };
  const at = new Date(eventTime * 1000);
  try {
    if (user === install.botUserId) await deps.members.invalidate(ref);
    else if (change === 'joined') await deps.members.noteJoined(ref, user, at);
    else await deps.members.noteLeft(ref, user, at);
  } catch (error) {
    return finish(500, 'error', ids, error);
  }
  return finish(200, `member:${change}`, ids);
}

/** A DM with the bot (CAN-8124): recorded like a mention, no mention needed. */
async function receiveDirectMessage(
  deps: SlackEventDeps,
  ids: RequestIds,
  envelope: SlackEventCallback,
  install: SlackBotInstallRow,
  message: FollowUpMessage,
): Promise<Response> {
  // The bot's own entry, not just any bot's.
  if (firstAuthorization(envelope)?.userId !== install.botUserId) {
    return notBotDm(ids);
  }
  if (message.user === install.botUserId) {
    return finish(200, 'ignored:bot', ids);
  }
  // Silent when off, the same as a mention.
  if (!(await isIngressEnabled(deps, envelope.team_id))) {
    return finish(200, 'ignored:flag_off', ids);
  }

  const key = {
    teamId: envelope.team_id,
    appId: envelope.api_app_id,
    eventId: envelope.event_id,
  };
  let inserted: 'inserted' | 'duplicate';
  try {
    // Empty text (a file-only DM) stores null.
    const encrypted = encryptSlackEventText(key, message.text);
    inserted = await deps.events.insert({
      ...key,
      eventType: 'direct_message',
      eventTime: new Date(message.eventTime * 1000),
      channelId: message.channel,
      senderUserId: message.user,
      senderTeamId: optionalSlackId(envelope.event.user_team),
      enterpriseId: optionalSlackId(envelope.enterprise_id),
      messageTs: message.ts,
      threadTs: message.threadTs,
      ...encrypted,
      fileCount: fileCountOf(envelope.event),
      createdAt: deps.now(),
    });
  } catch (error) {
    return finish(500, 'error', ids, error);
  }
  if (inserted === 'duplicate') return finish(200, 'duplicate', ids);

  const published = await publishAndStamp(
    deps.events,
    deps.publish,
    { ...key, eventType: 'direct_message' },
    SLACK_DISPATCH_PUBLISH_TIMEOUT_MS,
    deps.now,
  );
  return finish(
    200,
    published === 'deferred' ? 'publish_deferred' : 'published',
    ids,
  );
}

/** A handled reaction on the bot's own message, from its asker (CAN-7832). */
async function receiveReaction(
  deps: SlackEventDeps,
  ids: RequestIds,
  envelope: SlackEventCallback,
  install: SlackBotInstallRow,
  reaction: ReactionIntake,
): Promise<Response> {
  // Only the bot's own messages, and never the bot's own reaction.
  if (
    reaction.itemUser !== install.botUserId ||
    reaction.user === install.botUserId
  ) {
    return finish(200, 'ignored:reaction', ids);
  }
  if (!(await isIngressEnabled(deps, envelope.team_id))) {
    return finish(200, 'ignored:flag_off', ids);
  }
  switch (reaction.action) {
    case 'stop':
      try {
        // Idempotent, so Slack's retry after a 500 is safe.
        await deps.followUps.stopByReaction({
          teamId: envelope.team_id,
          appId: envelope.api_app_id,
          channelId: reaction.channel,
          replyTs: reaction.ts,
          reactorUserId: reaction.user,
          eventTime: new Date(reaction.eventTime * 1000),
          now: deps.now(),
        });
      } catch (error) {
        return finish(500, 'error', ids, error);
      }
      // The same outcome whether or not a conversation matched.
      return finish(200, 'reaction:stop', ids);
  }
}

async function receiveMention(
  deps: SlackEventDeps,
  ids: RequestIds,
  envelope: SlackEventCallback,
  install: SlackBotInstallRow,
): Promise<Response> {
  const { event } = envelope;
  const filtered = mentionFilter(event, install.botUserId);
  if (filtered !== null) return finish(200, `ignored:${filtered}`, ids);

  const user = optionalString(event.user);
  const channel = optionalString(event.channel);
  // Slack sends no `app_mention` for a DM with the app; if it ever does, the
  // DM path stays the only one (CAN-8124). `G` ids are also legacy private
  // channels, so only `D` is dropped.
  if (typeof channel === 'string' && channel.startsWith('D')) {
    return finish(200, 'ignored:event_type', ids);
  }
  const ts = optionalString(event.ts);
  const threadTs = optionalString(event.thread_ts);
  const text = optionalString(event.text);
  const eventTime = envelope.event_time;
  if (
    typeof user !== 'string' ||
    !isSlackId(user) ||
    typeof channel !== 'string' ||
    !isSlackId(channel) ||
    typeof ts !== 'string' ||
    !MESSAGE_TS_PATTERN.test(ts) ||
    threadTs === null ||
    (threadTs !== undefined && !MESSAGE_TS_PATTERN.test(threadTs)) ||
    text === null ||
    typeof eventTime !== 'number' ||
    !Number.isSafeInteger(eventTime) ||
    eventTime <= 0
  ) {
    return finish(200, 'ignored:malformed', ids);
  }

  const enabled = await isIngressEnabled(deps, envelope.team_id);
  if (!enabled) return finish(200, 'ignored:flag_off', ids);

  const key = {
    teamId: envelope.team_id,
    appId: envelope.api_app_id,
    eventId: envelope.event_id,
  };
  let inserted: 'inserted' | 'duplicate';
  try {
    const encrypted = encryptSlackEventText(key, text);
    inserted = await deps.events.insert({
      ...key,
      eventType: 'app_mention',
      eventTime: new Date(eventTime * 1000),
      channelId: channel,
      senderUserId: user,
      senderTeamId: optionalSlackId(event.user_team),
      enterpriseId: optionalSlackId(envelope.enterprise_id),
      messageTs: ts,
      threadTs: threadTs ?? ts,
      ...encrypted,
      fileCount: fileCountOf(event),
      createdAt: deps.now(),
      // A mention takes its message's claim from any untagged path.
      claim: 'mention',
    });
  } catch (error) {
    return finish(500, 'error', ids, error);
  }
  // A Slack retry: the original's publish, or the sweeper, announces it.
  if (inserted === 'duplicate') return finish(200, 'duplicate', ids);

  const published = await publishAndStamp(
    deps.events,
    deps.publish,
    { ...key, eventType: 'app_mention' },
    SLACK_DISPATCH_PUBLISH_TIMEOUT_MS,
    deps.now,
  );
  return finish(
    200,
    published === 'deferred' ? 'publish_deferred' : 'published',
    ids,
  );
}
