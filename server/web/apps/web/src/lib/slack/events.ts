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

export const SLACK_SIGNATURE_MAX_AGE_SECONDS = 300;

export const SLACK_EVENT_MAX_BODY_BYTES = 256 * 1024;

export const SLACK_MENTION_FLAG_TIMEOUT_MS = 500;

export type SlackSignatureRejection =
  | 'missing'
  | 'malformed'
  | 'stale'
  | 'mismatch';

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

type SlackReactionAction = 'stop';

const HANDLED_REACTIONS: ReadonlyMap<string, SlackReactionAction> = new Map([
  ['raised_hand', 'stop'],
  ['hand', 'stop'],
]);

export interface SlackEventDeps {
  readonly events: SlackEventStore;
  readonly installs: SlackBotInstallStore;
  readonly publish: PublishSlackDispatchJob;
  readonly followUps: SlackFollowUpIngressStore;
  readonly members: SlackMemberIngressStore &
    Pick<SlackMemberDispatchStore, 'readMembers'>;
  readonly interests: SlackInterestProfileReader;
  readonly isMentionIngressEnabled: (teamId: string) => Promise<boolean>;
  readonly signingSecret: () => string | null;
  readonly now: () => Date;
  readonly forwardedTeamIds: () => ReadonlySet<string>;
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

export function readSlackSigningSecret(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const secret = env.SLACK_APP_SIGNING_SECRET?.trim() ?? '';
  return secret.length > 0 ? secret : null;
}

export function isSlackEventId(value: string): boolean {
  return EVENT_ID_PATTERN.test(value);
}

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

export function verifySlackSignature(input: {
  readonly secret: string;
  readonly timestamp: string;
  readonly signature: string;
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

const OuterSchema = z.object({ type: z.string() });
const UrlVerificationSchema = z.object({
  challenge: z.string().min(1).max(MAX_CHALLENGE_LENGTH),
});
const EventCallbackSchema = z.object({
  team_id: z.string(),
  api_app_id: z.string(),
  event_id: z.string(),
  event_time: z.unknown().optional(),
  enterprise_id: z.unknown().optional(),
  authorizations: z.unknown().optional(),
  is_ext_shared_channel: z.unknown().optional(),
  event: z.object({
    type: z.string(),
    user: z.unknown().optional(),
    user_team: z.unknown().optional(),
    channel: z.unknown().optional(),
    ts: z.unknown().optional(),
    thread_ts: z.unknown().optional(),
    text: z.unknown().optional(),
    bot_id: z.unknown().optional(),
    edited: z.unknown().optional(),
    subtype: z.unknown().optional(),
    files: z.unknown().optional(),
    tokens: z.unknown().optional(),
    channel_type: z.unknown().optional(),
    reaction: z.unknown().optional(),
    item: z.unknown().optional(),
    item_user: z.unknown().optional(),
  }),
});
type SlackEventCallback = z.infer<typeof EventCallbackSchema>;
type SlackInnerEvent = SlackEventCallback['event'];

const ForwardTeamSchema = z.object({ team_id: z.string() });
const ForwardIdsSchema = z.object({
  api_app_id: z.unknown().optional(),
  event_id: z.unknown().optional(),
  event: z.object({ type: z.unknown().optional() }).optional(),
});
const FORWARD_EVENT_TYPE_PATTERN = /^[a-z_]{1,64}$/;

const TokensRevokedSchema = z.object({ bot: z.array(z.unknown()) });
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
  forwarded?: true;
  forwardStatus?: number;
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

const DEFAULT_FORWARDER = createSlackEventForwarder();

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

function optionalSlackId(value: unknown): string | null {
  return typeof value === 'string' && isSlackId(value) ? value : null;
}

function fileCountOf(event: SlackInnerEvent): number {
  return Array.isArray(event.files) ? event.files.length : 0;
}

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

function mentionFilter(
  event: SlackInnerEvent,
  botUserId: string,
): IgnoredReason | null {
  const filtered = botEditSubtypeFilter(event);
  if (filtered !== null) return filtered;
  return event.user === botUserId ? 'bot' : null;
}

interface FollowUpMessage {
  readonly user: string;
  readonly channel: string;
  readonly ts: string;
  readonly threadTs: string;
  readonly text: string;
  readonly eventTime: number;
  readonly topLevel: boolean;
}

interface ReactionIntake {
  readonly action: SlackReactionAction;
  readonly user: string;
  readonly itemUser: string | undefined;
  readonly channel: string;
  readonly ts: string;
  readonly eventTime: number;
}

type StructuralIntake =
  | { readonly kind: 'drop'; readonly reason: IgnoredReason }
  | { readonly kind: 'message'; readonly message: FollowUpMessage }
  | { readonly kind: 'direct_message'; readonly message: FollowUpMessage }
  | { readonly kind: 'reaction'; readonly reaction: ReactionIntake }
  | { readonly kind: 'other' };

function isEventTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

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
  if (event.channel_type === 'mpim') return drop('event_type');
  if (event.channel_type === 'im') return directMessageIntake(envelope);
  const ts = optionalString(event.ts);
  const threadTs = optionalString(event.thread_ts);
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

function firstAuthorization(
  envelope: SlackEventCallback,
): { readonly isBot: unknown; readonly userId: unknown } | null {
  const parsed = AuthorizationsSchema.safeParse(envelope.authorizations);
  const first = parsed.success ? parsed.data[0] : undefined;
  return first === undefined
    ? null
    : { isBot: first.is_bot, userId: first.user_id };
}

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
      threadTs: threadTs ?? ts,
      text: text ?? '',
      eventTime,
      topLevel: false,
    },
  };
}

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
    itemUser === null ||
    (itemUser !== undefined && !isSlackId(itemUser)) ||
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

