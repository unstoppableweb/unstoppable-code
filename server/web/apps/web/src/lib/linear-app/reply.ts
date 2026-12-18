// ---------------------------------------------------------------------------
// A Bot's answer to a Linear trigger, posted back as one comment by the
// Unstoppable app (CAN-10221, S6c-1).
//
// Scope: the caller's own outbox row for the key, delivered, from Linear;
// the issue is the row's, never the request's. The member's link for the
// row's person and workspace must still be active and the app installed
// there. Nothing in the request names an issue or a workspace, or a Bot
// by id: its Bot names are display text only (CAN-10413).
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
//
// The comment is credited to the Bot as "<Owner>'s <Bot>" through Linear's
// `createAsUser` (CAN-10413), which Linear allows the app's `actor=app`
// installs and shows as "<name> (via Unstoppable)". The author Linear
// records stays the app's user, so reading the comment back is unchanged.
// Both names are display text, cleaned here on every post: no control,
// format or line-separator characters, one space between words, capped.
// A lone Bot with an icon shows it as the avatar (`displayIconUrl`, which
// Linear takes only with `createAsUser`; CAN-10458): a picture this cloud
// serves per icon name and colour, the same for every account. It goes
// along only once that picture has drawn here; otherwise, or after 2 s, the
// comment keeps the app's logo. The icon never fails or holds a reply.
// Logs carry outcome codes only, never the text, issue or names.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import {
  BOT_TRIGGER_REPLY_TEXT_MAX,
  type BotIconAvatar,
  type BotTriggerReplyOutcome,
} from '@canopy/protocol/bots/bot-trigger-reply';
import { loggerFor } from '@/lib/logger';
import type { LinearAppToken } from './app-token';
import { isLinearId } from './config';
import { postLinearGraphql } from './graphql';
import type { LinearFetch } from './oauth';

const log = loggerFor('linear-app/reply');

const TIMEOUT_MS = 8_000;
/** The longest a reply waits for its Bot's icon before going without. */
const ICON_TIMEOUT_MS = 2_000;

const CREATE_MUTATION =
  'mutation ($input: CommentCreateInput!) { commentCreate(input: $input) { success } }';
const READ_QUERY =
  'query ($issueId: ID!, $id: ID!) { comments(first: 1, includeArchived: true, filter: { id: { eq: $id }, issue: { id: { eq: $issueId } } }) { nodes { id user { id } } } }';

/** A reply as the schema held it. */
export interface LinearReplyInput {
  readonly dedupeKey: string;
  readonly text: string;
  readonly botNames?: readonly string[];
  readonly botIcon?: BotIconAvatar;
}

/** The most characters of the owner's first name, and of a Bot's name. */
const FIRST_NAME_MAX = 32;
const BOT_NAME_MAX = 64;

/** Format (bidi, zero-width, BOM), lone surrogate and private-use. */
const INVISIBLE = /[\p{Cf}\p{Cs}\p{Co}]/gu;

/**
 * A display name cleaned for Linear; null when nothing is left. Invisible
 * characters go; whitespace, line breaks included, becomes one space, so no
 * two words run together; other control characters go.
 */
function creditName(name: string, max: number): string | null {
  const clean = Array.from(
    name
      .replace(INVISIBLE, '')
      .replace(/\s+/gu, ' ')
      .replace(/\p{Cc}/gu, '')
      .replace(/ +/g, ' ')
      .trim(),
  )
    .slice(0, max)
    .join('')
    .trim();
  return clean === '' ? null : clean;
}

/** The account a reply is posted for, as its key resolved it. */
export interface LinearReplyOwner {
  readonly id: number;
  readonly name: string;
  readonly email: string;
}

/**
 * The account's first name: the first word of its name, without trailing
 * punctuation ("Iurevych, Sergii" gives "Iurevych"). A name holding an
 * `@` (an email address used as a name), or one that is the whole local
 * part of its email (a name made from the address), gives none, so no
 * address is shown on Linear.
 */
function ownerFirstName(owner: LinearReplyOwner): string | null {
  const clean = creditName(owner.name, Number.MAX_SAFE_INTEGER);
  if (clean === null || clean.includes('@')) return null;
  const local = owner.email.split('@')[0] ?? '';
  if (clean.toLowerCase() === local.toLowerCase()) return null;
  return creditName(
    (clean.split(' ')[0] ?? '').replace(/\p{P}+$/u, ''),
    FIRST_NAME_MAX,
  );
}

/**
 * Who the comment is credited to: "<First>'s <Bot>" for one Bot, or the
 * Bot alone without a first name; "<First>'s Bots" for several, whose
 * sections name them, or no credit without a first name. No credit for an
 * older computer that sends no names: its text heads each answer itself.
 * A Bot name with nothing visible left reads "Bot".
 */
export function linearReplyCredit(
  owner: LinearReplyOwner,
  botNames: readonly string[] | undefined,
): string | null {
  if (botNames === undefined) return null;
  const first = ownerFirstName(owner);
  const [only] = botNames;
  if (botNames.length === 1 && only !== undefined) {
    const bot = creditName(only, BOT_NAME_MAX) ?? 'Bot';
    return first === null ? bot : `${first}'s ${bot}`;
  }
  return first === null ? null : `${first}'s Bots`;
}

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
  /** The icon's public picture URL, once it has drawn; null without one. */
  iconUrl(icon: BotIconAvatar): Promise<string | null>;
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

/** The avatar for a comment credited to one Bot; null keeps the logo. */
async function avatarUrl(
  input: LinearReplyInput,
  deps: LinearReplyDeps,
): Promise<string | null> {
  if (input.botIcon === undefined || input.botNames?.length !== 1) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      deps.iconUrl(input.botIcon),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ICON_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function post(
  owner: LinearReplyOwner,
  input: LinearReplyInput,
  deps: LinearReplyDeps,
): Promise<BotTriggerReplyOutcome> {
  const userId = owner.id;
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
  const credit = linearReplyCredit(owner, input.botNames);
  const avatar = credit === null ? null : await avatarUrl(input, deps);
  const created = await postLinearGraphql(
    deps.fetch,
    token.accessToken,
    {
      query: CREATE_MUTATION,
      variables: {
        input: {
          id: commentId,
          issueId,
          body: linearReplyBody(input.text),
          ...(credit === null ? {} : { createAsUser: credit }),
          ...(avatar === null ? {} : { displayIconUrl: avatar }),
        },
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

/**
 * `account.linear.reply.post`, for a request the schema already held, from
 * the account its key resolved.
 */
export async function postLinearReply(
  owner: LinearReplyOwner,
  input: LinearReplyInput,
  deps: LinearReplyDeps,
): Promise<BotTriggerReplyOutcome> {
  let outcome: BotTriggerReplyOutcome;
  try {
    outcome = await post(owner, input, deps);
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
