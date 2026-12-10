// ---------------------------------------------------------------------------
// Who is a member of a Slack channel (CAN-9802), for a post that tags a
// linked person: it reaches only a tagged person who is a member, so a
// private channel's post never reaches someone outside it.
//
// The members are cached per channel (`channel-tables/member-store.ts`):
// - The dispatch worker fills a channel's list the first time a tagged post
//   needs it, and again once the list is older than 24 hours, with the whole
//   paginated `conversations.members` (`channels:read`, `groups:read`). A
//   fill that fails, or runs past its page cap, finds nobody: the tagged
//   person is treated as not a member (fail closed), and no fill of that
//   channel is tried again for 10 minutes, which also find nobody.
// - `member_joined_channel` and `member_left_channel`, handled by the events
//   endpoint, change the members of a list that exists, and never create
//   one. Each person's events apply in Slack's event order, so a late older
//   join never undoes a newer leave. A leave also marks the list, so a fill
//   that started before it doesn't commit its older answer, and finds
//   nobody. The bot's own join or leave invalidates the list: it heard
//   nothing while it was out.
//
// Nothing here logs ids: callers log outcomes from a closed list.
// ---------------------------------------------------------------------------

import 'server-only';
import { isSlackId } from './bot-installs';
import type { SlackApiResult } from './web-api';

/** How long a fetched member list answers before it is fetched again. */
export const SLACK_MEMBER_LIST_MAX_AGE_MS = 24 * 60 * 60_000;

/** How long after a failed fill the channel's list isn't filled again. */
export const SLACK_MEMBER_FILL_COOLDOWN_MS = 10 * 60_000;

/** Members asked for per `conversations.members` page (Slack: under 1000). */
export const SLACK_MEMBER_PAGE_LIMIT = 500;

/**
 * The most pages one fill reads (10,000 members). A larger channel is never
 * filled: nobody in it is found.
 */
export const SLACK_MEMBER_MAX_PAGES = 20;

/**
 * How long one fill may take before it gives up (`too_slow`), checked
 * before each page. With each page call's own 5-second timeout, a fill ends
 * within 35 seconds, which leaves the send its 20 seconds inside the
 * dispatch work timeout (60 seconds).
 */
export const SLACK_MEMBER_FILL_DEADLINE_MS = 30_000;

/**
 * Slack errors a later attempt may not meet: the message is retried, and
 * the channel isn't cooled down. Every other error is a failed fill.
 */
const TRANSIENT_SLACK_ERRORS: ReadonlySet<string> = new Set([
  'ratelimited',
  'request_failed',
  'internal_error',
  'service_unavailable',
  'fatal_error',
]);

/** One channel of one install. */
export interface SlackConversationRef {
  readonly teamId: string;
  readonly appId: string;
  readonly channelId: string;
}

/** What the events endpoint writes. */
export interface SlackMemberIngressStore {
  /**
   * When the list exists: makes someone it has a row for a member unless an
   * event of theirs at or after Slack's `eventTime` was applied; for someone
   * it has no row for, marks the list stale instead (refilled before its
   * next use) and adds nobody.
   */
  noteJoined(
    ref: SlackConversationRef,
    userId: string,
    eventTime: Date,
  ): Promise<void>;
  /**
   * Marks the list changed, so a fill already running doesn't commit, and
   * the person as not a member unless a later event of theirs was applied;
   * when the list exists.
   */
  noteLeft(
    ref: SlackConversationRef,
    userId: string,
    eventTime: Date,
  ): Promise<void>;
  /**
   * The bot itself joined or left: the list is stale and refilled before
   * its next use, and a fill already running doesn't commit.
   */
  invalidate(ref: SlackConversationRef): Promise<void>;
}

/** What a channel's cached list says. */
export type SlackMemberRead =
  /** Filled under `maxAgeMs` ago: which of the asked-for people are members. */
  | { readonly kind: 'fresh'; readonly members: ReadonlySet<string> }
  /** Missing or old, and no fill failed lately: fill it. */
  | { readonly kind: 'stale' }
  /** Missing or old, and a fill failed under the cooldown ago: nobody. */
  | { readonly kind: 'cooling' };

/** What the dispatch worker reads and writes. */
export interface SlackMemberDispatchStore {
  /**
   * The channel's list as it answers for `userIds` (database clock): fresh
   * when its last fill started under `maxAgeMs` ago, else cooling when a
   * fill failed under `failureCooldownMs` ago, else stale.
   */
  readMembers(
    ref: SlackConversationRef,
    userIds: readonly string[],
    maxAgeMs: number,
    failureCooldownMs: number,
  ): Promise<SlackMemberRead>;
  /**
   * Creates the list when missing and takes its fill lease: the fill's start
   * on the database clock, or null while another fill holds the lease.
   */
  beginFill(ref: SlackConversationRef): Promise<Date | null>;
  /**
   * While the fill still holds its lease: stamps the failure, which starts
   * the cooldown, and gives the lease back.
   */
  markFillFailed(ref: SlackConversationRef, startedAt: Date): Promise<void>;
  /** Gives a fill's lease back while it still holds it, stamping nothing. */
  releaseFill(ref: SlackConversationRef, startedAt: Date): Promise<void>;
  /**
   * Replaces the list's members with `memberIds` and stamps it filled at
   * `startedAt`, giving the lease back. Nothing is written (`changed`) when
   * a member left, or a newer fill committed, at or after `startedAt`. When
   * someone the list didn't know joined after `startedAt`, the members are
   * written but the list stays stale.
   */
  commitFill(
    ref: SlackConversationRef,
    startedAt: Date,
    memberIds: readonly string[],
  ): Promise<'committed' | 'changed'>;
}

