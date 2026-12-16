// ---------------------------------------------------------------------------
// A Bot's answer to a Linear trigger, posted back as one comment by the
// Unstoppable app (CAN-10221, S6c-1).
//
// Scope: the caller's own outbox row for the key, delivered, from Linear;
// the issue is the row's, never the request's. The member's link for the
// row's person and workspace must still be active and the app installed
// there. Nothing in the request names an issue, a workspace or a Bot.
//
// Once per row, ever: the comment's id is derived from the account and the
// key (a UUID v4 shape, as Linear asks of a client id), so Linear itself
// refuses a second comment with it. A create Linear refuses, or whose answer
// is lost, is settled by reading the comment with that id on that issue
// (the workspace's comment list, which answers an issue the app can't see,
// or a deleted one, with nothing): there, by the app → `posted`; there, by
// someone else → `not_postable`; missing after a refusal → `not_postable`
// (final); missing after no answer, or no readable answer → `unreachable`
// (the caller sends it again, a bounded number of times).
//
// The text is the member's computer's output shown as the app: `@` handles
// are broken with a word joiner and Linear profile links are put in code,
// so no one is notified and no handle reads as a trigger again (the app's
// own comments never become events either). Links to issues stay, and may
// show the comment on those issues.
// Logs carry outcome codes only, never the text, issue or names.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import {
  BOT_TRIGGER_REPLY_TEXT_MAX,
  type BotTriggerReplyOutcome,
} from '@canopy/protocol/bots/bot-trigger-reply';
import { loggerFor } from '@/lib/logger';
import type { LinearAppToken } from './app-token';
import { isLinearId } from './config';
import { postLinearGraphql } from './graphql';
import type { LinearFetch } from './oauth';

const log = loggerFor('linear-app/reply');

const TIMEOUT_MS = 8_000;

const CREATE_MUTATION =
  'mutation ($input: CommentCreateInput!) { commentCreate(input: $input) { success } }';
const READ_QUERY =
  'query ($issueId: ID!, $id: ID!) { comments(first: 1, includeArchived: true, filter: { id: { eq: $id }, issue: { id: { eq: $issueId } } }) { nodes { id user { id } } } }';

/** The outbox row a reply may answer, as stored. */
export interface LinearReplyRow {
  readonly source: string;
  readonly state: string;
  readonly realm: string;
  readonly externalUserId: string;
  readonly itemKey: string;
}

export interface LinearReplyDeps {
  /** The caller's row for the key; null when there is none. */
  findRow(userId: number, dedupeKey: string): Promise<LinearReplyRow | null>;
  /** Whether the caller's Linear link for that person and workspace is active. */
  hasActiveLink(
    userId: number,
    realm: string,
    externalUserId: string,
  ): Promise<boolean>;
  /** The workspace's app token; null without an enabled install. */
  token(organizationId: string): Promise<LinearAppToken | null>;
  readonly fetch: LinearFetch;
}

const ISSUE_ITEM = /^linear:issue:(.+)$/;

/**
 * The comment's id: the same for every call about one row of one account,
 * shaped as a UUID v4 (Linear's client id format) from a SHA-256 of the pair.
 */
export function linearReplyCommentId(
  userId: number,
  dedupeKey: string,
): string {
  const bytes = createHash('sha256')
    .update(`canopy-linear-reply-v1\u0000${userId}\u0000${dedupeKey}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const PROFILE_LINK = /https?:\/\/linear\.app\/[^/\s]+\/profiles\/[^\s)>\]]+/g;
/** Breaks a handle without showing anything. */
const WORD_JOINER = '\u2060';

/**
 * The comment body, within the size cap: `@` handles broken and Linear
 * profile links in code, so neither notifies anyone.
 */
export function linearReplyBody(text: string): string {
  return text
    .slice(0, BOT_TRIGGER_REPLY_TEXT_MAX)
    .replace(PROFILE_LINK, (link) => `\`${link}\``)
    .replace(/@/g, `@${WORD_JOINER}`);
}

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null
    ? Reflect.get(value, key)
    : undefined;
}

type Read = 'ours' | 'someone_else' | 'missing' | 'unreachable';

/**
 * The comment with that id on that issue, read from the workspace's comment
 * list (archived included, so a comment on an issue archived since still
 * counts). A comment the app can't see (a private team's issue) or one on a
 * deleted issue comes back as an empty list: "missing". Only no answer, a
 * 429/5xx or a refused read is "unreachable"; a refused read now means the
 * token was revoked meanwhile (or the query itself is wrong), which the
 * caller's bounded resends end.
 */
async function readComment(
  deps: LinearReplyDeps,
  token: LinearAppToken,
  commentId: string,
  issueId: string,
): Promise<Read> {
  const result = await postLinearGraphql(
    deps.fetch,
    token.accessToken,
    { query: READ_QUERY, variables: { issueId, id: commentId } },
    TIMEOUT_MS,
  );
  if (result.kind !== 'data') return 'unreachable';
  const nodes = field(field(result.data, 'comments'), 'nodes');
  if (!Array.isArray(nodes)) return 'unreachable';
  const [comment]: unknown[] = nodes;
  if (comment === undefined) return 'missing';
  return field(field(comment, 'user'), 'id') === token.appUserId
    ? 'ours'
    : 'someone_else';
}

async function post(
  userId: number,
  input: { readonly dedupeKey: string; readonly text: string },
  deps: LinearReplyDeps,
): Promise<BotTriggerReplyOutcome> {
  const row = await deps.findRow(userId, input.dedupeKey);
  if (row === null || row.source !== 'linear' || row.state !== 'delivered')
    return 'not_found';
  const issueId = ISSUE_ITEM.exec(row.itemKey)?.[1];
  if (!isLinearId(issueId)) return 'not_found';
  if (!(await deps.hasActiveLink(userId, row.realm, row.externalUserId)))
    return 'not_linked';
  let token: LinearAppToken | null;
  try {
    token = await deps.token(row.realm);
  } catch {
    return 'unreachable';
  }
  if (token === null) return 'not_installed';
  const commentId = linearReplyCommentId(userId, input.dedupeKey);
  const created = await postLinearGraphql(
    deps.fetch,
    token.accessToken,
    {
      query: CREATE_MUTATION,
      variables: {
        input: { id: commentId, issueId, body: linearReplyBody(input.text) },
      },
    },
    TIMEOUT_MS,
  );
  if (
    created.kind === 'data' &&
    field(field(created.data, 'commentCreate'), 'success') === true
  )
    return 'posted';
  // A refused create is usually this id already posted; an unknown one may
  // have applied. The comment being there decides.
  const read = await readComment(deps, token, commentId, issueId);
  if (read === 'ours') return 'posted';
  if (read === 'someone_else') return 'not_postable';
  if (read === 'unreachable' || created.kind === 'unreachable')
    return 'unreachable';
  return 'not_postable';
}

/** `account.linear.reply.post`, for a request the schema already held. */
export async function postLinearReply(
  userId: number,
  input: { readonly dedupeKey: string; readonly text: string },
  deps: LinearReplyDeps,
): Promise<BotTriggerReplyOutcome> {
  let outcome: BotTriggerReplyOutcome;
  try {
    outcome = await post(userId, input, deps);
  } catch (error) {
    // A database read failed: the computer sends it again.
    log.warn('linear.reply.failed', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return 'unreachable';
  }
  log.info('linear.reply', { outcome });
  return outcome;
}
