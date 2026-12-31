import 'server-only';
import { isSlackId } from './bot-installs';
import type { SlackApiResult } from './web-api';

export const SLACK_MEMBER_LIST_MAX_AGE_MS = 24 * 60 * 60_000;

export const SLACK_MEMBER_FILL_COOLDOWN_MS = 10 * 60_000;

export const SLACK_MEMBER_PAGE_LIMIT = 500;

export const SLACK_MEMBER_MAX_PAGES = 20;

export const SLACK_MEMBER_FILL_DEADLINE_MS = 30_000;

const TRANSIENT_SLACK_ERRORS: ReadonlySet<string> = new Set([
  'ratelimited',
  'request_failed',
  'internal_error',
  'service_unavailable',
  'fatal_error',
]);

export interface SlackConversationRef {
  readonly teamId: string;
  readonly appId: string;
  readonly channelId: string;
}

export interface SlackMemberIngressStore {
  noteJoined(
    ref: SlackConversationRef,
    userId: string,
    eventTime: Date,
  ): Promise<void>;
  noteLeft(
    ref: SlackConversationRef,
    userId: string,
    eventTime: Date,
  ): Promise<void>;
  invalidate(ref: SlackConversationRef): Promise<void>;
}

export type SlackMemberRead =
  | { readonly kind: 'fresh'; readonly members: ReadonlySet<string> }
  | { readonly kind: 'stale' }
  | { readonly kind: 'cooling' };

export interface SlackMemberDispatchStore {
  readMembers(
    ref: SlackConversationRef,
    userIds: readonly string[],
    maxAgeMs: number,
    failureCooldownMs: number,
  ): Promise<SlackMemberRead>;
  beginFill(ref: SlackConversationRef): Promise<Date | null>;
  markFillFailed(ref: SlackConversationRef, startedAt: Date): Promise<void>;
  releaseFill(ref: SlackConversationRef, startedAt: Date): Promise<void>;
  commitFill(
    ref: SlackConversationRef,
    startedAt: Date,
    memberIds: readonly string[],
  ): Promise<'committed' | 'changed'>;
}

export interface SlackMemberStore
  extends SlackMemberIngressStore, SlackMemberDispatchStore {}

export type SlackConversationMembersCall = (
  token: string,
  page: {
    readonly channel: string;
    readonly limit: number;
    readonly cursor?: string;
  },
) => Promise<SlackApiResult>;

export type SlackMemberFillFailure =
  | 'transient'
  | 'busy'
  | 'changed'
  | 'slack_error'
  | 'malformed'
  | 'too_large'
  | 'too_slow'
  | 'cooling';

export function isRetryableSlackMemberFailure(
  failure: SlackMemberFillFailure,
): boolean {
  return failure === 'transient' || failure === 'busy' || failure === 'changed';
}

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
      if (fetched.failure === 'transient') {
        await deps.members.releaseFill(ref, startedAt);
      } else {
        await deps.members.markFillFailed(ref, startedAt);
      }
      return fetched;
    }
    committed = await deps.members.commitFill(ref, startedAt, fetched.members);
  } catch (error) {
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