export interface SlackMemberStore
  extends SlackMemberIngressStore, SlackMemberDispatchStore {}

/** One `conversations.members` page call. Never throws. */
export type SlackConversationMembersCall = (
  token: string,
  page: {
    readonly channel: string;
    readonly limit: number;
    readonly cursor?: string;
  },
) => Promise<SlackApiResult>;

/** Why a fill found nobody; logged as a class, never with ids. */
export type SlackMemberFillFailure =
  /** A Slack error worth a retry; the channel isn't cooled down. */
  | 'transient'
  /** Another fill holds the lease: retry. */
  | 'busy'
  /** A leave or a newer fill overtook this fill: retry. */
  | 'changed'
  | 'slack_error'
  | 'malformed'
  | 'too_large'
  | 'too_slow'
  | 'cooling';

/** Whether a failed fill is worth retrying the message for. */
export function isRetryableSlackMemberFailure(
  failure: SlackMemberFillFailure,
): boolean {
  return failure === 'transient' || failure === 'busy' || failure === 'changed';
}

/** The members of one page, and the next cursor ('' at the end); null when malformed. */
function pageOf(
  result: Extract<SlackApiResult, { ok: true }>,
): { readonly members: readonly string[]; readonly next: string } | null {
  const raw: unknown = result.body.members;
  if (!Array.isArray(raw)) return null;
  const members = raw.filter(
    (member): member is string =>
      typeof member === 'string' && isSlackId(member),
  );
  const metadata: unknown = result.body.response_metadata;
  const next =
    typeof metadata === 'object' && metadata !== null
      ? Reflect.get(metadata, 'next_cursor')
      : undefined;
  return { members, next: typeof next === 'string' ? next : '' };
}

/**
 * Reads a channel's whole member list, page by page; a failed or malformed
 * page, more than `SLACK_MEMBER_MAX_PAGES` pages, or running past
 * `SLACK_MEMBER_FILL_DEADLINE_MS` is a failure.
 */
export async function fetchSlackConversationMembers(
  call: SlackConversationMembersCall,
  token: string,
  channel: string,
  now: () => number,
): Promise<
  | { readonly ok: true; readonly members: readonly string[] }
  | { readonly ok: false; readonly failure: SlackMemberFillFailure }
> {
  const members: string[] = [];
  const startedAt = now();
  let cursor: string | undefined;
  for (let page = 0; page < SLACK_MEMBER_MAX_PAGES; page += 1) {
    if (page > 0 && now() - startedAt >= SLACK_MEMBER_FILL_DEADLINE_MS) {
      return { ok: false, failure: 'too_slow' };
    }
    const result = await call(token, {
      channel,
      limit: SLACK_MEMBER_PAGE_LIMIT,
      ...(cursor === undefined ? {} : { cursor }),
    });
    if (!result.ok) {
      return {
        ok: false,
        failure: TRANSIENT_SLACK_ERRORS.has(result.error)
          ? 'transient'
          : 'slack_error',
      };
    }
    const read = pageOf(result);
    if (read === null) return { ok: false, failure: 'malformed' };
    members.push(...read.members);
    if (read.next === '') return { ok: true, members };
    cursor = read.next;
  }
  return { ok: false, failure: 'too_large' };
}

/**
 * Which of `candidates` are members of the channel: from its list while it
 * is fresh, else after filling it. A failed fill finds nobody (fail closed),
 * says why, and holds off further fills for the cooldown, which find nobody
 * too, so a channel Slack won't list costs no more calls. A transient Slack
 * error finds nobody too, but cools nothing down: the caller retries.
 */
export async function slackChannelMembersAmong(
  deps: {
    readonly members: SlackMemberDispatchStore;
    readonly conversationMembers: SlackConversationMembersCall;
    readonly now: () => number;
  },
  ref: SlackConversationRef,
  token: string,
  candidates: readonly string[],
): Promise<
  | { readonly ok: true; readonly members: ReadonlySet<string> }
  | { readonly ok: false; readonly failure: SlackMemberFillFailure }
> {
  const cached = await deps.members.readMembers(
    ref,
    candidates,
    SLACK_MEMBER_LIST_MAX_AGE_MS,
    SLACK_MEMBER_FILL_COOLDOWN_MS,
  );
  if (cached.kind === 'fresh') return { ok: true, members: cached.members };
  if (cached.kind === 'cooling') return { ok: false, failure: 'cooling' };
  const startedAt = await deps.members.beginFill(ref);
  if (startedAt === null) return { ok: false, failure: 'busy' };
  let fetched: Awaited<ReturnType<typeof fetchSlackConversationMembers>>;
  let committed: 'committed' | 'changed';
  try {
    fetched = await fetchSlackConversationMembers(
      deps.conversationMembers,
      token,
      ref.channelId,
      deps.now,
    );
    if (!fetched.ok) {
      // A transient error gives the lease back for the retry, cooling
      // nothing down; any other failure starts the cooldown.
      if (fetched.failure === 'transient') {
        await deps.members.releaseFill(ref, startedAt);
      } else {
        await deps.members.markFillFailed(ref, startedAt);
      }
      return fetched;
    }
    committed = await deps.members.commitFill(ref, startedAt, fetched.members);
  } catch (error) {
    // Best effort: the lease expires anyway.
    await deps.members.releaseFill(ref, startedAt).catch(() => undefined);
    throw error;
  }
  if (committed === 'changed') return { ok: false, failure: 'changed' };
  const all = new Set(fetched.members);
  return {
    ok: true,
    members: new Set(candidates.filter((candidate) => all.has(candidate))),
  };
}
