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
const ICON_TIMEOUT_MS = 2_000;

const CREATE_MUTATION =
  'mutation ($input: CommentCreateInput!) { commentCreate(input: $input) { success } }';
const READ_QUERY =
  'query ($issueId: ID!, $id: ID!) { comments(first: 1, includeArchived: true, filter: { id: { eq: $id }, issue: { id: { eq: $issueId } } }) { nodes { id user { id } } } }';

export interface LinearReplyInput {
  readonly dedupeKey: string;
  readonly text: string;
  readonly botNames?: readonly string[];
  readonly botIcon?: BotIconAvatar;
}

const FIRST_NAME_MAX = 32;
const BOT_NAME_MAX = 64;

const INVISIBLE = /[\p{Cf}\p{Cs}\p{Co}]/gu;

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

export interface LinearReplyOwner {
  readonly id: number;
  readonly name: string;
  readonly email: string;
}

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

export interface LinearReplyRow {
  readonly source: string;
  readonly state: string;
  readonly realm: string;
  readonly externalUserId: string;
  readonly itemKey: string;
}

export interface LinearReplyDeps {
  findRow(userId: number, dedupeKey: string): Promise<LinearReplyRow | null>;
  hasActiveLink(
    userId: number,
    realm: string,
    externalUserId: string,
  ): Promise<boolean>;
  token(organizationId: string): Promise<LinearAppToken | null>;
  iconUrl(icon: BotIconAvatar): Promise<string | null>;
  readonly fetch: LinearFetch;
}

const ISSUE_ITEM = /^linear:issue:(.+)$/;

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
const WORD_JOINER = '\u2060';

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
  const read = await readComment(deps, token, commentId, issueId);
  if (read === 'ours') return 'posted';
  if (read === 'someone_else') return 'not_postable';
  if (read === 'unreachable' || created.kind === 'unreachable')
    return 'unreachable';
  return 'not_postable';
}

export async function postLinearReply(
  owner: LinearReplyOwner,
  input: LinearReplyInput,
  deps: LinearReplyDeps,
): Promise<BotTriggerReplyOutcome> {
  let outcome: BotTriggerReplyOutcome;
  try {
    outcome = await post(owner, input, deps);
  } catch (error) {
    log.warn('linear.reply.failed', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return 'unreachable';
  }
  log.info('linear.reply', { outcome });
  return outcome;
}