export const SLACK_TAGGED_PEOPLE_MAX = 10;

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

function followUpTextFilter(
  text: string,
  botUserId: string,
): IgnoredReason | null {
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
  if (!(await isIngressEnabled(deps, envelope.team_id))) {
    return finish(200, 'ignored:flag_off', ids);
  }

  const thread = {
    teamId: envelope.team_id,
    appId: envelope.api_app_id,
    channelId: message.channel,
    threadTs: message.threadTs,
  };
  const filtered = followUpTextFilter(message.text, install.botUserId);
  if (filtered !== null || message.topLevel) {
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
    const tagged =
      filtered === 'mentions_other'
        ? slackTaggedPeopleOf(message.text, install.botUserId, message.user)
        : [];
    if (tagged.length > 0) {
      return receiveTagged(deps, ids, envelope, install, message, tagged);
    }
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
  if (route.kind === 'none') return finish(200, 'ignored:not_follow_up', ids);

  return recordChannelMessage(deps, ids, envelope, message, {
    eventType: route.kind === 'ambient' ? 'ambient' : 'message',
    ...(route.kind === 'ambient' ? { owner: route.owner } : {}),
    claim: route.kind,
  });
}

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
    owner: { userId: first, teamId: envelope.team_id },
    ownerCandidates: linked,
    claim: 'ambient',
  });
}

export const SLACK_TOPIC_CANDIDATES_MAX = 10;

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
    return finish(200, 'ignored:no_topic', ids);
  }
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
  try {
    await deps.followUps.openThread(
      { ...ref, threadTs: message.threadTs },
      message.ts,
      message.user,
    );
  } catch (error) {
    return finish(500, 'error', ids, error);
  }
  return recordChannelMessage(deps, ids, envelope, message, {
    eventType: 'topic',
    owner: { userId: first.person, teamId: envelope.team_id },
    ownerCandidates: candidates.map((candidate) => candidate.person),
    ownerCandidateWeights: candidates.map((candidate) => candidate.sum),
    claim: 'ambient',
  });
}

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

async function receiveDirectMessage(
  deps: SlackEventDeps,
  ids: RequestIds,
  envelope: SlackEventCallback,
  install: SlackBotInstallRow,
  message: FollowUpMessage,
): Promise<Response> {
  if (firstAuthorization(envelope)?.userId !== install.botUserId) {
    return notBotDm(ids);
  }
  if (message.user === install.botUserId) {
    return finish(200, 'ignored:bot', ids);
  }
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

async function receiveReaction(
  deps: SlackEventDeps,
  ids: RequestIds,
  envelope: SlackEventCallback,
  install: SlackBotInstallRow,
  reaction: ReactionIntake,
): Promise<Response> {
  if (
    (reaction.itemUser !== undefined &&
      reaction.itemUser !== install.botUserId) ||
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
      claim: 'mention',
    });
  } catch (error) {
    return finish(500, 'error', ids, error);
  }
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
